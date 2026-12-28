import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { invoices,customerAccountCreditApplicationBatches,customerPaymentBatches } from '@shared/schema';
import { customerPaymentAllocationModes } from '@shared/customerPaymentAllocation';
import { manualPaymentMethodSchema } from '@shared/schema';
import { db } from '../db';
import { invoiceBulkGrantsForActor } from '../lib/invoiceBulkActionAuthority';
import { CustomerPaymentOperationError, previewCustomerPayment,recordCustomerPayment } from '../services/billing/customerPaymentOperations';
import { previewCustomerCreditApplication,applyCustomerCredit } from '../services/billing/customerAccountCreditOperations';
import { defineStaffProtected,defineStaffRead,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const id=z.string().trim().min(1).max(128);
const manualMethod=manualPaymentMethodSchema.exclude(['credit_card']);
const amount=z.number().int().nonnegative().max(2147483647);
const allocation=z.object({invoiceId:id,amountCents:amount}).strict();
const selection=z.object({invoiceIds:z.array(id).min(1).max(100),amountCents:amount.positive(),allocationMode:z.enum(customerPaymentAllocationModes),customAllocations:z.array(allocation).max(100).optional()}).strict();
const credit=selection.extend({customerId:id}),payment=selection.extend({expectedCustomerId:id.optional()});
const posting={requestKey:z.string().trim().min(1).max(200),appliedAt:z.string().datetime({offset:true}).optional(),expectedBalances:z.array(z.object({invoiceId:id,remainingCents:amount}).strict()).max(100).optional()};
const balances=(i:{expectedBalances?:{invoiceId:string;remainingCents:number}[]})=>i.expectedBalances?Object.fromEntries(i.expectedBalances.map(r=>[r.invoiceId,r.remainingCents])):undefined;
async function scopedInvoiceIds(a: StaffOperationActor, invoiceIds: string[], tx?: StaffOperationTransaction) {
  const rows = await (tx ?? db).select({ id: invoices.id }).from(invoices)
    .where(and(eq(invoices.organizationId, a.organizationId), inArray(invoices.id, invoiceIds)));
  return new Set(rows.map(row => row.id));
}
async function authorize(a: StaffOperationActor, i: { invoiceIds: string[] }, tx?: StaffOperationTransaction) {
  if ((await scopedInvoiceIds(a, i.invoiceIds, tx)).size !== i.invoiceIds.length) throw new StaffOperationError(404, 'A selected invoice is unavailable.');
}
const paymentPolicy = {
  available: async (a: StaffOperationActor) => (await invoiceBulkGrantsForActor(a.organizationId, a.userId, a.organizationRole)).payment,
  async authorize(a: StaffOperationActor, i: { invoiceIds: string[] }, tx?: StaffOperationTransaction) {
    const scoped = await scopedInvoiceIds(a, i.invoiceIds, tx);
    const missing = i.invoiceIds.find(id => !scoped.has(id));
    if (missing) throw new CustomerPaymentOperationError('INVOICE_NOT_FOUND', 'A selected invoice is unavailable in this organization.', 404, { invoiceId: missing, invoiceNumber: null });
  },
};
const creditPolicy={authorize,available:()=>true};
const post=(path:string)=>[{method:'POST' as const,path:'/api/invoices/'+path}];
export const previewInvoicePayment=defineStaffRead({...paymentPolicy,id:'invoices.previewCustomerPayment',description:'Preview allocation of money received against selected invoices.',transports:post('customer-payment/preview'),input:payment,read:(a,i)=>previewCustomerPayment({...i,organizationId:a.organizationId,staffSelection:true})});
export const previewInvoiceCredit=defineStaffRead({...creditPolicy,id:'invoices.previewAccountCredit',description:'Preview applying existing customer credit lots to selected invoice balances.',transports:post('customer-account-credit/preview'),input:credit,read:(a,i)=>previewCustomerCreditApplication({...i,organizationId:a.organizationId})});
export const applyInvoiceCredit=defineStaffProtected({...creditPolicy,id:'invoices.applyAccountCredit',version:'1',description:'Apply existing credit. Does not record new money received.',transports:post('customer-account-credit'),input:credit.extend({...posting,expectedAvailableCents:amount.optional()}),effects:['Consume existing credit lots, create internal credit allocations and update invoice balances; no processor charge or accounting sync.'],
  async preview(a,i,tx){const used=await(tx??db).select({id:customerAccountCreditApplicationBatches.id}).from(customerAccountCreditApplicationBatches).where(and(eq(customerAccountCreditApplicationBatches.organizationId,a.organizationId),eq(customerAccountCreditApplicationBatches.idempotencyKey,`ui:${i.requestKey}`)));if(used.length)throw new StaffOperationError(409,'Credit application key already used.');const details=await previewCustomerCreditApplication({...i,organizationId:a.organizationId},tx);return {summary:'Apply existing customer credit',details,revision:fingerprint(details)};},
  execute:(a,i,tx)=>applyCustomerCredit({...i,expectedRemainingCents:balances(i),organizationId:a.organizationId,actorUserId:a.userId,idempotencyKey:`ui:${i.requestKey}`,appliedAt:i.appliedAt?new Date(i.appliedAt):new Date()},tx),
});
export const postInvoicePayment=defineStaffProtected({...paymentPolicy,id:'invoices.recordCustomerPayment',version:'1',description:'Allocate a manual payment already received; never transfer funds.',transports:post('customer-payment'),input:payment.extend({...posting,method:manualMethod,notes:z.string().max(5000).optional(),reference:z.string().max(255).optional(),expectedAllocations:z.array(allocation).max(100).optional(),requireExactSelection:z.boolean().optional(),expectedCurrency:z.string().max(8).optional()}),effects:['Record a manual customer payment batch, allocations, invoice balances and audit. Reconcile paid orders after commit. No external payment or accounting sync.'],
  async preview(a,i,tx){const used=await(tx??db).select({id:customerPaymentBatches.id}).from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId,a.organizationId),eq(customerPaymentBatches.idempotencyKey,`ui:${i.requestKey}`)));if(used.length)throw new StaffOperationError(409,'Payment request key already used.');const details=await previewCustomerPayment({...i,organizationId:a.organizationId,staffSelection:true},tx);if(!details.allocations.length)throw new StaffOperationError(409,'No selected invoice has a payable balance.');return {summary:'Record and allocate money received',details,revision:fingerprint(details)};},
  execute:(a,i,tx)=>recordCustomerPayment({...i,expectedRemainingCents:balances(i),organizationId:a.organizationId,actorUserId:a.userId,staffSelection:true,idempotencyKey:`ui:${i.requestKey}`,appliedAt:i.appliedAt?new Date(i.appliedAt):new Date()},tx),
});
