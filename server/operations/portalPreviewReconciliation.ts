import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { customerPaymentBatches, payments, stripePaymentAttempts } from '@shared/schema';
import { db } from '../db';
import { confirmPortalStripePayment, getPortalStripeDiagnosticScope, preparePortalPreviewBatchRelease,preparePortalStripeValidation,validatePortalGroupedStripePayment } from '../services/portal.service';
import { canExecuteStaffPortalPreviewPayment } from '../services/staffPortalPreviewService';
import { applyGroupedStripeSuccess, authorizedBatch, GroupedStripeNotSettled, verifyGroupedStripeSuccess } from '../services/billing/groupedStripePaymentOperations';
import { registerDurableProviderSubmission } from '../services/productPlanningProviderSubmissions';
import { StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from './index';
import { fingerprint } from './readEvidence';

const id = z.string().uuid();
const allocation = z.object({invoiceId:id,amountCents:z.number().int().positive().max(2147483647)}).strict();
const selection = z.object({requestId:id,recordId:id,customerId:id,currency:z.string().regex(/^[A-Z]{3}$/),allocations:z.array(allocation).min(1).max(50)}).strict();
const unavailable = () => new StaffOperationError(404,'Reviewed portal payment unavailable.');

async function paymentRequest(actor:StaffOperationActor) {
  if (!actor.previewReads?.available(actor)) throw unavailable();
  const req = await actor.previewReads.resolve(actor);
  if (!req.staffPortalPreview || !await canExecuteStaffPortalPreviewPayment(req)) throw unavailable();
  return req;
}

export function registerPortalPreviewReconciliation(ops:StaffOperationRegistry) {
  for (const mode of ['single','grouped','release','single_validate','grouped_validate'] as const) {
    const grouped = mode==='grouped'||mode==='grouped_validate'||mode==='release', release = mode === 'release';
    const validate=mode==='single_validate'||mode==='grouped_validate';
    const operation = validate ? grouped?'portal.preview.grouped_validate':'portal.preview.payment_validate' : release ? 'portal.preview.grouped_recover' : grouped ? 'portal.preview.grouped_confirm' : 'portal.preview.payment_confirm';
    registerDurableProviderSubmission(ops,{
      id:operation, requireBoundGo:true, input:selection,
      transports:[{method:'POST',path:validate ? grouped?'/api/portal/payments/stripe/validate':'/api/portal/invoices/:id/payments/stripe/validate' :release ? '/api/portal/payments/stripe/recover' : grouped ? '/api/portal/payments/stripe/confirm' : '/api/portal/invoices/:id/payments/stripe/confirm'}],
      description:validate ? 'Validate the existing reviewed portal checkout and renew its activity timestamp.' :release ? 'Release one recorded unpaid portal batch by its internal ID. This is cancellation, not settlement.' : `Reconcile an existing ${grouped ? 'portal payment batch' : 'portal payment attempt'} by internal record ID, only after Stripe verifies success.`,
      effects:[validate ? 'GO checks the selected invoice balances and updates checkout activity. Does not initiate, settle or release payment.' :release ? 'GO may expire hosted checkout sessions and cancel the exact unsubmitted intent. Release locally only after verified cancellation. Submitted, processing and funded payments require separate review.' : 'GO submits a provider check and records only an exact verified settlement. It cannot initiate, authenticate, charge, cancel or retry checkout. If customer authentication is pending, complete it in checkout before requesting a fresh review with a new requestId.'],
      available:async actor => { try { await paymentRequest(actor); return true; } catch { return false; } },
      async prepare(actor,input,tx) {
        const req = await paymentRequest(actor);
        if (input.customerId !== req.portalCustomerId || (!grouped && input.allocations.length !== 1)) throw unavailable();
        for (const {invoiceId} of input.allocations) if (!await getPortalStripeDiagnosticScope(req,invoiceId)) throw unavailable();
        const store = tx ?? db;
         const [selected] = grouped ? await store.select().from(customerPaymentBatches).where(and(
          eq(customerPaymentBatches.id,input.recordId),eq(customerPaymentBatches.organizationId,actor.organizationId),
          eq(customerPaymentBatches.customerId,input.customerId),eq(customerPaymentBatches.provider,'stripe'))).limit(1) :
          await store.select().from(stripePaymentAttempts).where(and(eq(stripePaymentAttempts.id,input.recordId),
            eq(stripePaymentAttempts.organizationId,actor.organizationId),eq(stripePaymentAttempts.channel,'portal'),
             eq(stripePaymentAttempts.invoiceId,input.allocations[0].invoiceId))).limit(1);
         // Older portal checkouts were stored as pending Stripe payments, not attempt rows.
         // Never promote a legacy record into a settlement or an authority source.
         const [legacy]=!selected && mode==='single_validate' ? await store.select().from(payments).where(and(eq(payments.id,input.recordId),eq(payments.organizationId,actor.organizationId),eq(payments.invoiceId,input.allocations[0].invoiceId),eq(payments.provider,'stripe'))).limit(1) : [];
         const row=selected??(legacy?{...legacy,metadata:legacy.metadata??{},stripeAccountId:legacy.metadata?.stripeAccountId}:null);
        if (!row || !row.stripePaymentIntentId || !row.stripeAccountId || row.currency.toUpperCase() !== input.currency ||
            input.allocations.reduce((total,a)=>total+a.amountCents,0) !== row.amountCents) throw unavailable();
        const intentId = row.stripePaymentIntentId;
        if ('providerEvidence' in row) {
          if (row.providerEvidence.portal !== true || fingerprint(row.providerEvidence.allocations) !== fingerprint(input.allocations)) throw unavailable();
          await authorizedBatch({organizationId:actor.organizationId,customerId:input.customerId,paymentIntentId:intentId},tx);
        } else if (row.metadata.customerId !== input.customerId) throw unavailable();
        const revision = fingerprint([operation,actor.previewReads!.reviewBinding(),input,row.stripeAccountId,intentId]);
         return {revision,request:{provider:'stripe',model:null,mode:validate?'validate_activity':release?'release_unpaid_batch':'verify_settlement',promptVersion:'1',enabled:true},finish:async () => {
           const fresh = await paymentRequest(actor);
           if(validate){
             fresh.body={paymentIntentId:intentId};
             if('providerEvidence' in row)return async saveTx=>validatePortalGroupedStripePayment(fresh,saveTx);
              return preparePortalStripeValidation(fresh,row.invoiceId,row.id);
           }
          if ('providerEvidence' in row) {
            if (release) {
              const save=await preparePortalPreviewBatchRelease(fresh,row,input.allocations.map(a=>a.invoiceId));
              return async saveTx=>{await save(saveTx);return {recordId:row.id,status:'canceled'};};
            }
            let success:Awaited<ReturnType<typeof verifyGroupedStripeSuccess>>;
            try {success=await verifyGroupedStripeSuccess(row);} catch(error){
              if (!(error instanceof GroupedStripeNotSettled)) throw error;
              return async()=>({recordId:row.id,allocation:'not_posted',paymentStatus:error.paymentStatus});
            }
            // The submission driver repeats the complete review in the save transaction.
            return async saveTx => {
              const result=await applyGroupedStripeSuccess(success,row,actor.userId,saveTx);
              return {recordId:row.id,allocation:result.reconciliationRequired?'held':'posted'};
            };
          }
          fresh.body = {paymentIntentId:intentId};
          const outcome = await confirmPortalStripePayment(fresh,row.invoiceId,{attemptId:row.id,amountCents:row.amountCents,currency:input.currency});
          if (!outcome) throw unavailable();
          return async () => ({recordId:row.id,allocation:outcome.allocation,paymentStatus:outcome.paymentStatus});
        }};
      },
    });
  }
}
