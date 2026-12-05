import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { customerPaymentBatches, payments, stripePaymentAttempts } from '@shared/schema';
import { db } from '../db';
import { invoiceBulkGrantsForActor } from '../lib/invoiceBulkActionAuthority';
import { authorizedBatch, validateGroupedStripePayment } from '../services/billing/groupedStripePaymentOperations';
import { lockInvoicePaymentContext } from '../services/invoicePaymentSession.service';
import { assertStripeClaimAvailable, lockAndValidateStripeInvoices, touchStripeCheckoutActivity, StripeInvoiceClaimError } from '../services/stripeInvoicePaymentClaims.service';
import { GroupedStripeInitiationError } from '../services/groupedStripePaymentInitiation.service';
import { attendedPaymentDecision, defineStaffProtected, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { fingerprint } from './readEvidence';

const id = z.string().uuid();
const browser = z.object({ paymentIntentId: z.string().trim().min(1) }).strict();
const batch = z.object({ paymentBatchId: id }).strict();
const single = z.object({ invoiceId: id, claimKind: z.enum(['attempt', 'payment']), claimId: id }).strict();
const unavailable = () => new StaffOperationError(409, 'Checkout changed or is no longer active. Review the payment again.');
const summary = 'Validate this checkout and renew its activity. No charge or settlement.';

async function validationTx<T>(tx:StaffOperationTransaction|undefined, work:(tx:StaffOperationTransaction)=>Promise<T>) {
  try { return await (tx ? work(tx) : db.transaction(work)); }
  catch (error) {
    if (error instanceof StripeInvoiceClaimError || error instanceof GroupedStripeInitiationError) throw new StaffOperationError(error.statusCode,error.message);
    throw error;
  }
}

export const groupedBrowserValidate = attendedPaymentDecision('/api/invoices/customer-payment/stripe/validate',browser,async (actor,body,req,res) => {
  const data = await validationTx(undefined,async tx => {
    const { batch: row, ids } = await authorizedBatch({ organizationId:actor.organizationId,...body },tx);
    await lockInvoicePaymentContext(tx,actor.organizationId,ids);
    const [current] = await tx.select().from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId,actor.organizationId),eq(customerPaymentBatches.id,row.id))).for('update');
    if (current?.stripePaymentIntentId !== body.paymentIntentId) throw unavailable();
    return staffOperationsFor(req.app).execute(validateGroupedCard.id,actor,{paymentBatchId:row.id},tx);
  });
  return res.json({success:true,data});
});

async function groupedDecision(actor:StaffOperationActor,input:z.infer<typeof batch>,tx:StaffOperationTransaction,renew:boolean) {
  const lookup = { organizationId:actor.organizationId,...input };
  const initial = await authorizedBatch(lookup,tx);
  await lockInvoicePaymentContext(tx,actor.organizationId,initial.ids);
  await tx.select({id:customerPaymentBatches.id}).from(customerPaymentBatches).where(and(eq(customerPaymentBatches.organizationId,actor.organizationId),eq(customerPaymentBatches.id,input.paymentBatchId))).for('update');
  const {batch:row,allocations,ids} = await authorizedBatch(lookup,tx);
  const evidence = row.providerEvidence;
  if (row.status !== 'pending' || evidence.source !== 'staff' || evidence.initiatedByCustomerId !== row.customerId || !row.stripePaymentIntentId || !row.stripeAccountId || fingerprint(initial.ids)!==fingerprint(ids)) throw unavailable();
  const snapshots = allocations.map(({invoiceId,amountCents}) => {
    const version = (evidence.invoiceVersions as Record<string,number>|undefined)?.[invoiceId];
    const balance = (evidence.expectedRemainingCents as Record<string,number>|undefined)?.[invoiceId];
    if (!Number.isSafeInteger(version) || balance !== amountCents) throw unavailable();
    return {invoiceId,remainingCents:amountCents,currency:row.currency,customerId:row.customerId,invoiceVersion:version};
  });
  await lockAndValidateStripeInvoices(tx,actor.organizationId,snapshots);
  await assertStripeClaimAvailable(tx,actor.organizationId,ids,{batchId:row.id,intentId:row.stripePaymentIntentId});
  if (renew) await validateGroupedStripePayment({organizationId:actor.organizationId,paymentIntentId:row.stripePaymentIntentId},tx);
  const details = {...input,customerId:row.customerId,currency:row.currency,amountCents:row.amountCents,allocations:snapshots,status:row.status,
    claimBinding:fingerprint([row.id,row.stripeAccountId,row.stripePaymentIntentId])};
  return {summary,details,revision:fingerprint(details)};
}

