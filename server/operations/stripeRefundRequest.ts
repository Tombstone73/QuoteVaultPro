import { and,eq,sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs,integrationConnections,invoices,payments,stripeRefundRequests } from '@shared/schema';
import { db } from '../db';
import { getStripeClient } from '../lib/stripe';
import { resolveStripeReadiness } from '../services/stripeReadiness.service';
import { resolveStripeRefundProviderLineage } from '../services/stripePaymentLineage.service';
import { getStripeRefundEligibility,stripeRefundIdempotencyKey,validateStripeRefundAmount } from '../services/stripeRefund.service';
import { defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';
import { stripeAdmin } from './stripeAccounting';

const input=z.object({invoiceId:z.string().min(1).max(128),paymentId:z.string().min(1).max(128),amountCents:z.number().int().positive().max(99_999_999),requestId:z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/)}).strict();
type Input=z.infer<typeof input>;
function conflict(code:string,message:string):never{throw Object.assign(new StaffOperationError(409,message),{code});}
async function inspect(a:StaffOperationActor,i:Input,tx?:StaffOperationTransaction){
  const runner=tx??db;
  if(tx)await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`stripe-refund:${a.organizationId}:${i.paymentId}`}))`);
  const query=runner.select({payment:payments}).from(payments).innerJoin(invoices,and(eq(invoices.id,payments.invoiceId),eq(invoices.organizationId,payments.organizationId))).where(and(eq(payments.organizationId,a.organizationId),eq(payments.invoiceId,i.invoiceId),eq(payments.id,i.paymentId))).limit(1);
  const [row]=await(tx?query.for('update'):query);if(!row)throw new StaffOperationError(404,'Payment not found');
  const payment=row.payment,lineage=await resolveStripeRefundProviderLineage(runner,{organizationId:a.organizationId,payment});
  if(!lineage)conflict('STRIPE_REFUND_PAYMENT_INTENT_MISSING','The original Stripe payment reference is missing.');
  const [connection]=await runner.select({id:integrationConnections.id}).from(integrationConnections).where(and(eq(integrationConnections.organizationId,a.organizationId),eq(integrationConnections.provider,'stripe'),eq(integrationConnections.externalAccountId,lineage.stripeAccountId))).limit(1);
  if(!connection)conflict('STRIPE_REFUND_CONNECTED_ACCOUNT_MISMATCH','Stripe connected account does not match.');
  const effects=await runner.select({status:payments.status,amountCents:payments.amountCents,metadata:payments.metadata}).from(payments).where(and(eq(payments.organizationId,a.organizationId),eq(payments.invoiceId,i.invoiceId),eq(payments.provider,'stripe'),eq(payments.status,'refunded')));
  const reservations=await runner.select().from(stripeRefundRequests).where(and(eq(stripeRefundRequests.organizationId,a.organizationId),eq(stripeRefundRequests.paymentId,i.paymentId)));
  const idempotencyKey=stripeRefundIdempotencyKey({originalPaymentId:i.paymentId,requestId:i.requestId}),existing=reservations.find(r=>r.idempotencyKey===idempotencyKey);
  if(existing&&(existing.createdByUserId!==a.userId||existing.amountCents!==i.amountCents||existing.invoiceId!==i.invoiceId))conflict('STRIPE_REFUND_IDEMPOTENCY_CONFLICT','Request key belongs to another refund request.');
  if(existing?.status==='failed')conflict('STRIPE_REFUND_REQUEST_FAILED','This refund request was rejected.');
  const balance=getStripeRefundEligibility({originalPayment:{...payment,stripePaymentIntentId:lineage.paymentIntentId},refundEffects:effects,pendingReservationCents:reservations.filter(r=>['reserved','submitted'].includes(r.status)).reduce((n,r)=>n+r.amountCents,0)});
  if(!balance.ok)conflict(balance.code,balance.error);const amount=validateStripeRefundAmount(i.amountCents,balance.remainingCents);if(!existing&&!amount.ok)conflict(amount.code,amount.error);
  const details={invoiceId:i.invoiceId,paymentId:i.paymentId,amountCents:i.amountCents,currency:payment.currency,remainingCents:balance.remainingCents,pendingRefundCents:balance.pendingRefundCents,alreadyRefundedCents:balance.alreadyRefundedCents,existingRequestId:existing?.id??null};
  return {details,existing,lineage,idempotencyKey,revision:fingerprint([details,lineage.paymentIntentId,lineage.stripeAccountId,existing?.status??null])};
}
export const requestStripeRefund=defineStaffProtected({id:'invoices.requestStripeRefund',version:'1',description:'Request a real refund against one settled Stripe payment. No card data or payment confirmation token is accepted.',transports:[{method:'POST',path:'/api/invoices/:invoiceId/payments/:paymentId/stripe/refund'}],input,available:stripeAdmin,authorize:()=>{},
  effects:['Reserve the exact amount and submit a Stripe refund after commit. A lost response remains reserved for review, never automatically resubmitted. The local balance changes only after reconciliation.'],
  async preview(a,i,tx){const {details,revision}=await inspect(a,i,tx);return {summary:`Request ${details.amountCents} cents ${details.currency} back to the original payment`,details,revision};},
  async execute(a,i,tx){const s=await inspect(a,i,tx);let request=s.existing;
    if(!request){[request]=await tx.insert(stripeRefundRequests).values({organizationId:a.organizationId,invoiceId:i.invoiceId,paymentId:i.paymentId,amountCents:i.amountCents,currency:s.details.currency.toUpperCase(),createdByUserId:a.userId,stripePaymentIntentId:s.lineage.paymentIntentId,stripeAccountId:s.lineage.stripeAccountId,idempotencyKey:s.idempotencyKey,status:'reserved',metadata:{requestId:i.requestId,originalPaymentId:i.paymentId,submission:'queued'}}).returning();
      await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'stripe_refund_initiated',entityType:'invoice_payment',entityId:i.paymentId,entityName:i.invoiceId,description:'Reserved reviewed Stripe refund for submission.',newValues:{requestId:request.id,amountCents:i.amountCents,currency:s.details.currency}});}
    const uncertain=request.status==='reserved'&&request.metadata.submission!=='queued';
    return {requestId:request.id,paymentId:i.paymentId,amountCents:i.amountCents,processor:'stripe',status:uncertain?'uncertain':request.status,reused:!!s.existing};},
});

/** The durable claim is committed before the provider call. An interrupted claim is not reclaimable by a timeout. */
export async function submitReservedStripeRefund(target?:{organizationId:string;requestId:string}){
  const [request]=await db.transaction(async tx=>{
    const [row]=await tx.select().from(stripeRefundRequests).where(and(eq(stripeRefundRequests.status,'reserved'),sql`${stripeRefundRequests.metadata}->>'submission'='queued'`,...(target?[eq(stripeRefundRequests.organizationId,target.organizationId),eq(stripeRefundRequests.id,target.requestId)]:[]))).orderBy(stripeRefundRequests.createdAt).limit(1).for('update',{skipLocked:true});
    if(!row)return [];return tx.update(stripeRefundRequests).set({metadata:{...row.metadata,submission:'claimed'},updatedAt:new Date()}).where(eq(stripeRefundRequests.id,row.id)).returning();
  });if(!request)return null;
  const {organizationId,invoiceId,paymentId,stripePaymentIntentId,stripeAccountId,amountCents}=request;
  let submitting=false;
  async function finish(status:'reserved'|'submitted'|'failed',submission:string,stripeRefundId?:string){await db.transaction(async tx=>{
    const changed=await tx.update(stripeRefundRequests).set({status,metadata:{...request.metadata,submission},...(stripeRefundId&&{stripeRefundId}),updatedAt:new Date()}).where(and(eq(stripeRefundRequests.id,request.id),eq(stripeRefundRequests.organizationId,organizationId),eq(stripeRefundRequests.status,'reserved'))).returning({id:stripeRefundRequests.id});
    if(changed.length)await tx.insert(auditLogs).values({organizationId,userId:request.createdByUserId,actionType:status==='submitted'?'stripe_refund_submitted':status==='failed'?'stripe_refund_rejected':'stripe_refund_uncertain',entityType:'invoice_payment',entityId:paymentId,entityName:invoiceId,description:`Stripe refund submission: ${submission}`,newValues:{refundRequestId:request.id,amountCents}});
  });}
  try {
    const authorized=await db.execute(sql`select 1 from user_organizations m join users u on u.id=m.user_id join organizations o on o.id=m.organization_id where m.organization_id=${organizationId} and m.user_id=${request.createdByUserId} and m.role in ('owner','admin') and m.is_active and not o.is_archived and o.delete_state='active' and u.account_type='INTERNAL_USER' and u.role <> 'customer'`);
    if(!authorized.rows.length)throw new Error('Refund authority is no longer active.');
    const [payment]=await db.select().from(payments).where(and(eq(payments.id,paymentId),eq(payments.invoiceId,invoiceId),eq(payments.organizationId,organizationId))).limit(1);
    const lineage=payment&&await resolveStripeRefundProviderLineage(db,{organizationId,payment});if(!lineage||lineage.paymentIntentId!==stripePaymentIntentId||lineage.stripeAccountId!==stripeAccountId||!['succeeded','captured'].includes(payment.status)||payment.provider!=='stripe')throw new Error('Original payment changed.');
    const readiness=await resolveStripeReadiness(organizationId);if(!readiness.readyForPayments||readiness.stripeAccountId!==stripeAccountId)throw new Error('Connected account not ready.');
    const stripe=getStripeClient();const intent=await stripe.paymentIntents.retrieve(stripePaymentIntentId,{stripeAccount:stripeAccountId});
    const originalAmount=intent.amount_received??intent.amount;
    const matches=lineage.source==='legacy_invoice_payment'?originalAmount===payment.amountCents&&intent.metadata.invoiceId===invoiceId&&intent.metadata.stripeAccountId===stripeAccountId:originalAmount===lineage.batch.amountCents&&intent.metadata.customerPaymentBatchId===lineage.batch.id&&intent.metadata.customerId===lineage.batch.customerId;
    if(intent.id!==stripePaymentIntentId||intent.status!=='succeeded'||intent.metadata.organizationId!==organizationId||!matches||intent.currency.toUpperCase()!==request.currency.toUpperCase())throw new Error('Original payment could not be verified.');
    submitting=true;
    const refund=await stripe.refunds.create({payment_intent:stripePaymentIntentId,amount:amountCents,metadata:{organizationId,invoiceId,paymentId,stripeAccountId,refundRequestId:request.id}},{stripeAccount:stripeAccountId,idempotencyKey:request.idempotencyKey});
    if(!refund.id||refund.amount!==amountCents||refund.payment_intent!==stripePaymentIntentId)throw new Error('Invalid provider receipt');
    const failed=['failed','canceled'].includes(refund.status??'');await finish(failed?'failed':'submitted',failed?'rejected':'submitted',refund.id);return failed?'failed':'submitted';
  } catch(error){const definitive=!submitting||['StripeInvalidRequestError','StripePermissionError'].includes(String((error as {type?:string}).type));await finish(definitive?'failed':'reserved',definitive?'rejected':'uncertain');return definitive?'failed':'uncertain';}
}
