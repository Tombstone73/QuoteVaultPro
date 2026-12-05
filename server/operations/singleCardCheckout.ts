import { and,desc,eq,sql } from 'drizzle-orm';
import { z } from 'zod';
import {integrationConnections,invoices,payments,stripePaymentAttempts} from '@shared/schema';
import { normalizeInvoiceAccountingDisplay } from '@shared/invoiceAccountingDisplay';
import {getInvoiceFinancialPaymentEligibility} from '@shared/paymentOrchestration';
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { computeInvoicePaymentRollup } from '@shared/rollups/invoicePaymentRollup';
import { db } from '../db';
import { defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationRegistry,type StaffOperationTransaction } from './index';
import {hasCurrentStaffMembership} from './currentStaffMembership';
import {fingerprint} from './readEvidence';
import {registerDurableProviderSubmission} from '../services/productPlanningProviderSubmissions';
import {assertStripeAttemptIntent,reserveStripePaymentAttempt,resumeStripePaymentAttemptIntent,type ReservedStripePaymentAttempt} from '../services/stripePaymentAttempt.service';
import {resolveStripeRuntimeConfig} from '../services/stripeRuntimeConfig.service';
import {captureAndApply,retryByEvent} from '../services/stripePaymentReconciliationService';
import {getStripeClient} from '../lib/stripe';

