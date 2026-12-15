import {and,eq,sql} from 'drizzle-orm';
import {isDeepStrictEqual} from 'node:util';
import {z} from 'zod';
import {artifactStageSubmissions as jobs,auditLogs,organizationAiSettings} from '@shared/schema';
import {db} from '../db';
import {afterOperationalCommit} from '../services/operationalDependencyEvents';
import {wakeStaffRecovery} from '../services/staffRecoveryWorkers';
import {readNativeReview} from '../services/assistant/execution/nativeOperationReview';
import {hasCurrentStaffMembership} from './currentStaffMembership';
import {defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';

type Operation='proofing.stageSingleRender'|'proofing.stageCombinedRender'|'prepress.stageProductionCopy';
type Job=typeof jobs.$inferSelect;
const denied=()=>new StaffOperationError(409,'Staging authority or reviewed source changed');

export async function queueStage(tx:StaffOperationTransaction,a:StaffOperationActor,operation:Operation,target:string,revision:string,refs:object){
  const review=a.confirmedReview;
  if(!review||review.operation!==operation||review.version!=='1'||review.revision!==revision||!a.organizationRole)throw denied();
  await tx.insert(jobs).values({id:review.planId,organizationId:a.organizationId,actorUserId:a.userId,actorRole:a.organizationRole,operation,operationVersion:review.version,targetId:target,sourceRefs:refs,reviewedRevision:revision});
  await tx.insert(auditLogs).values({id:review.planId,organizationId:a.organizationId,userId:a.userId,actionType:'CREATE',entityType:'native_artifact_stage_request',entityId:target,description:'Requested private artifact preparation',newValues:{operation,target,revision}});
  afterOperationalCommit(async () => {
    if (process.env.ARTIFACT_STAGE_INLINE === 'false') {
      wakeStaffRecovery('ARTIFACT_STAGE_SUBMISSIONS');
      return;
    }
    try {
      await deliverStage(review.planId);
    } catch (error) {
      wakeStaffRecovery('ARTIFACT_STAGE_SUBMISSIONS', Date.now() + 60_000);
      throw error;
    }
  });
  return {requestId:review.planId,status:'pending'};
}

async function prepare(job:Job,tx:StaffOperationTransaction){
  const a:StaffOperationActor={organizationId:job.organizationId,userId:job.actorUserId,organizationRole:job.actorRole,permissions:['assistant.internal_staff']};
  if(!await hasCurrentStaffMembership(a,tx))throw denied();
  const [settings]=await tx.select().from(organizationAiSettings).where(eq(organizationAiSettings.orgId,a.organizationId)).for('share');
  if(!settings?.isEnabled||!settings.assistantEnabled)throw denied();
  const {rows:[p]}=await tx.execute(sql`select p.sanitized_arguments,p.conversation_id,p.turn_id from ai_execution_plans p where p.id=${job.id} and p.org_id=${a.organizationId} and p.user_id=${a.userId} and p.status='succeeded' and exists(select 1 from ai_confirmations c where c.plan_id=p.id and c.user_id=p.user_id and c.org_id=p.org_id and c.status='used') for share`);
  if(!p)throw denied();
  const reviewed=readNativeReview(p.sanitized_arguments,{organizationId:a.organizationId,userId:a.userId,conversationId:String(p.conversation_id),turnId:String(p.turn_id)});
  if(reviewed.proposalId!==job.id||reviewed.operation!==job.operation||reviewed.snapshot.version!==job.operationVersion||reviewed.snapshot.revision!==job.reviewedRevision)throw denied();
  function bind(version:string,target:string,refs:object,revision:string){if(version!==job.operationVersion||target!==job.targetId||!isDeepStrictEqual(refs,job.sourceRefs)||revision!==job.reviewedRevision)throw denied();}
  switch(job.operation){
    case 'proofing.stageSingleRender':{
      const {stageSingle:op,singleStageRefs,stageSingleDraft}=await import('./singleProofDraft');const i=op.input.parse(reviewed.snapshot.input);await op.authorize(a,i,tx);
      bind(op.version,i.selection.lineItemId,singleStageRefs(i.selection),(await op.preview(a,i,tx)).revision);
      return async()=>({sourceId:(await stageSingleDraft(tx,a,i.selection)).sourceId});
    }
    case 'proofing.stageCombinedRender':{
      const {stageCombined:op,stageCombinedTx}=await import('./combinedProofs');const i=op.input.parse(reviewed.snapshot.input);await op.authorize(a,i,tx);
      bind(op.version,i.lineItemIds[0],{ids:i.lineItemIds},(await op.preview(a,i,tx)).revision);
      return async()=>({sourceId:(await stageCombinedTx(tx,a,i)).sourceId});
    }
    case 'prepress.stageProductionCopy':{
      const {stageCopy:op,stageProductionCopy}=await import('./customerProductionArtwork');const i=op.input.parse(reviewed.snapshot.input);await op.authorize(a,i,tx);
      bind(op.version,i.lineItemId,{kind:i.sourceKind,ids:[i.sourceId]},(await op.preview(a,i,tx)).revision);
      return async()=>({copyId:(await stageProductionCopy(a,i,tx,job.reviewedRevision)).copyId});
    }
    default:throw denied();
  }
}

export async function deliverStage(id:string){
  // This claim commits before storage. A lost worker is not proof that the copy failed.
  const [job]=await db.update(jobs).set({state:'claimed',claimedAt:new Date()}).where(and(eq(jobs.id,id),eq(jobs.state,'queued'))).returning();
  if(!job)return;
  let started=false;
  try{await db.transaction(async tx=>{
    const work=await prepare(job,tx);started=true;const result=await work();
    await prepare(job,tx); // also reject source replacement during storage readback
    await tx.update(jobs).set({state:'ready',result,finishedAt:new Date()}).where(and(eq(jobs.id,id),eq(jobs.state,'claimed')));
  });}catch{
    await db.update(jobs).set({state:started?'uncertain':'blocked',finishedAt:new Date()}).where(and(eq(jobs.id,id),eq(jobs.state,'claimed')));
  }
}
export async function recoverQueuedStages(){
  const queued=await db.select({id:jobs.id}).from(jobs).where(eq(jobs.state,'queued')).orderBy(jobs.createdAt,jobs.id).limit(20);
  for(const row of queued)await deliverStage(row.id);
  return { processed: queued.length, nextDueAt: queued.length === 20 ? new Date(Date.now() + 60_000) : null };
}

export const stageReceipt=defineStaffRead({id:'proofing.stagingResult',description:'Inspect your staging request. Claimed or uncertain attempts must not be resubmitted automatically.',input:z.object({requestId:z.string().uuid()}).strict(),transports:[{method:'GET',path:'/api/proofing/staging-requests/:requestId'}],available:()=>true,authorize:()=>{},async read(a,{requestId}){
  const [row]=await db.select().from(jobs).where(and(eq(jobs.id,requestId),eq(jobs.organizationId,a.organizationId),eq(jobs.actorUserId,a.userId))).limit(1);
  if(!row){
    // Old pending audit records had no pre-storage claim fence. They are
    // evidence for reconciliation only; never import them as queued work.
    const [legacy]=await db.select({data:auditLogs.newValues}).from(auditLogs).where(and(eq(auditLogs.id,requestId),eq(auditLogs.entityType,'native_artifact_stage_request'),eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.userId,a.userId))).limit(1);
    const parsed=z.object({operation:z.string(),target:z.string(),status:z.enum(['ready','failed','pending']),sourceId:z.string().uuid().optional(),copyId:z.string().uuid().optional()}).safeParse(legacy?.data);
    if(!parsed.success)throw new StaffOperationError(404,'Staging request not found');
    const {operation,target,status,sourceId,copyId}=parsed.data;
    return {requestId,operation,target,status:status==='ready'?'ready':'uncertain',...(status==='ready'&&sourceId?{sourceId}:{}),...(status==='ready'&&copyId?{copyId}:{})};
  }
  const handle=row.state==='ready'?z.union([z.object({sourceId:z.string().uuid()}).strict(),z.object({copyId:z.string().uuid()}).strict()]).parse(row.result):{};
  return {requestId,operation:row.operation,target:row.targetId,status:row.state==='queued'?'pending':row.state,...handle};
}});
