import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { invoices, paymentWebhookEvents, stripeRefundRequests } from '@shared/schema';
import { db } from '../db';
import { resolveOrderPayment } from '../services/payments/paymentOrchestrator.service';
import { retryByEvent } from '../services/stripePaymentReconciliationService';
import { inspectStripeRefundRecovery, applyVerifiedStripeRefund } from '../services/stripeRefundRecovery.service';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const id = z.string().trim().min(1).max(255);
export const stripeAdmin = (a: StaffOperationActor) => ['owner','admin'].includes(a.organizationRole ?? '');
const invoice = z.object({invoiceId:id}).strict();
const recovery = invoice.extend({paymentId:id,refundRequestId:id});
const transport = (method:'GET'|'POST',path:string) => [{method,path}];

export const orderPaymentResolution = defineStaffRead({id:'orders.paymentResolution', mcpRead: true,description:'Inspect payable invoices and the next native staff action. Card collection and confirmation require attended checkout.',
  transports:transport('GET','/api/orders/:orderId/payment-resolution'),input:z.object({orderId:id}).strict(),available:()=>true,authorize:()=>{},
  async read(a,i){const result=await resolveOrderPayment({organizationId:a.organizationId,...i});if(!result)throw new StaffOperationError(404,'Order not found');return result;},
  projectForDispatch(_a,data){const r=data as NonNullable<Awaited<ReturnType<typeof resolveOrderPayment>>>;return {orderId:r.orderId,resolutionStatus:r.resolutionStatus,payable:r.payable,blockedReason:r.blockedReason,amountDueCents:r.amountDueCents,selectedInvoiceId:r.selectedInvoice?.id??null,invoiceCandidates:r.invoiceCandidates.map(({id,displayNumber,status,remainingBalanceCents,payable,blockedReason})=>({id,displayNumber,status,remainingBalanceCents,payable,blockedReason})),availablePaymentMethods:r.availablePaymentMethods,recommendedAction:r.recommendedAction};},
});

export const listRefundRequests = defineStaffRead({id:'invoices.stripeRefundRequests', mcpRead: true,description:'List durable Stripe refund requests, amounts and reconciliation status on one invoice.',
  transports:transport('GET','/api/invoices/:invoiceId/stripe/refund-requests'),input:invoice,available:stripeAdmin,
  async authorize(a,i){const [row]=await db.select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.id,i.invoiceId))).limit(1);if(!row)throw new StaffOperationError(404,'Invoice not found');},
  read:(a,i)=>db.select({id:stripeRefundRequests.id,paymentId:stripeRefundRequests.paymentId,status:stripeRefundRequests.status,amountCents:stripeRefundRequests.amountCents,createdAt:stripeRefundRequests.createdAt,updatedAt:stripeRefundRequests.updatedAt}).from(stripeRefundRequests).where(and(eq(stripeRefundRequests.organizationId,a.organizationId),eq(stripeRefundRequests.invoiceId,i.invoiceId))).orderBy(desc(stripeRefundRequests.createdAt)),
});

async function captured(a:StaffOperationActor,eventId:string,tx?:StaffOperationTransaction){
  if(tx)await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe-webhook:${eventId}`}))`);
  const q=(tx??db).select().from(paymentWebhookEvents).where(and(eq(paymentWebhookEvents.provider,'stripe'),eq(paymentWebhookEvents.organizationId,a.organizationId),eq(paymentWebhookEvents.eventId,eventId))).limit(1);
  const [row]=await(tx?q.for('update'):q), p=row?.payload as Record<string,unknown>|undefined;
  if(!row||p?.organizationId!==a.organizationId||p.eventId!==eventId||p.type!==row.type)throw new StaffOperationError(404,'Stripe reconciliation event not found');
  return {details:{eventId,type:row.type,status:row.status,invoiceId:p.invoiceId??null,amountCents:p.refundAmountCents??p.amountCents??null,currency:p.currency??null,refundStatus:p.refundStatus??null},revision:fingerprint([row.status,row.processedAt,p])};
}
export const reconcileEvent = defineStaffProtected({id:'payments.reconcileStripeEvent',version:'1',description:'Apply a previously captured Stripe observation to the local ledger; cannot charge or refund funds.',
  transports:transport('POST','/api/payments/stripe/events/:eventId/reconcile'),input:z.object({eventId:id}).strict(),available:stripeAdmin,authorize:async(a,i,tx)=>{await captured(a,i.eventId,tx);},effects:['Reapply this exact stored observation to local accounting only. Duplicate observations do not create another payment.'],
  preview:async(a,i,tx)=>({summary:'Reconcile captured Stripe event',...await captured(a,i.eventId,tx)}),execute:(_a,i,tx)=>retryByEvent(i.eventId,tx),
});

const verified = new WeakMap<object,{key:string;state:Awaited<ReturnType<typeof inspectStripeRefundRecovery>>}>();
export const reconcileRefund = defineStaffProtected({id:'invoices.reconcileStripeRefund',version:'1',description:'Verify an existing refund by its durable request and reconcile the terminal result locally. Never initiates a refund.',
  transports:transport('POST','/api/invoices/:invoiceId/payments/:paymentId/stripe/refunds/:refundRequestId/reconcile'),input:recovery,available:stripeAdmin,
  async authorize(a,i,tx){const q=(tx??db).select({id:stripeRefundRequests.id}).from(stripeRefundRequests).where(and(eq(stripeRefundRequests.organizationId,a.organizationId),eq(stripeRefundRequests.invoiceId,i.invoiceId),eq(stripeRefundRequests.paymentId,i.paymentId),eq(stripeRefundRequests.id,i.refundRequestId))).limit(1);if(!(await q).length)throw new StaffOperationError(404,'Refund request not found');},
  effects:['Verify the provider record for this existing refund and apply its terminal result to local accounting. No money moves at the provider.'],
  async preview(a,i,tx){const state=await inspectStripeRefundRecovery({organizationId:a.organizationId,...i},tx);if(tx)verified.set(tx,{key:fingerprint([a.organizationId,a.userId,i]),state});return {summary:'Reconcile verified Stripe refund',revision:fingerprint(state),details:{...state.result,amountCents:state.amountCents,currency:state.currency}};},
  async execute(a,i,tx){const v=verified.get(tx);verified.delete(tx);return applyVerifiedStripeRefund(v?.key===fingerprint([a.organizationId,a.userId,i])?v.state:await inspectStripeRefundRecovery({organizationId:a.organizationId,...i},tx),tx);},
});
