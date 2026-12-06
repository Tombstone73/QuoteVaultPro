import { z } from 'zod';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { auditLogs, orderAttachments, orders } from '@shared/schema';
import { proofArtifactSummarySchema } from '@shared/proofing';
import { lockWorkflowLines } from '../services/workflowMutationLock';
import { db } from '../db';
import {queueStage} from './stagingRequest';
import { createGeneratedCombinedProofVersion, currentCombinedProofMembers, renderCombinedProof, publishCombinedProof, listEligibleProofArtworkSources, resolveLineItemProofingTruth } from '../services/proofingService';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from './index';

const selection = z.object({lineItemIds:z.array(z.string().min(1)).min(2)}).strict();
export const combinedInput = selection.extend({internalNotes:z.string().nullish()});
async function selectionRows(organizationId:string, ids:string[], tx?:StaffOperationTransaction) {
  return Promise.all(Array.from(new Set(ids)).map(async lineItemId => {
    const sources = await listEligibleProofArtworkSources(tx ?? db,{organizationId,lineItemId});
    return {lineItemId,sources,eligibleCount:sources.filter(s=>s.eligible).length};
  }));
}
function handles(rows:Awaited<ReturnType<typeof selectionRows>>) {
  return rows.map(({lineItemId,sources,eligibleCount})=>({lineItemId,eligibleCount,sources:sources.map(s=>({sourceType:s.sourceType,sourceId:s.sourceId,fileRecordId:s.fileRecordId,fileName:s.fileName,eligible:s.eligible,reason:s.eligibilityReason,side:s.side,quantity:s.productionQuantity ?? null,group:s.productionGroupId ?? null,authenticatedUrl:`/api/proofing/line-item/${encodeURIComponent(lineItemId)}/eligible-artwork/${encodeURIComponent(s.sourceType)}/${encodeURIComponent(s.sourceId)}/preview`}))}));
}
export const combinedReview = defineStaffRead({id:'proofing.combinedReview',description:'Review the native eligible artwork for selected proof lines.',input:selection,
  transports:[{method:'POST',path:'/api/proofing/combined/review'}],available:()=>true,authorize:()=>{},read:async(a,i)=>({rows:await selectionRows(a.organizationId,i.lineItemIds)}),
  projectForDispatch:(_a,r)=>({rows:handles((r as {rows:Awaited<ReturnType<typeof selectionRows>>}).rows)})});

type Actor={organizationId:string;userId:string;email?:string|null;ipAddress?:string|null;userAgent?:string|null};
type Members=Awaited<ReturnType<typeof currentCombinedProofMembers>>;
const stageType='combined_proof_render';
const manifest=(members:Members)=>createHash('sha256').update(JSON.stringify(members.map(m=>({snapshot:m.snapshot,sources:m.sources.map(s=>({sourceType:s.sourceType,sourceId:s.sourceId,fileRecordId:s.fileRecordId,checksum:s.checksum,updatedAt:s.updatedAt,side:s.side,quantity:s.productionQuantity,group:s.productionGroupId,fileName:s.fileName})),sortOrder:m.sortOrder})))).digest('hex');
const stagedInput=combinedInput.extend({sourceId:z.string().uuid()});
const stageData=z.object({digest:z.string(),artifact:proofArtifactSummarySchema,fileRecordId:z.string(),expiresAt:z.number(),used:z.literal(false)});
async function artifactRecord(tx:StaffOperationTransaction,organizationId:string,id:string){
  const [attachment]=await tx.select({id:orderAttachments.fileRecordId}).from(orderAttachments).innerJoin(orders,eq(orders.id,orderAttachments.orderId)).where(and(eq(orders.organizationId,organizationId),eq(orderAttachments.id,id),eq(orderAttachments.role,'proof'))).limit(1);
  if(!attachment?.id) throw new StaffOperationError(409,'Rendered proof file unavailable'); return attachment.id;
}
export async function stageCombinedTx(tx:StaffOperationTransaction,a:Actor,i:z.infer<typeof selection>) {
  const {members,artifact}=await renderCombinedProof(tx,{...i,organizationId:a.organizationId,actorUserId:a.userId});
  const fileRecordId=await artifactRecord(tx,a.organizationId,artifact.attachmentId);
  const [row]=await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'CREATE',entityType:stageType,entityId:artifact.attachmentId,description:'Rendered combined proof for staff review',
    newValues:{artifact,fileRecordId,digest:manifest(members),expiresAt:Date.now()+3600000,used:false}}).returning({sourceId:auditLogs.id});
  return {sourceId:row.sourceId,lineItemIds:members.map(m=>m.snapshot.lineItemId),fileName:artifact.fileName};
}
export const stageCombined=defineStaffProtected({id:'proofing.stageCombinedRender',version:'1',input:selection,description:'Render selected proof lines from the same order into a private source. Read stagingResult using the confirmed plan ID.',transports:[{method:'POST',path:'/api/proofing/combined/staged-render'}],available:()=>true,authorize:async(a,i,tx)=>{for(const lineItemId of i.lineItemIds)await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId});},effects:['Render one private combined PDF and prepare its reusable handle. No proof version, customer notification or approval.'],
  async preview(a,i,tx){const members=await currentCombinedProofMembers(tx??db,{...i,organizationId:a.organizationId,actorUserId:a.userId});return {summary:`Stage a combined PDF for ${members.length} lines`,details:{orderId:members[0].snapshot.orderId,lineItemIds:members.map(m=>m.snapshot.lineItemId)},revision:manifest(members)};},
  async execute(a,i,tx){const revision=manifest(await currentCombinedProofMembers(tx,{...i,organizationId:a.organizationId,actorUserId:a.userId}));return queueStage(tx,a,'proofing.stageCombinedRender',i.lineItemIds[0],revision,{ids:i.lineItemIds});}});
