import {and,eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,orders,orderLineItems,organizations} from '@shared/schema';
import {db} from '../db';
import {createAndSendProofVersion,resolveLineItemProofingTruth} from '../services/proofingService';
import {claimProofEmailDelivery,deliverQueuedStaffProof} from '../services/proofEmailDelivery';
import {afterOperationalCommit} from '../services/operationalDependencyEvents';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';
import {preparedSendSource} from './singleProofDraft';

const fields=z.object({lineItemId:z.string().min(1),internalNotes:z.string().nullish(),sentToName:z.string().nullish(),sentToEmail:z.string().nullish(),customerMessage:z.string().nullish(),subject:z.string().nullish()});
const stagedInput=fields.extend({mode:z.enum(['generated','uploaded']),sourceId:z.string().uuid()}).strict();
type SendInput=z.infer<typeof fields>&{mode:'generated'|'uploaded';proofFileId?:string|null;artworkSourceIds?:string[]|null};
export function recipients(value:string|null|undefined){const emails=(value??'').split(/[;,]/).map(e=>e.trim()).filter(Boolean);if(emails.some(e=>!z.string().email().safeParse(e).success))throw Object.assign(new StaffOperationError(400,'Invalid proof recipient email'),{statusCode:400});return emails.length?emails.join(', '):null;}
async function context(org:string,lineId:string,tx?:StaffOperationTransaction){const [r]=await(tx??db).select({customerId:orders.customerId,updatedAt:orderLineItems.updatedAt,disclaimer:sql<string|null>`${organizations.settings}->'preferences'->'proofing'->>'defaultProofDisclaimerText'`}).from(orderLineItems).innerJoin(orders,and(eq(orders.id,orderLineItems.orderId),eq(orders.organizationId,org))).innerJoin(organizations,eq(organizations.id,org)).where(eq(orderLineItems.id,lineId)).limit(1);if(!r)throw new StaffOperationError(404,'Proof line not found');return {...r,disclaimer:r.disclaimer?.trim()||null};}
export async function sendNewProofTx(tx:StaffOperationTransaction,a:StaffOperationActor,i:SendInput,origin:string,requestId?:string,preparedGeneratedId?:string){
  const {organizationId,userId}=a,recipient=recipients(i.sentToEmail),ctx=await context(organizationId,i.lineItemId,tx);
  const created=await createAndSendProofVersion(tx,{...i,organizationId,actorUserId:userId,sentToEmail:recipient,customerVisibleDisclaimer:ctx.disclaimer},preparedGeneratedId);
  let attemptId:string|null=null;
  if(recipient){attemptId=await claimProofEmailDelivery(tx,{organizationId,actorUserId:userId,proofVersionId:created.proofVersion.id,requestId});
    const job={dispatch:'queued',customerId:ctx.customerId,proofFileId:created.proofVersion.proofFileId,recipient,origin,composer:{subject:i.subject?.trim()||null,sentToName:i.sentToName??null,customerMessage:i.customerMessage??null,fromName:a.email||'Your account manager'}};
    await tx.update(auditLogs).set({newValues:sql`${auditLogs.newValues} || ${JSON.stringify(job)}::jsonb`}).where(and(eq(auditLogs.id,attemptId!),eq(auditLogs.organizationId,organizationId)));
  }
  const releaseNumber = created.proofVersion.customerVersionNumber ?? created.proofVersion.versionNumber;
  await tx.insert(auditLogs).values({organizationId,userId,userName:a.email,actionType:'CREATE',entityType:'line_item_proof_version',entityId:created.proofVersion.id,entityName:`Proof v${releaseNumber}`,description:`${i.mode==='generated'?'Generated':'Uploaded'} and sent proof version ${releaseNumber} for line item ${i.lineItemId}`,newValues:{lineItemId:i.lineItemId,proofFileId:created.proofVersion.proofFileId,versionNumber:releaseNumber,status:created.proofVersion.status,mode:i.mode,snapshot:created.snapshot,artifact:created.artifact,workflowState:created.workflowTransition.toState},ipAddress:a.ipAddress,userAgent:a.userAgent});
  return {...created,proofing:await resolveLineItemProofingTruth(tx,{organizationId,lineItemId:i.lineItemId}),attemptId};
}
export const createAndSend=defineStaffProtected({id:'proofing.createAndSend',version:'1',description:'Create and send a new proof from the selected generated or uploaded PH render. Omitting recipients opens review without emailing.',input:stagedInput,transports:[{method:'POST',path:'/api/proofing/line-item/:lineItemId/send-proof'}],available:()=>true,authorize:async(a,i,tx)=>{await context(a.organizationId,i.lineItemId,tx);},effects:['Publish the selected original and open customer review. If recipients are specified, queue the reviewed notification after commit.'],
  async preview(a,i,tx){const {file,stage,latest}=await preparedSendSource(a,i,tx),recipient=recipients(i.sentToEmail),ctx=await context(a.organizationId,i.lineItemId,tx);const details={...i,...ctx,recipient,proofFileId:file.id,fileName:file.name,recordId:file.recordId,digest:stage.digest,latest};return {summary:`Create ${i.mode} proof ${recipient?'and email '+recipient:'for review without email'}`,details,revision:JSON.stringify(details)};},
  async execute(a,i,tx){const {stage}=await preparedSendSource(a,i,tx);const configured=process.env.APP_PUBLIC_WEB_ORIGIN||process.env.APP_URL;let origin='';if(recipients(i.sentToEmail)){const url=z.string().url().safeParse(configured);if(!url.success||new URL(url.data).protocol!=='https:')throw new StaffOperationError(409,'Configure the public proof HTTPS origin before sending');origin=new URL(url.data).origin;}
    const r=await sendNewProofTx(tx,a,{...i,artworkSourceIds:stage.input.mode==='generated'?stage.input.artworkSourceIds:null,proofFileId:stage.fileId},origin,undefined,i.mode==='generated'?stage.fileId:undefined);
    await tx.update(auditLogs).set({newValues:{...stage,used:true}}).where(and(eq(auditLogs.id,i.sourceId),eq(auditLogs.organizationId,a.organizationId)));
    if(r.attemptId)afterOperationalCommit(async()=>{await deliverQueuedStaffProof(r.attemptId!);});return {proofVersionId:r.proofVersion.id,status:r.proofVersion.status,delivery:r.attemptId?'queued':'not_requested'};}});
