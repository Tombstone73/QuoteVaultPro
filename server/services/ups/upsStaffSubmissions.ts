import { eq, sql } from 'drizzle-orm';
import { organizationAiSettings } from '@shared/schema';
import { db } from '../../db';
import { isDeepStrictEqual } from 'node:util';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fingerprint } from '../../operations/readEvidence';
import { readNativeReview } from '../assistant/execution/nativeOperationReview';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { hasCurrentStaffMembership } from '../../operations/currentStaffMembership';
import { upsSubmissionReceipt } from '../../operations/staffBatchReceipt';
import { afterOperationalCommit } from '../operationalDependencyEvents';
import { wakeStaffRecovery } from '../staffRecoveryWorkers';
import { FulfillmentHttpError } from '../fulfillment/types';
import { buyUpsLabel, upsPurchaseConfirmsShipment, voidUpsLabel } from './upsLabels';
import { upsEnvironmentMode } from './upsConnection';

type Operation = 'ups.purchaseLabel' | 'ups.voidLabel';

// Only the mounted authenticated POST installs this context; never infer browser intent from missing GO credentials.
const attended = new AsyncLocalStorage<{operation:Operation; result?:unknown}>();
export async function attendedUpsResult(operation:Operation, execute:()=>Promise<unknown>) {
  const reply:{operation:Operation;result?:unknown}={operation};
  const result=await attended.run(reply,execute);
  return reply.result ?? result;
}

async function browserBinding(tx:StaffOperationTransaction,a:StaffOperationActor,op:Operation,input:{shipmentId:string;purchaseId?:string;quoteId?:string}) {
  const {rows:[ship]}=await tx.execute(sql`select status,updated_at from shipments where organization_id=${a.organizationId} and id=${input.shipmentId}`);
  if(op==='ups.voidLabel'){
    const {rows:[p]}=await tx.execute(sql`select status,updated_at,environment,provider_shipment_id from ups_label_purchases where organization_id=${a.organizationId} and shipment_id=${input.shipmentId} and id=${input.purchaseId}`);
    if(!p||!ship)throw new FulfillmentHttpError(404,'UPS label not found.','NOT_FOUND');
    return {accepted:p.status==='VOID_ACCEPTED',revision:fingerprint([op,input,ship,p])};
  }
  if(!ship)throw new FulfillmentHttpError(404,'Shipment not found.','NOT_FOUND');
  const {rows:orders}=await tx.execute(sql`select o.id,o.updated_at,o.shipping_cents,o.shipping_charge_decision from shipment_orders so join orders o on o.id=so.order_id and o.organization_id=so.organization_id where so.organization_id=${a.organizationId} and so.shipment_id=${input.shipmentId} order by o.id`);
  const {rows:fees}=await tx.execute(sql`select ups_shipping_handling_fee_cents from company_settings where organization_id=${a.organizationId}`);
  const markShipped = await upsPurchaseConfirmsShipment(a.organizationId, upsEnvironmentMode(), tx);
  // Preserve the binding for already queued manual purchases.
  return {accepted:false,revision:fingerprint(markShipped ? [op,input,ship,orders,fees,markShipped] : [op,input,ship,orders,fees])};
}

export async function enqueueUpsSubmission(a:StaffOperationActor, operation:Operation, version:string, input:{shipmentId:string}, tx:StaffOperationTransaction) {
  const review=a.confirmedReview;
  const browser=attended.getStore();
  if(!review && browser?.operation===operation){
    if(!await hasCurrentStaffMembership(a,tx))throw new StaffOperationError(403,'Current staff authority required.');
    const binding=await browserBinding(tx,a,operation,input);
    if(binding.accepted)return {status:'VOID_ACCEPTED',carrierCreditConfirmed:false};
    const {rows:[row]}=await tx.execute(sql`insert into ups_staff_submissions
      (organization_id,actor_user_id,actor_role,origin,shipment_id,operation,operation_version,reviewed_revision,reviewed_input)
      values (${a.organizationId},${a.userId},${a.organizationRole},'browser',${input.shipmentId},${operation},${version},${binding.revision},${JSON.stringify(input)}::jsonb)
      on conflict do nothing returning id`);
    if(!row)throw new FulfillmentHttpError(409,'A UPS submission is already in progress.',operation==='ups.voidLabel'?'UPS_VOID_UNAVAILABLE':'UPS_PURCHASE_EXISTS');
    afterOperationalCommit(async()=>{
      try { browser.result = await deliverUpsSubmission(String(row.id), true); }
      catch (error) {
        wakeStaffRecovery('UPS_SUBMISSIONS', Date.now() + 120_000);
        throw error;
      }
    });
    return {submissionId:String(row.id),state:'queued'};
  }
  if(!review || review.operation!==operation || review.version!==version) throw new StaffOperationError(403,'A current confirmed carrier review is required.');
  const {rows:[row]}=await tx.execute(sql`insert into ups_staff_submissions
    (organization_id,actor_user_id,actor_role,plan_id,shipment_id,operation,operation_version,reviewed_revision,reviewed_input)
    values (${a.organizationId},${a.userId},${a.organizationRole},${review.planId},${input.shipmentId},${operation},${version},${review.revision},${JSON.stringify(input)}::jsonb)
    returning id`);
  const id=String(row.id);
  afterOperationalCommit(async()=>{try{await deliverUpsSubmission(id);}catch{
    wakeStaffRecovery('UPS_SUBMISSIONS', Date.now() + 60_000);
    console.warn('[UPS] Committed submission requires status review:',id);
  }});
  return upsSubmissionReceipt({submissionId:id,state:'queued' as const});
}