async function loadStage(a:Actor,i:z.infer<typeof stagedInput>,tx?:StaffOperationTransaction) {
  const q=(tx??db).select({data:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId),eq(auditLogs.id,i.sourceId),eq(auditLogs.entityType,stageType))).limit(1);
  const [row]=await (tx?q.for('update'):q), stage=stageData.safeParse(row?.data);
  if(!stage.success||stage.data.expiresAt<Date.now()) throw new StaffOperationError(409,'Render a current combined proof first');
  const members=await currentCombinedProofMembers(tx??db,{organizationId:a.organizationId,actorUserId:a.userId,lineItemIds:i.lineItemIds});
  if(manifest(members)!==stage.data.digest || (tx && await artifactRecord(tx,a.organizationId,stage.data.artifact.attachmentId)!==stage.data.fileRecordId)) throw new StaffOperationError(409,'Selection or rendered proof changed');
  return {members,stage:stage.data};
}
export async function createCombinedTx(tx:StaffOperationTransaction,a:Actor,i:z.infer<typeof combinedInput>,sourceId?:string) {
  const args={organizationId:a.organizationId,actorUserId:a.userId,...i};
  const staged=sourceId?await loadStage(a,{...i,sourceId},tx):null;
  const result=staged?await publishCombinedProof(tx,args,staged.members,staged.stage.artifact):await createGeneratedCombinedProofVersion(tx,args);
  if(staged && sourceId) await tx.update(auditLogs).set({newValues:{...staged.stage,used:true}}).where(and(eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.id,sourceId)));
  await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'CREATE',entityType:'line_item_proof_version',entityId:result.proofVersion.id,
    entityName:`Combined proof v${result.proofVersion.versionNumber}`,description:`Created combined proof draft for ${result.lineItems.length} line items`,
    newValues:{lineItemIds:result.lineItems.map(l=>l.lineItemId),proofFileId:result.proofVersion.proofFileId,versionNumber:result.proofVersion.versionNumber,status:result.proofVersion.status},ipAddress:a.ipAddress,userAgent:a.userAgent});
  return result;
}
export const combinedCreate = defineStaffProtected({id:'proofing.createCombinedDraft',description:'Publish a combined draft from the current staff-rendered PH source handle. Does not send or approve.',version:'1',input:stagedInput,
  transports:[{method:'POST',path:'/api/proofing/combined/versions'}],effects:['Generate and store a proof PDF, link the selected lines to the draft version and record its audit entry.'],available:()=>true,
   async authorize(a,i,tx) { for(const lineItemId of Array.from(new Set(i.lineItemIds))) await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId}); },
  async preview(a,i,tx) {
    if(tx) await lockWorkflowLines(tx,a.organizationId,i.lineItemIds);
    const {stage}=await loadStage(a,i,tx);
    const rows=handles(await selectionRows(a.organizationId,i.lineItemIds,tx));
    const lines=await Promise.all(rows.map(async row=>{const l=await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId:row.lineItemId});return {lineItemId:row.lineItemId,orderId:l.orderId,requiresProof:l.requiresProofApproval,updatedAt:l.earlyReleaseReview?.expectedUpdatedAt,proofVersionId:l.currentActionableProofVersionId};}));
    if(rows.length<2||rows.some(r=>!r.eligibleCount)||lines.some(l=>!l.requiresProof)||new Set(lines.map(l=>l.orderId)).size!==1) throw new StaffOperationError(409,'Select at least two proof-required lines with eligible artwork on the same order');
    const details={lines,rows,sourceId:i.sourceId,fileName:stage.artifact.fileName,digest:stage.digest,internalNotes:i.internalNotes??null};return {summary:`Publish a combined proof draft for ${lines.length} lines`,details,revision:JSON.stringify(details)}; },
  async execute(a,i,tx) { const {proofVersion,lineItems}=await createCombinedTx(tx,a,i,i.sourceId);return {proofVersionId:proofVersion.id,lineItemIds:lineItems.map(l=>l.lineItemId),authenticatedUrl:`/api/proofing/versions/${encodeURIComponent(proofVersion.id)}/file/content`}; } });