export const invoiceBrowserValidate = attendedPaymentDecision('/api/invoices/:id/payments/stripe/validate',browser,async (actor,body,req,res) => {
  const invoiceId = req.params.id;
  const data = await validationTx(undefined,async tx => {
    await lockInvoicePaymentContext(tx,actor.organizationId,[invoiceId]);
    const match = (t:typeof payments|typeof stripePaymentAttempts) => and(eq(t.organizationId,actor.organizationId),eq(t.invoiceId,invoiceId),eq(t.stripePaymentIntentId,body.paymentIntentId));
    const [attempt] = await tx.select({id:stripePaymentAttempts.id}).from(stripePaymentAttempts).where(match(stripePaymentAttempts)).for('update');
    const [legacy] = attempt ? [] : await tx.select({id:payments.id}).from(payments).where(and(match(payments),eq(payments.provider,'stripe'))).for('update');
    if (!attempt && !legacy) throw unavailable();
    return staffOperationsFor(req.app).execute(validateInvoiceCard.id,actor,{invoiceId,claimKind:attempt?'attempt':'payment',claimId:(attempt??legacy).id},tx);
  });
  return res.json({success:true,data});
});

async function singleDecision(actor:StaffOperationActor,input:z.infer<typeof single>,tx:StaffOperationTransaction,renew:boolean) {
  const {organizationId} = actor, {invoiceId,claimId,claimKind} = input;
  await lockInvoicePaymentContext(tx,organizationId,[invoiceId]);
  const match = (t:typeof payments|typeof stripePaymentAttempts) => and(eq(t.organizationId,organizationId),eq(t.invoiceId,invoiceId),eq(t.id,claimId));
  const [row] = claimKind==='attempt' ? await tx.select().from(stripePaymentAttempts).where(and(match(stripePaymentAttempts),eq(stripePaymentAttempts.channel,'staff'))).for('update') : await tx.select().from(payments).where(and(match(payments),eq(payments.provider,'stripe'))).for('update');
  const customerId = row?.metadata?.customerId, invoiceVersion = row?.metadata?.invoiceVersion;
  const account = row && ('stripeAccountId' in row ? row.stripeAccountId : row.metadata?.stripeAccountId);
  if (!row?.stripePaymentIntentId || !account || typeof customerId!=='string' || !customerId || !Number.isSafeInteger(invoiceVersion) || !['pending','failed'].includes(row.status)) throw unavailable();
  await lockAndValidateStripeInvoices(tx,organizationId,[{invoiceId,remainingCents:row.amountCents,customerId,currency:row.currency,invoiceVersion,allowApprovedImportedQuickBooks:true}]);
  await assertStripeClaimAvailable(tx,organizationId,[invoiceId],{attemptId:claimKind==='attempt'?claimId:undefined,intentId:row.stripePaymentIntentId});
  if (renew) await touchStripeCheckoutActivity(organizationId,invoiceId,row.stripePaymentIntentId,tx);
  const details = {...input,customerId,currency:row.currency,amountCents:row.amountCents,invoiceVersion,status:row.status,
    claimBinding:fingerprint([row.id,account,row.stripePaymentIntentId])};
  return {summary,details,revision:fingerprint(details)};
}

const common = {description:summary,version:'1',effects:['Updates only checkout activity after checking the recorded payer, invoice balances and versions.'],authorize:()=>{}};
export const validateGroupedCard = defineStaffProtected({...common,id:'payments.validateGroupedCard',input:batch,transports:[groupedBrowserValidate],
  available:async(a,tx)=>await hasCurrentStaffMembership(a,tx)&&(await invoiceBulkGrantsForActor(a.organizationId,a.userId,a.organizationRole)).payment,
  preview:(a,i,tx)=>validationTx(tx,t=>groupedDecision(a,i,t,false)),
  authorizeReceipt:async(a,i,tx,details)=>{const current=await validationTx(tx,t=>groupedDecision(a,i,t,false));if(fingerprint(details)!==fingerprint(current.details))throw unavailable();},
  execute:async(a,i,tx)=>{await validationTx(tx,t=>groupedDecision(a,i,t,true));return {eligible:true};}});
export const validateInvoiceCard = defineStaffProtected({...common,id:'payments.validateInvoiceCard',input:single,transports:[invoiceBrowserValidate],
  available:async(a,tx)=>['owner','admin'].includes(a.organizationRole??'')&&await hasCurrentStaffMembership(a,tx),
  preview:(a,i,tx)=>validationTx(tx,t=>singleDecision(a,i,t,false)),
  authorizeReceipt:async(a,i,tx,details)=>{const current=await validationTx(tx,t=>singleDecision(a,i,t,false));if(fingerprint(details)!==fingerprint(current.details))throw unavailable();},
  execute:async(a,i,tx)=>{await validationTx(tx,t=>singleDecision(a,i,t,true));return {eligible:true};}});
