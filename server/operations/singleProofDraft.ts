import {createHash} from 'node:crypto';
import {and,eq} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,fileRecords,orderAttachments,orders} from '@shared/schema';
import {db} from '../db';
import {lockWorkflowLines} from '../services/workflowMutationLock';
import {createLineItemProofVersion,createLineItemProofVersionFromExistingAttachment,generatedDraftInputs,prepareManualProofFile,publishGeneratedDraft,renderSingleDraft,resolveLineItemProofingTruth} from '../services/proofingService';
import {auditProofDraft} from './proofing';
import {queueStage} from './stagingRequest';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';

const id=z.string().min(1);
const metadata=z.object({lineItemId:id,internalNotes:z.string().max(10000).nullish(),customerMessage:z.string().max(10000).nullish(),pdfNotes:z.string().max(5000).nullish(),revisesProofVersionId:id.nullish(),expectedUpdatedAt:z.string().datetime().nullish()});
export const renderInput=z.discriminatedUnion('mode',[metadata.extend({mode:z.literal('generated'),artworkSourceIds:z.array(id).optional()}).strict(),metadata.extend({mode:z.literal('existing_attachment'),attachmentId:id}).strict(),metadata.extend({mode:z.literal('uploaded'),proofFileId:id}).strict()]);
type Render=z.infer<typeof renderInput>;
const handle=z.object({sourceId:z.string().uuid(),lineItemId:id}).strict();
const staged=z.object({input:renderInput,fileId:id,recordId:id,digest:id,expires:z.number(),used:z.literal(false)});
const entityType='single_proof_render';
async function attachment(org:string,lineItemId:string,attachmentId:string,tx?:StaffOperationTransaction){const [row]=await(tx??db).select({id:orderAttachments.id,recordId:fileRecords.id,checksum:fileRecords.checksum,name:orderAttachments.fileName,updatedAt:orderAttachments.updatedAt,role:orderAttachments.role}).from(orderAttachments).innerJoin(orders,and(eq(orders.id,orderAttachments.orderId),eq(orders.organizationId,org))).innerJoin(fileRecords,and(eq(fileRecords.id,orderAttachments.fileRecordId),eq(fileRecords.organizationId,org))).where(and(eq(orderAttachments.orderLineItemId,lineItemId),eq(orderAttachments.id,attachmentId))).limit(1);if(!row)throw new StaffOperationError(404,'Proof source not found on this line');return row;}
const args=(a:StaffOperationActor,i:Render)=>({...i,organizationId:a.organizationId,actorUserId:a.userId});
async function digest(a:StaffOperationActor,i:Render,tx?:StaffOperationTransaction){const basis=i.mode==='generated'?await generatedDraftInputs(tx??db,args(a,i)):await attachment(a.organizationId,i.lineItemId,i.mode==='uploaded'?i.proofFileId:i.attachmentId,tx);
  const safeBasis='sources' in basis?{snapshot:basis.snapshot,sources:basis.sources.map(s=>[s.sourceId,s.fileRecordId,s.checksum,s.updatedAt,s.side,s.productionGroupId,s.productionQuantity])}:basis;
  return createHash('sha256').update(JSON.stringify(safeBasis)).digest('hex');}
export async function stageSingleDraft(tx:StaffOperationTransaction,a:StaffOperationActor,i:Render){const fingerprint=await digest(a,i,tx), fileId=i.mode==='generated'?(await renderSingleDraft(tx,args(a,i))).artifact.attachmentId:await prepareManualProofFile(tx,{...args(a,i),attachmentId:i.mode==='uploaded'?i.proofFileId:i.attachmentId});
  const file=await attachment(a.organizationId,i.lineItemId,fileId,tx);const [row]=await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,actionType:'CREATE',entityType,entityId:fileId,description:'Prepared single-line proof for publication',newValues:{input:i,fileId,recordId:file.recordId,digest:fingerprint,expires:Date.now()+3600000,used:false}}).returning({sourceId:auditLogs.id});return {...row,lineItemId:i.lineItemId,fileName:file.name};}

