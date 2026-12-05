import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {attendedPaymentDecision} from './index';
import {confirmGroupedStripePayment} from '../services/billing/groupedStripePaymentOperations';
import {previewCustomerPayment} from '../services/billing/customerPaymentOperations';
import { integrationConnections } from '@shared/schema';
import { db } from '../db';
import { invoiceBulkGrantsForActor } from '../lib/invoiceBulkActionAuthority';
import { authorizedBatch, prepareFullBalanceStripePayment, readGroupedStripePayment,verifyGroupedStripeSuccess,applyGroupedStripeSuccess,initiateFullBalanceStripePayment } from '../services/billing/groupedStripePaymentOperations';
import {recoverStripeInvoiceClaims} from '../services/stripeInvoicePaymentClaims.service';
import { resolveStripeRuntimeConfig } from '../services/stripeRuntimeConfig.service';
import { registerDurableProviderSubmission } from '../services/productPlanningProviderSubmissions';
import { defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { fingerprint } from './readEvidence';

const base='/api/invoices/customer-payment/stripe/';
const browserIntent=z.object({paymentIntentId:z.string().trim().min(1)});
const browserSelection=z.object({invoiceIds:z.array(z.string().trim().min(1)).min(1).max(50)});
const jsonDecision=<S extends z.ZodTypeAny>(path:string,schema:S,work:(actor:StaffOperationActor,body:z.output<S>)=>Promise<unknown>)=>attendedPaymentDecision(base+path,schema,async(actor,body,_req,res)=>{try{return res.json({success:true,data:await work(actor,body)});}catch(error:any){return res.status(error.statusCode||500).json({success:false,error:error.message,code:error.code,blockedInvoice:error.blockedInvoice});}});
export const groupedBrowserStart=jsonDecision('create-intent',browserSelection.extend({idempotencyKey:z.string().trim().min(8).max(200),restartCheckout:z.boolean().optional(),expectedCustomerId:z.string().uuid(),expectedCurrency:z.string().regex(/^[A-Z]{3}$/),expectedRemainingCents:z.record(z.string(),z.number().int().positive())}),async(a,b)=>{const config=await resolveStripeRuntimeConfig(a.organizationId);if(!config.ok)throw Object.assign(new Error(config.error),{statusCode:409,code:config.code});return initiateFullBalanceStripePayment({organizationId:a.organizationId,actorUserId:a.userId,invoiceIds:b.invoiceIds,expectedCustomerId:b.expectedCustomerId,expectedCurrency:b.expectedCurrency,expectedRemainingCents:b.expectedRemainingCents,requestKey:b.idempotencyKey,restartUnsubmitted:b.restartCheckout,stripeAccountId:config.data.connectedAccountId});});
export const groupedBrowserConfirm=jsonDecision('confirm',browserIntent,(a,b)=>confirmGroupedStripePayment({organizationId:a.organizationId,actorUserId:a.userId,...b}));
export const groupedBrowserStatus=jsonDecision('status',browserIntent,(a,b)=>readGroupedStripePayment({organizationId:a.organizationId,...b}));
// Selection recovery may resume, cancel or settle several claims. It is not releaseGroupedCard.
export async function recoverAttendedSelection(a:StaffOperationActor,raw:unknown){if(!await policy(a))throw new StaffOperationError(403,'Payment grant required.');const {invoiceIds}=browserSelection.parse(raw);const preview=await previewCustomerPayment({organizationId:a.organizationId,invoiceIds,amountCents:1,allocationMode:'oldest_first',staffSelection:true});return recoverStripeInvoiceClaims({organizationId:a.organizationId,invoiceIds,customerId:preview.customerId as string,cancelUnfunded:true});}
const post=(path:string,attended?:ReturnType<typeof attendedPaymentDecision>)=>[{method:'POST' as const,path:base+path},...(attended?[attended]:[])];
const id=z.string().uuid(), amount=z.number().int().positive().max(2147483647);
const selection=z.object({invoiceIds:z.array(id).min(1).max(50)}).strict();
const batch=z.object({paymentBatchId:id}).strict();
const exact=z.object({requestId:id,customerId:id,currency:z.string().regex(/^[A-Z]{3}$/),amountCents:amount,
  allocations:z.array(z.object({invoiceId:id,amountCents:amount}).strict()).min(1).max(50)}).strict();
const policy=async(a:StaffOperationActor,tx?:Parameters<typeof hasCurrentStaffMembership>[1])=>await hasCurrentStaffMembership(a,tx)&&(await invoiceBulkGrantsForActor(a.organizationId,a.userId,a.organizationRole)).payment;
const request={provider:'stripe',model:null,mode:'attended_card',promptVersion:'1',enabled:true};
const requireExact=(input:z.infer<typeof exact>,current:{customerId:string;amountCents:number;currency:string;allocations:{invoiceId:string;amountCents:number}[]})=>{
  if(input.customerId!==current.customerId||input.amountCents!==current.amountCents||input.currency!==current.currency||
    fingerprint(input.allocations)!==fingerprint(current.allocations.map(({invoiceId,amountCents})=>({invoiceId,amountCents}))))
    throw new StaffOperationError(409,'Payer, currency, amount or allocations changed. Review again.');
};
export const prepareGroupedCard=defineStaffRead({id:'payments.prepareGroupedCard',description:'Review the payer, exact full balances, currency and invoice allocations for an attended card checkout. No processor call.',
  transports:post('prepare'),input:selection,available:policy,authorize:()=>{},read:async(a,i)=>{const {invoiceVersions,...details}=await prepareFullBalanceStripePayment(a.organizationId,i.invoiceIds);return details;}});
export const groupedCardStatus=defineStaffRead({id:'payments.groupedCardStatus',description:'Check local settlement and allocations by internal payment batch ID. No processor lookup or checkout renewal.',
  transports:post('batch-status',groupedBrowserStatus),input:batch,available:policy,authorize:()=>{},read:(a,i)=>readGroupedStripePayment({organizationId:a.organizationId,...i})});
export const startGroupedCard='payments.startGroupedCard', reconcileGroupedCard='payments.reconcileGroupedCard';
export const releaseGroupedCard='payments.releaseUnpaidGroupedCard';
export const groupedRequestStatus=defineStaffRead({id:'payments.groupedCardRequestStatus',description:'Inspect your reviewed checkout or reconciliation request without resubmitting it.',
  transports:post('request-status'),input:z.object({requestId:id}).strict(),available:policy,authorize:()=>{},async read(a,i){
    const {rows}=await db.execute(sql`select operation,state,result from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation in (${startGroupedCard},${reconcileGroupedCard},${releaseGroupedCard}) and input->>'requestId'=${i.requestId} order by created_at desc limit 10`);
    return Promise.all(rows.map(async r=>{const paymentBatchId=(r.result as {paymentBatchId?:string}|null)?.paymentBatchId??null;
      const ledger=paymentBatchId?await readGroupedStripePayment({organizationId:a.organizationId,paymentBatchId}):null;
      return {operation:r.operation,state:r.state,submissionState:r.state,paymentBatchId,allocation:ledger?.finalized?'posted':ledger?.reconciliationRequired?'held':ledger?'not_posted':'unknown'};}));
  }});
export function registerGroupedCardOperations(ops:StaffOperationRegistry){
  ops.register(prepareGroupedCard);ops.register(groupedCardStatus);ops.register(groupedRequestStatus);
  const available=policy;
  const authorizeSettled=async(a:StaffOperationActor,i:z.infer<typeof exact>&z.infer<typeof batch>,tx?:Parameters<typeof hasCurrentStaffMembership>[1])=>{const {batch:b,allocations}=await authorizedBatch({organizationId:a.organizationId,paymentBatchId:i.paymentBatchId},tx);requireExact(i,{...b,allocations});};
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,authorizeSettled,id:releaseGroupedCard,input:exact.extend(batch.shape),transports:post('release-reviewed'),available,
    description:'Release a single unpaid grouped checkout, including open hosted sessions on that exact intent. Never settle or create a replacement.',
    effects:['After GO, expire any still-open sessions and cancel only a verified unsubmitted intent. If payment was submitted, inspect its status and review settlement separately.'],
    async prepare(a,i,tx){const {batch:b,allocations,ids}=await authorizedBatch({organizationId:a.organizationId,paymentBatchId:i.paymentBatchId},tx);requireExact(i,{...b,allocations});
      const intentId=b.stripePaymentIntentId,account=b.stripeAccountId;
      if(!intentId||!account||b.status!=='pending')throw new StaffOperationError(409,'A pending batch with a known processor identity is required.');
      return {revision:fingerprint([a.organizationId,a.userId,i,account,intentId,b.status]),request,finish:async()=>{
        let apply:((tx:NonNullable<Parameters<typeof hasCurrentStaffMembership>[1]>)=>Promise<void>)|undefined;
        await recoverStripeInvoiceClaims({organizationId:a.organizationId,customerId:i.customerId,invoiceIds:ids,cancelUnfunded:true,reviewedBatch:{id:b.id,intentId,account,amountCents:i.amountCents,currency:i.currency,defer:fn=>{apply=fn;}}});
        if(!apply)throw new Error('No verified cancellation.');const save=apply;return async tx=>{await save(tx);return {paymentBatchId:b.id};};
      }};
    }});
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,id:startGroupedCard,input:exact,transports:post('start-reviewed',groupedBrowserStart),available,
    description:'Initiate a new attended Stripe checkout for the exact reviewed allocation. This does not submit a card or move money.',
    effects:['After committed GO, reserve these invoices and create one unconfirmed intent. Existing claims block initiation. Inspect payments.groupedCardRequestStatus with requestId; continue card entry in Invoices.'],
    async prepare(a,i,tx){const invoiceIds=i.allocations.map(x=>x.invoiceId), prepared=await prepareFullBalanceStripePayment(a.organizationId,invoiceIds,tx);
      requireExact(i,prepared);
      const [connection]=await(tx??db).select({account:integrationConnections.externalAccountId,mode:integrationConnections.mode}).from(integrationConnections).where(and(eq(integrationConnections.organizationId,a.organizationId),eq(integrationConnections.provider,'stripe'),eq(integrationConnections.status,'connected'))).limit(1);
      if(!connection?.account)throw new StaffOperationError(409,'Stripe is not connected.');
      return {revision:fingerprint([a.organizationId,a.userId,i,prepared,connection]),request,finish:async()=>{
        const runtime=await resolveStripeRuntimeConfig(a.organizationId);
        if(!runtime.ok||runtime.data.connectedAccountId!==connection.account||runtime.data.mode!==connection.mode)throw new Error('Stripe configuration changed.');
        const {paymentBatchId}=await initiateFullBalanceStripePayment({invoiceIds,organizationId:a.organizationId,actorUserId:a.userId,requestKey:i.requestId,stripeAccountId:runtime.data.connectedAccountId,newCheckoutOnly:true,
          expectedCustomerId:i.customerId,expectedCurrency:i.currency,expectedRemainingCents:Object.fromEntries(i.allocations.map(x=>[x.invoiceId,x.amountCents]))});
        return async()=>({paymentBatchId});
      }};
    }});
  registerDurableProviderSubmission(ops,{requireBoundGo:true,settledReceipt:true,authorizeSettled,id:reconcileGroupedCard,input:exact.extend(batch.shape),transports:post('reconcile-reviewed',groupedBrowserConfirm),available,
    description:'Verify a single reviewed grouped Stripe payment and post its successful settlement. Cannot charge, expire or cancel a checkout.',
    effects:['After committed GO retrieve the recorded intent, then allocate only a verified success to the reviewed invoices. Use requestId to read the outcome.'],
    async prepare(a,i,tx){const {batch:b,allocations}=await authorizedBatch({organizationId:a.organizationId,paymentBatchId:i.paymentBatchId},tx);
      requireExact(i,{...b,allocations});if(b.status!=='pending'||!b.stripePaymentIntentId)throw new StaffOperationError(409,'No pending linked intent to reconcile.');
      return {revision:fingerprint([a.organizationId,a.userId,i,b.stripeAccountId,b.stripePaymentIntentId,b.status]),request,finish:async()=>{
        const success=await verifyGroupedStripeSuccess(b);return tx=>applyGroupedStripeSuccess(success,b,a.userId,tx);
      }};
    }});
}