export async function deliverUpsSubmission(id:string, returnNative=false) {
  // The claim commits before any credential refresh or carrier request. A crashed claim is never reset on a timer.
  const {rows:[row]}=await db.execute(sql`update ups_staff_submissions set state='claimed',updated_at=now()
    where id=${id} and state='queued' returning *`);
  if(!row){if(returnNative)throw new FulfillmentHttpError(409,'Submission already claimed. Refresh UPS history.','UPS_SUBMISSION_CLAIMED');return;}
  const a:StaffOperationActor={organizationId:String(row.organization_id),userId:String(row.actor_user_id),organizationRole:String(row.actor_role),permissions:[]};
  let state:'blocked'|'uncertain'|'succeeded'='blocked', purchaseId:string|null=null;
  let result:unknown, failure:unknown;
  const {purchase,voidLabel}=await import('../../operations/upsShipping');
  try {
    const op=row.operation===purchase.id?purchase:voidLabel;
    if(op.id!==row.operation || op.version!==row.operation_version)throw new StaffOperationError(409,'Carrier workflow version changed.');
    const guard=async(tx:StaffOperationTransaction)=>{
      if(!await hasCurrentStaffMembership(a,tx))throw new StaffOperationError(403,'Staff authority changed.');
      if(row.origin==='browser'){
        if(row.plan_id!==null || (op===voidLabel && !await voidLabel.available(a,tx)))throw new StaffOperationError(403,'Authorization changed.');
        const i=op===purchase?purchase.input.parse(row.reviewed_input):voidLabel.input.parse(row.reviewed_input);
        const binding=await browserBinding(tx,a,op===purchase?'ups.purchaseLabel':'ups.voidLabel',i);
        if(i.shipmentId!==row.shipment_id || binding.revision!==row.reviewed_revision)throw new FulfillmentHttpError(409,'Shipment changed after submission. Refresh before proceeding.',op===purchase?'UPS_RATE_STALE':'UPS_VOID_UNAVAILABLE');
        return;
      }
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
    if(op===purchase){const i=purchase.input.parse(row.reviewed_input);const bought=await buyUpsLabel(a.organizationId,i.shipmentId,i,a.userId,guard,bindAttempt,a);purchaseId=bought.attemptId;result=bought;}
    else {const i=voidLabel.input.parse(row.reviewed_input);purchaseId=i.purchaseId;result=await voidUpsLabel(a.organizationId,i.purchaseId,a.userId,guard,bindAttempt);}
    state='succeeded';
  }catch(error){
    failure=error;
    if(error instanceof StaffOperationError || (error instanceof FulfillmentHttpError && error.code && ['UPS_PURCHASE_REJECTED','UPS_VOID_REJECTED','UPS_RATE_STALE','UPS_PURCHASE_EXISTS','UPS_VOID_UNAVAILABLE'].includes(error.code)))state='blocked';
  }
  await db.execute(sql`update ups_staff_submissions set state=case when ${state} = 'uncertain' and purchase_id is null and operation = 'ups.purchaseLabel' then 'blocked' else ${state} end,purchase_id=coalesce(purchase_id,${purchaseId}::uuid),updated_at=now() where id=${id} and state='claimed'`);
  if(returnNative){if(failure)throw failure;return result;}
}

export async function recoverQueuedUpsSubmissions() {
  const { rows } = await db.execute(sql`select id,
    case when origin = 'reviewed' then created_at else created_at + interval '2 minutes' end as due_at
    from ups_staff_submissions where state = 'queued' order by due_at, id limit 20`);
  const now = Date.now();
  let processed = 0;
  for (const row of rows) {
    const dueAt = row.due_at instanceof Date ? row.due_at : new Date(String(row.due_at));
    if (dueAt.getTime() > now) return { processed, nextDueAt: dueAt };
    await deliverUpsSubmission(String(row.id));
    processed++;
  }
  return { processed, nextDueAt: processed === 20 ? new Date(now + 60_000) : null };
}