const id=z.string().uuid(),base='/api/invoices/:id/payments/stripe/',key=z.object({invoiceId:id}).strict();
const review=key.extend({requestId:id,customerId:id,currency:z.string().regex(/^[A-Z]{3}$/),amountCents:z.number().int().positive().max(2147483647)});
const post=(s:string)=>[{method:'POST' as const,path:base+s}];
export const singlePaths={prepare:'payments.prepareInvoiceCard',status:'payments.invoiceCardStatus','start-reviewed':'payments.startInvoiceCard','reconcile-reviewed':'payments.reconcileInvoiceCard'};
export async function invoiceCardSource(a:Pick<StaffOperationActor,'organizationId'>,invoiceId:string,tx?:StaffOperationTransaction){
  const r=tx??db;
  const [invoice]=await r.select().from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.id,invoiceId))).limit(1);
  if(!invoice?.customerId)throw new StaffOperationError(404,'Invoice with a reviewable payer not found.');
  const rows=await r.select().from(payments).where(and(eq(payments.organizationId,a.organizationId),eq(payments.invoiceId,invoiceId)));
  const historical=resolveHistoricalArState(invoice);
  const imported=String(invoice.importSource||'').trim().toLowerCase()==='quickbooks';
  const approved=historical==='historical_open_ar_reconciled' && imported&&!invoice.isHistorical&&!!invoice.qbInvoiceId?.trim();
  const amountCents=approved?normalizeInvoiceAccountingDisplay({...invoice,payments:rows}).displayRemainingCents:computeInvoicePaymentRollup({invoiceTotalCents:Number(invoice.totalCents),payments:rows.map(p=>({id:p.id,status:p.status,amountCents:p.amountCents}))}).amountDueCents;
  return {invoice,eligible:(!historical||approved)&&getInvoiceFinancialPaymentEligibility({invoiceStatus:invoice.status,remainingCents:amountCents}).payable,approved,importedBlocked:!!historical&&(!approved||amountCents<=0||invoice.status==='void'),
    details:{organizationId:a.organizationId,invoiceId,customerId:invoice.customerId,currency:String(invoice.currency||'USD').toUpperCase(),amountCents}};
}
const source=invoiceCardSource;
export async function startStaffInvoiceAttempt(details:Awaited<ReturnType<typeof source>>,actorUserId:string,account:string,key:string|undefined,fresh:boolean){
  const {invoice,approved}=details;if(!details.eligible)throw new StaffOperationError(409,'Invoice is no longer collectible.');
  const {attempt}=await reserveStripePaymentAttempt({...details.details,channel:'staff',createdByUserId:actorUserId,stripeAccountId:account,checkoutRequestKey:key,newCheckoutOnly:fresh,expectedCustomerId:details.details.customerId,expectedInvoiceVersion:Number(invoice.invoiceVersion||1),metadata:{invoiceNumber:String(invoice.displayNumber||invoice.invoiceNumber||invoice.id),invoiceVersion:Number(invoice.invoiceVersion||1),customerId:details.details.customerId,importedQuickBooksInvoice:approved,qbInvoiceId:invoice.qbInvoiceId||null}});
  const pi=await resumeStripePaymentAttemptIntent(attempt);assertStripeAttemptIntent(attempt,pi);return {attempt,pi};
}
export async function invoiceReceiptObservation(org:string,invoiceId:string,intentId:string,account:string){
  const runtime=await resolveStripeRuntimeConfig(org);if(!runtime.ok||runtime.data.connectedAccountId!==account)throw new StaffOperationError(409,'Stripe unavailable or account changed.');
  const [attempt]=await db.select().from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.organizationId,org),eq(stripePaymentAttempts.invoiceId,invoiceId),eq(stripePaymentAttempts.stripePaymentIntentId,intentId))).limit(1);
  const [payment]=await db.select().from(payments).where(and(eq(payments.organizationId,org),eq(payments.invoiceId,invoiceId),eq(payments.provider,'stripe'),eq(payments.stripePaymentIntentId,intentId))).limit(1);
  if(!attempt&&!payment)throw new StaffOperationError(404,'Receipt not found.');
  const row=attempt??payment,pi=await getStripeClient().paymentIntents.retrieve(intentId,{stripeAccount:account});
  if(pi.id!==intentId||pi.metadata.organizationId!==org||pi.metadata.invoiceId!==invoiceId||(attempt&&(attempt.stripeAccountId!==account||pi.metadata.stripePaymentAttemptId!==attempt.id))||(payment&&payment.metadata?.stripeAccountId!==account))throw new StaffOperationError(409,'Receipt identity requires review.');
  const type=pi.status==='succeeded'?'payment_intent.succeeded':pi.status==='canceled'?'payment_intent.canceled':['requires_payment_method','payment_failed'].includes(pi.status)?'payment_intent.payment_failed':null;
  return {status:pi.status,prior:payment?.status,save:async(tx?:StaffOperationTransaction)=>{if(!type)return;const eventId=`stripe-browser-confirm:v2:${pi.id}:${type}`;
    const expected=type==='payment_intent.succeeded'?'succeeded':type==='payment_intent.canceled'?'canceled':'failed';
    const check=(r:Awaited<ReturnType<typeof captureAndApply>>)=>{if(!r.processed||r.invoiceId!==invoiceId||r.effect!==expected)throw new StaffOperationError(409,'Receipt requires reconciliation.');return r;};
    try{return check(await captureAndApply({eventId,type,organizationId:org,invoiceId,paymentIntentId:pi.id,paymentAttemptId:attempt?.id??null,providerPayerId:pi.metadata.customerId??null,stripeAccountId:account,amountCents:pi.status==='succeeded'?pi.amount_received:row.amountCents,currency:pi.currency,occurredAt:new Date()},tx));}catch(e){if((e as {code?:string}).code!=='STRIPE_EVENT_CONFLICT')throw e;return check(await retryByEvent(eventId,tx));}
  }};
}
const exact=(a:z.infer<typeof review>,b:{customerId:string;amountCents:number;currency:string})=>{
  if(a.customerId!==b.customerId||a.amountCents!==b.amountCents||a.currency!==b.currency)throw new StaffOperationError(409,'Review the current payer, amount and currency.');
};
export function registerInvoiceCardOperations(ops:StaffOperationRegistry){
  const available=async(a:StaffOperationActor,tx?:StaffOperationTransaction)=>['owner','admin'].includes(a.organizationRole??'')&&await hasCurrentStaffMembership(a,tx);
  ops.register(defineStaffRead({id:singlePaths.prepare,description:'Review a single staff invoice balance for attended card payment. No Stripe call.',input:key,transports:post('prepare'),available,authorize:()=>{},
    async read(a,i){const {details,eligible}=await source(a,i.invoiceId);return {...details,eligible};}}));
  ops.register(defineStaffRead({id:singlePaths.status,description:'Inspect recorded single-invoice Stripe attempts and reviewed request states. No Stripe credentials or checkout activity.',input:key,transports:post('status'),available,authorize:()=>{},
    async read(a,i){const {details}=await source(a,i.invoiceId);
      const attempts=await db.select({attemptId:stripePaymentAttempts.id,status:stripePaymentAttempts.status,amountCents:stripePaymentAttempts.amountCents,currency:stripePaymentAttempts.currency,paymentId:stripePaymentAttempts.paymentId}).from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.organizationId,a.organizationId),eq(stripePaymentAttempts.invoiceId,i.invoiceId))).orderBy(desc(stripePaymentAttempts.createdAt)).limit(25);
      const {rows:receipts}=await db.execute(sql`select id as "paymentId",amount_cents as "amountCents",currency,case when metadata->>'reconciliationRequired'='true' then 'held' when status in ('succeeded','captured') then 'posted' else 'not_posted' end as allocation from payments where organization_id=${a.organizationId} and invoice_id=${i.invoiceId} and provider='stripe' order by created_at desc limit 25`);
      const {rows:requests}=await db.execute(sql`select operation,state,input->>'requestId' as "requestId" from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation in (${singlePaths['start-reviewed']},${singlePaths['reconcile-reviewed']}) and input->>'invoiceId'=${i.invoiceId} order by created_at desc limit 25`);return {...details,attempts,receipts,requests};}}));
  const request={provider:'stripe',model:null,mode:'attended_invoice',promptVersion:'1',enabled:true};
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,id:singlePaths['start-reviewed'],description:'Start a fresh attended Stripe invoice checkout without recovering a previous claim.',input:review,transports:post('start-reviewed'),available,
    effects:['After committed GO reserve this invoice and create an unconfirmed intent. Continue in the invoice browser; inspect invoiceCardStatus before any retry.'],
    async prepare(a,i,tx){const {invoice,details,eligible,approved}=await source(a,i.invoiceId,tx);exact(i,details);
      if(!eligible)throw new StaffOperationError(409,'Invoice is ineligible.');
      const [connection]=await(tx??db).select({account:integrationConnections.externalAccountId,mode:integrationConnections.mode}).from(integrationConnections).where(and(eq(integrationConnections.organizationId,a.organizationId),eq(integrationConnections.provider,'stripe'),eq(integrationConnections.status,'connected'))).limit(1);
      if(!connection?.account)throw new StaffOperationError(409,'Stripe connection unavailable.');
      return {request,revision:fingerprint([details,a.userId,i,connection,invoice.invoiceVersion,approved,invoice.qbInvoiceId]),finish:async()=>{
        const runtime=await resolveStripeRuntimeConfig(a.organizationId);
        if(!runtime.ok||runtime.data.connectedAccountId!==connection.account||runtime.data.mode!==connection.mode)throw new Error('Stripe configuration changed.');
        const current=await source(a,i.invoiceId);exact(i,current.details);const {attempt}=await startStaffInvoiceAttempt(current,a.userId,runtime.data.connectedAccountId,i.requestId,true);return async()=>({attemptId:attempt.id});
      }};
    }});
  const receipt=review.extend({attemptId:id.optional(),paymentId:id.optional()}).refine(i=>!!i.attemptId!==!!i.paymentId);
  async function target(a:StaffOperationActor,i:z.infer<typeof receipt>,tx?:StaffOperationTransaction){const r=tx??db;
    const [row]=i.attemptId?await r.select().from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.organizationId,a.organizationId),eq(stripePaymentAttempts.invoiceId,i.invoiceId),eq(stripePaymentAttempts.id,i.attemptId))).limit(1):await r.select().from(payments).where(and(eq(payments.organizationId,a.organizationId),eq(payments.invoiceId,i.invoiceId),eq(payments.id,i.paymentId!),eq(payments.provider,'stripe'))).limit(1);
    const account=row&&('stripeAccountId' in row?row.stripeAccountId:row.metadata?.stripeAccountId);
    if(!row?.stripePaymentIntentId||typeof account!=='string'||!account||row.metadata?.customerId!==i.customerId)throw new StaffOperationError(409,'Payer-bound receipt and merchant required.');
    exact(i,{customerId:i.customerId,currency:row.currency,amountCents:row.amountCents});return {row,account};
  }
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,authorizeSettled:async(a,i,tx)=>{await target(a,i,tx);const {details}=await source(a,i.invoiceId,tx);if(details.customerId!==i.customerId||details.currency!==i.currency)throw new StaffOperationError(403,'Receipt target changed.');},id:singlePaths['reconcile-reviewed'],input:receipt,description:'Reconcile one exact invoice attempt or legacy payment, using its internal ID and verified processor outcome.',transports:post('reconcile-reviewed'),available,
    effects:['Post a verified success, failure or cancellation to the reviewed invoice. Processing and authentication remain with checkout; no replacement charge.'],
    async prepare(a,i,tx){const {row,account}=await target(a,i,tx);if(!['pending','failed'].includes(row.status))throw new StaffOperationError(409,'Receipt is no longer pending.');
      return {request,revision:fingerprint([a.organizationId,a.userId,i,row.status,account,row.stripePaymentIntentId]),finish:async()=>{
        const obs=await invoiceReceiptObservation(a.organizationId,i.invoiceId,row.stripePaymentIntentId!,account);
        return async tx=>{const result=await obs.save(tx);return {receiptId:row.id,invoiceId:i.invoiceId,status:obs.status,allocation:result?.reconciliationRequired?'held':result?.effect==='succeeded'?'posted':'not_posted'};};
      }};
    }});
}
