import { eq, sql } from 'drizzle-orm';
import { organizationAiSettings } from '@shared/schema';
import { db } from '../../db';
import { isDeepStrictEqual } from 'node:util';
import { readNativeReview } from '../assistant/execution/nativeOperationReview';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { hasCurrentStaffMembership } from '../../operations/currentStaffMembership';
import { upsSubmissionReceipt } from '../../operations/staffBatchReceipt';
import { afterOperationalCommit } from '../operationalDependencyEvents';
import { FulfillmentHttpError } from '../fulfillment/types';
import { buyUpsLabel, voidUpsLabel } from './upsLabels';

type Operation = 'ups.purchaseLabel' | 'ups.voidLabel';

export async function enqueueUpsSubmission(a:StaffOperationActor, operation:Operation, version:string, input:{shipmentId:string}, tx:StaffOperationTransaction) {
  const review=a.confirmedReview;
  if(!review || review.operation!==operation || review.version!==version) throw new StaffOperationError(403,'A current confirmed carrier review is required.');
  const {rows:[row]}=await tx.execute(sql`insert into ups_staff_submissions
    (organization_id,actor_user_id,actor_role,plan_id,shipment_id,operation,operation_version,reviewed_revision,reviewed_input)
    values (${a.organizationId},${a.userId},${a.organizationRole},${review.planId},${input.shipmentId},${operation},${version},${review.revision},${JSON.stringify(input)}::jsonb)
    returning id`);
  const id=String(row.id);
  afterOperationalCommit(async()=>{try{await deliverUpsSubmission(id);}catch{console.warn('[UPS] Committed submission requires status review:',id);}});
  return upsSubmissionReceipt({submissionId:id,state:'queued' as const});
}

export async function deliverUpsSubmission(id:string) {
  // The claim commits before any credential refresh or carrier request. A crashed claim is never reset on a timer.
  const {rows:[row]}=await db.execute(sql`update ups_staff_submissions set state='claimed',updated_at=now()
    where id=${id} and state='queued' returning *`);
  if(!row)return;
  const a:StaffOperationActor={organizationId:String(row.organization_id),userId:String(row.actor_user_id),organizationRole:String(row.actor_role),permissions:[]};
  let state:'blocked'|'uncertain'|'succeeded'='blocked', purchaseId:string|null=null;
  const {purchase,voidLabel}=await import('../../operations/upsShipping');
  try {
    const op=row.operation===purchase.id?purchase:voidLabel;
    if(op.id!==row.operation || op.version!==row.operation_version)throw new StaffOperationError(409,'Carrier workflow version changed.');
    const guard=async(tx:StaffOperationTransaction)=>{
      if(!await hasCurrentStaffMembership(a,tx))throw new StaffOperationError(403,'Staff authority changed.');
      const {rows:[plan]}=await tx.execute(sql`select p.sanitized_arguments,p.conversation_id,p.turn_id from ai_execution_plans p
        where p.id=${row.plan_id} and p.org_id=${a.organizationId} and p.user_id=${a.userId} and p.status='succeeded'
        and exists(select 1 from ai_confirmations c where c.plan_id=p.id and c.org_id=p.org_id and c.user_id=p.user_id and c.status='used')`);
      if(!plan)throw new StaffOperationError(409,'No committed GO receipt.');
      const reviewed=readNativeReview(plan.sanitized_arguments,{organizationId:a.organizationId,userId:a.userId,conversationId:String(plan.conversation_id),turnId:String(plan.turn_id)});
      if(reviewed.proposalId!==row.plan_id || reviewed.operation!==op.id || reviewed.snapshot.version!==op.version || reviewed.snapshot.revision!==row.reviewed_revision ||
        !isDeepStrictEqual(reviewed.snapshot.input,row.reviewed_input) || reviewed.snapshot.input.shipmentId!==row.shipment_id)throw new StaffOperationError(409,'Stored submission does not match its GO receipt.');
      const [settings]=await tx.select({master:organizationAiSettings.isEnabled,assistant:organizationAiSettings.assistantEnabled}).from(organizationAiSettings)
        .where(eq(organizationAiSettings.orgId,a.organizationId)).for('share');
      if(!settings?.master || !settings.assistant || (op===voidLabel && !await voidLabel.available(a)))throw new StaffOperationError(403,'Authorization changed.');
      const preview=op===purchase ? await purchase.preview(a,purchase.input.parse(row.reviewed_input),tx) : await voidLabel.preview(a,voidLabel.input.parse(row.reviewed_input));
      if(preview.revision!==row.reviewed_revision || !isDeepStrictEqual(preview.details,reviewed.snapshot.preview.details))throw new StaffOperationError(409,'Reviewed shipment state changed.');
    };
    await db.transaction(guard);
    state='uncertain';
    const bindAttempt=async(tx:StaffOperationTransaction,attemptId:string)=>{
      await tx.execute(sql`update ups_staff_submissions set purchase_id=${attemptId},updated_at=now() where id=${id} and state='claimed'`);
    };
    if(op===purchase){const i=purchase.input.parse(row.reviewed_input);const result=await buyUpsLabel(a.organizationId,i.shipmentId,i,a.userId,guard,bindAttempt);purchaseId=result.attemptId;}
    else {const i=voidLabel.input.parse(row.reviewed_input);purchaseId=i.purchaseId;await voidUpsLabel(a.organizationId,i.purchaseId,a.userId,guard,bindAttempt);}
    state='succeeded';
  }catch(error){
    if(error instanceof StaffOperationError || (error instanceof FulfillmentHttpError && error.code && ['UPS_PURCHASE_REJECTED','UPS_VOID_REJECTED','UPS_RATE_STALE','UPS_PURCHASE_EXISTS','UPS_VOID_UNAVAILABLE'].includes(error.code)))state='blocked';
  }
  await db.execute(sql`update ups_staff_submissions set state=${state},purchase_id=coalesce(purchase_id,${purchaseId}::uuid),updated_at=now() where id=${id} and state='claimed'`);
}

export async function recoverQueuedUpsSubmissions() {
  const {rows}=await db.execute(sql`select id from ups_staff_submissions where state='queued' order by created_at,id limit 20`);
  for(const row of rows)await deliverUpsSubmission(String(row.id));
}