export const stageSingle=defineStaffProtected({id:'proofing.stageSingleRender',version:'1',description:'Prepare a private single-line proof source from generated artwork, an upload, or an existing attachment. Read stagingResult with the confirmed plan ID for the handle.',input:z.object({selection:renderInput}).strict(),transports:[{method:'POST',path:'/api/proofing/line-item/:lineItemId/staged-render'}],available:()=>true,authorize:async(a,{selection},tx)=>{await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId:selection.lineItemId});},effects:['Prepare a verified private source handle for one hour. Do not publish, send, or change workflow.'],
  async preview(a,{selection},tx){const revision=await digest(a,selection,tx);return {details:{...selection,sourceFingerprint:revision},summary:`Stage ${selection.mode} proof for this line without publishing`,revision};},
  async execute(a,{selection},tx){return queueStage(tx,a,'proofing.stageSingleRender',selection.lineItemId,await digest(a,selection,tx),singleStageRefs(selection));}});
export function singleStageRefs(i:Render){return {mode:i.mode,ids:i.mode==='generated'?i.artworkSourceIds??[]:[i.mode==='uploaded'?i.proofFileId:i.attachmentId]};}
async function target(a:StaffOperationActor,i:z.infer<typeof handle>,tx?:StaffOperationTransaction){if(tx)await lockWorkflowLines(tx,a.organizationId,[i.lineItemId]);const q=(tx??db).select({v:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.id,i.sourceId),eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId),eq(auditLogs.entityType,entityType))).limit(1);const [row]=await(tx?q.for('update'):q);const p=staged.safeParse(row?.v);if(!p.success||p.data.expires<Date.now()||p.data.input.lineItemId!==i.lineItemId)throw new StaffOperationError(409,'Prepare the proof source again');const s=p.data,file=await attachment(a.organizationId,i.lineItemId,s.fileId,tx);
  if(file.recordId!==s.recordId||s.digest!==await digest(a,s.input,tx))throw new StaffOperationError(409,'Source artwork changed');const truth=await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId:i.lineItemId});
  if(truth.proofVersionHistory.some(v=>v.status==='awaiting_response'))throw new StaffOperationError(409,'Cancel the outstanding review first');const latest=truth.proofVersionHistory[0];if(s.input.revisesProofVersionId&&(latest?.id!==s.input.revisesProofVersionId||latest.updatedAt!==s.input.expectedUpdatedAt))throw new StaffOperationError(409,'Review the latest version first');return {s,file,latest};}
export const publishSingle=defineStaffProtected({id:'proofing.publishSingleDraft',description:'Publish the selected prepared single-line generated, uploaded, or existing-attachment proof as a draft.',version:'1',transports:[{method:'POST',path:'/api/proofing/line-item/:lineItemId/versions'}],input:handle,effects:['Publish prepared PDF, supersede obsolete drafts, preserve historical originals and audit. No email or approval.'],available:()=>true,authorize:async(a,i,tx)=>{await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId:i.lineItemId});},
  async preview(a,i,tx){const {s,file,latest}=await target(a,i,tx);const details={...s.input,sourceId:i.sourceId,fileName:file.name,recordId:file.recordId,digest:s.digest,previousVersion:latest?{id:latest.id,status:latest.status,updatedAt:latest.updatedAt}:null};return {summary:`Publish ${s.input.mode} proof draft from ${file.name}`,details,revision:JSON.stringify(details)};},
  async execute(a,i,tx){const {s}=await target(a,i,tx);const input=s.input,common={...args(a,input),createdByUserId:a.userId,manualSourceAttachmentId:input.mode==='generated'?null:input.mode==='uploaded'?input.proofFileId:input.attachmentId};const version=input.mode==='generated'?(await publishGeneratedDraft(tx,common,(await generatedDraftInputs(tx,common)).snapshot,s.fileId)).proofVersion:input.mode==='uploaded'?await createLineItemProofVersion(tx,{...common,proofFileId:s.fileId,sourceAction:'proof_file_uploaded'}):await createLineItemProofVersionFromExistingAttachment(tx,{...common,attachmentId:s.fileId});
    await auditProofDraft(tx,{...a,name:a.email},input.mode,i.lineItemId,version);await tx.update(auditLogs).set({newValues:{...s,used:true}}).where(and(eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.id,i.sourceId)));return {proofVersionId:version.id};}});

// Only a staff-rendered, current, actor-bound original can stand in for the
// separate storage transaction when create-and-send executes at serializable GO.
export async function preparedSendSource(a:StaffOperationActor,i:{lineItemId:string;sourceId:string;mode:'generated'|'uploaded'},tx?:StaffOperationTransaction){
  const {s,file,latest}=await target(a,i,tx);
  if(s.input.mode!==i.mode || s.input.revisesProofVersionId)throw new StaffOperationError(409,'Prepare a new proof of the selected kind');
  return {stage:s,file,latest:latest?{id:latest.id,status:latest.status,updatedAt:latest.updatedAt}:null};
}
