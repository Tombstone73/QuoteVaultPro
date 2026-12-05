import { validateInvoiceCard } from './stripeCheckoutValidation';
import {attendedPaymentDecision} from './index';
import {ne} from 'drizzle-orm';import {auditLogs} from '@shared/schema';
import {getInvoiceWithRelations} from '../invoicesService';import {recoverStripeInvoiceClaims,touchStripeCheckoutActivity} from '../services/stripeInvoicePaymentClaims.service';import {recordStripePaymentAttemptIntent,retireCanceledStripeAttempt} from '../services/stripePaymentAttempt.service';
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
export const invoiceBrowserStart=attendedPaymentDecision('/api/invoices/:id/payments/stripe/create-intent',z.object({review:z.object({customerId:z.string(),currency:z.string(),amountCents:z.number().int()}),checkoutKey:z.string().optional(),restartCheckout:z.boolean().optional()}),async(actor,body,req:any,res)=>{
    const paymentOrganizationId = actor.organizationId;
    if (!paymentOrganizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

    try {
      const organizationId = actor.organizationId;
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      // Defense in depth: this repeats the preflight used by the browser, so a
      // direct request cannot create an intent without valid platform browser
      // configuration or with a stale tenant account context.
      const runtimeConfig = await resolveStripeRuntimeConfig(organizationId);
      if (!runtimeConfig.ok) {
        return res.status(409).json({ success: false, error: runtimeConfig.error, code: runtimeConfig.code });
      }
      const stripeAccountId = runtimeConfig.data.connectedAccountId;

      const userId = actor.userId;
      const userName = `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email;
      if (!userId) return res.status(401).json({ success: false, error: "Missing user" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });

      const reviewed=await invoiceCardSource({organizationId},inv.id);
      if(!reviewed.eligible||body.review.customerId!==reviewed.details.customerId||body.review.currency!==reviewed.details.currency||body.review.amountCents!==reviewed.details.amountCents)return res.status(409).json({success:false,error:'Review the current payer, amount and currency before opening checkout.'});
      await recoverStripeInvoiceClaims({ organizationId, invoiceIds: [inv.id],customerId:reviewed.details.customerId, retireInactive: true,
         restartUnsubmitted: body.restartCheckout === true, requestKey: body.checkoutKey?.slice(0,200) });

      const paymentRows = await db
        .select()
        .from(payments)
        .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, organizationId)))
        .orderBy(desc(payments.createdAt));

      const importedPaymentBlockReason = reviewed.importedBlocked ? "Imported invoice requires accounting review." : null;
      if (importedPaymentBlockReason) {
        return res.status(409).json({
          success: false,
          error: importedPaymentBlockReason,
          code: 'IMPORTED_QB_PAYMENT_RECONCILIATION_REQUIRED',
        });
      }

      const amountDueCents=reviewed.details.amountCents;
      const paymentEligibility = getInvoiceFinancialPaymentEligibility({ invoiceStatus: inv.status, remainingCents: amountDueCents });
      if (!paymentEligibility.payable) {
        return res.status(400).json({ success: false, error: paymentEligibility.blockedReason || "Invoice cannot accept payment" });
      }

      const currency = String(inv.currency || 'USD');

      // A changed invoice balance does not make an earlier PaymentIntent safe
      // to ignore. Verify its Stripe state before offering a second amount.
      const [differentAmountPending] = await db
        .select({ id: payments.id, stripePaymentIntentId: payments.stripePaymentIntentId, metadata: payments.metadata })
        .from(payments)
        .where(and(
          eq(payments.organizationId, organizationId),
          eq(payments.invoiceId, inv.id),
          eq(payments.provider, 'stripe'),
          eq(payments.status, 'pending'),
          ne(payments.amountCents, amountDueCents),
        ))
        .orderBy(desc(payments.createdAt))
        .limit(1);
      if (differentAmountPending && (!differentAmountPending.stripePaymentIntentId || (differentAmountPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { return res.status(409).json({ success: false, error: 'Previous Stripe payment requires account/identity review' }); }
      if (differentAmountPending?.stripePaymentIntentId) {
        try {
          const stripe = getStripeClient();
          const pi = await stripe.paymentIntents.retrieve(String(differentAmountPending.stripePaymentIntentId), { stripeAccount: stripeAccountId } as any);
          const piStatus = String((pi as any).status || '').toLowerCase();
          if (piStatus === 'succeeded') {
            const receipt=await invoiceReceiptObservation(organizationId,inv.id,pi.id,stripeAccountId);const saved=await receipt.save();
            if(saved?.reconciliationRequired)return res.status(409).json({success:false,code:'PAYMENT_RECEIVED_NOT_ALLOCATED',error:'Funds received and held for reconciliation. Do not collect again.'});
            return res.status(409).json({ success: false, error: 'Invoice is already paid' });
          }
          if (piStatus !== 'canceled' && piStatus !== 'failed') {
            return res.status(409).json({ success: false, code: 'STRIPE_PENDING_AMOUNT_MISMATCH', error: 'A previous Stripe payment is still awaiting completion.' });
          }
          const receipt=await invoiceReceiptObservation(organizationId,inv.id,pi.id,stripeAccountId);const saved=await receipt.save();if(!saved||!['failed','canceled'].includes(saved.effect))return res.status(409).json({success:false,error:'Previous payment needs reconciliation.'});
        } catch (error: any) {
          console.error('[StripeCreateIntent] failed to verify different-amount pending intent', { organizationId, invoiceId: inv.id, message: String(error?.message || error) });
          return res.status(502).json({ success: false, error: 'Unable to verify the previous Stripe payment attempt; it was left unchanged.' });
        }
      }

      // Idempotency: reuse existing pending Stripe payment for the same invoice + amountDue.
      const [existingPending] = await db
        .select()
        .from(payments)
        .where(
          and(
            eq(payments.organizationId, organizationId),
            eq(payments.invoiceId, inv.id),
            eq(payments.provider, 'stripe'),
            eq(payments.status, 'pending'),
            eq(payments.amountCents, amountDueCents)
          )
        )
        .orderBy(desc(payments.createdAt))
        .limit(1);

      if (existingPending && (!existingPending.stripePaymentIntentId || (existingPending.metadata as any)?.stripeAccountId !== stripeAccountId)) { return res.status(409).json({ success: false, error: 'Previous Stripe payment requires account/identity review' }); }
      if (existingPending) {
        if(existingPending.metadata?.customerId!==reviewed.details.customerId||existingPending.currency!==reviewed.details.currency)return res.status(409).json({success:false,error:'Legacy checkout needs a payer-bound receipt review.'});
        const existingIntentId = (existingPending as any).stripePaymentIntentId ? String((existingPending as any).stripePaymentIntentId) : '';
        if (existingIntentId) {
          try {
            const stripe = getStripeClient();
            const pi = await stripe.paymentIntents.retrieve(existingIntentId, { stripeAccount: stripeAccountId } as any);
            const piStatus = String((pi as any).status || '').toLowerCase();

            // If Stripe already succeeded, reconcile to avoid any double-charge path.
            if (piStatus === 'succeeded') {
              const receipt=await invoiceReceiptObservation(organizationId,inv.id,pi.id,stripeAccountId);const saved=await receipt.save();
              if(saved?.reconciliationRequired)return res.status(409).json({success:false,code:'PAYMENT_RECEIVED_NOT_ALLOCATED',error:'Funds received and held for reconciliation. Do not collect again.'});
              return res.status(400).json({ success: false, error: 'Invoice is already paid' });
            }

            if (['processing', 'requires_capture'].includes(piStatus)) return res.status(409).json({ success: false, error: 'Payment was submitted and is awaiting reconciliation. Check payment status before paying again.' });
            if (piStatus !== 'canceled' && (pi as any).client_secret) {
              await touchStripeCheckoutActivity(organizationId, inv.id, pi.id);

              return res.json({
                success: true,
                data: {
                  clientSecret: String((pi as any).client_secret),
                  paymentId: (existingPending as any).id,
                  stripeAccountId,
                },
              });
            }

            if (piStatus !== 'canceled') return res.status(409).json({ success: false, error: 'Existing Stripe attempt requires review' });
            // Not usable: transition existing row out of pending, then continue to create a new PI.
            const receipt=await invoiceReceiptObservation(organizationId,inv.id,pi.id,stripeAccountId);if((await receipt.save())?.effect!=='canceled')return res.status(409).json({success:false,error:'Previous payment needs reconciliation.'});
          } catch (err: any) {
            console.error('[StripeCreateIntent] failed to retrieve existing intent', {
              organizationId,
              invoiceId: inv.id,
              paymentId: (existingPending as any).id,
              stripePaymentIntentId: existingIntentId,
              message: String(err?.message || err),
            });
            return res.status(502).json({ success: false, error: "Unable to verify the existing Stripe payment attempt; it was left unchanged." });
          }
        } else {
          return res.status(409).json({ success: false, error: 'Previous payment requires processor review' });
        }
      }

      // Reserve a durable collection attempt before contacting Stripe. Its
      // identity survives a network retry, but a Stripe-confirmed success is
      // terminal, so a later refund can reserve a distinct re-payment attempt.
      const {attempt,pi}=await startStaffInvoiceAttempt(reviewed,userId,stripeAccountId,body.checkoutKey?.slice(0,200),false);
      if (Number(attempt.amountCents) !== amountDueCents || String(attempt.stripeAccountId) !== stripeAccountId) {
        return res.status(409).json({ success: false, code: 'STRIPE_PENDING_AMOUNT_MISMATCH', error: 'A previous Stripe payment is still awaiting completion.' });
      }

      assertStripeAttemptIntent(attempt, pi);
      if (pi.status === 'canceled') {
        await retireCanceledStripeAttempt(organizationId, attempt.id);
        return res.status(409).json({ success: false, error: 'Previous payment was canceled. Reopen checkout.' });
      }
      if (['processing', 'requires_capture'].includes(pi.status)) {
        return res.status(409).json({ success: false, error: 'Existing payment is still processing or awaiting capture.' });
      }
      if (!pi.client_secret) throw new Error('Stripe did not return client_secret');

      const paymentIntentId = pi.id;
      const clientSecret = pi.client_secret;

      await recordStripePaymentAttemptIntent({
        organizationId,
        attemptId: attempt.id,
        stripePaymentIntentId: paymentIntentId,
      });

      if (String((pi as any).status || '').toLowerCase() === 'succeeded') {
        await captureAndApply({
          eventId: `stripe-browser-create:${paymentIntentId}:payment_intent.succeeded`,
          type: 'payment_intent.succeeded', organizationId, invoiceId: inv.id,
          paymentIntentId, paymentAttemptId: attempt.id, stripeAccountId,
          amountCents: Math.max(0, Math.round(Number((pi as any).amount_received ?? (pi as any).amount ?? amountDueCents))),
          currency: String((pi as any).currency || currency), occurredAt: new Date(),
        });
        return res.status(409).json({ success: false, error: 'Invoice is already paid' });
      }

      // Initiation is non-financial; settlement owns the payments ledger.
      const now = new Date();

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: userId || null,
          userName,
          actionType: 'payment_intent_created',
          entityType: 'invoice',
          entityId: inv.id,
          entityName: String(inv.invoiceNumber),
          description: 'Stripe PaymentIntent created',
          newValues: { provider: 'stripe', stripePaymentIntentId: paymentIntentId, stripePaymentAttemptId: attempt.id, amountCents: amountDueCents } as any,
          createdAt: now,
        } as any);
      } catch {}

      return res.json({ success: true, data: { clientSecret, paymentId: null, paymentAttemptId: attempt.id, stripeAccountId } });
    } catch (error: any) {
      console.error('[StripeCreateIntent] failed', {
        invoiceId: String(req?.params?.id || ''),
        organizationId: actor.organizationId || null,
        message: String(error?.message || error),
      });
      return res.status(error.statusCode || 500).json({ success: false, error: error.message || 'Failed to create payment intent', code: error.code });
    }

  });
export const invoiceBrowserConfirm=attendedPaymentDecision('/api/invoices/:id/payments/stripe/confirm',z.object({paymentIntentId:z.string().min(1)}),async(actor,body,req:any,res)=>{
    try {
      const organizationId = actor.organizationId;
      if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });

      const userId = actor.userId;
      if (!userId) return res.status(401).json({ success: false, error: "Missing user" });

      const rel = await getInvoiceWithRelations(req.params.id);
      if (!rel) return res.status(404).json({ success: false, error: "Invoice not found" });
      const inv: any = rel.invoice;
      if (inv.organizationId !== organizationId) return res.status(404).json({ success: false, error: "Invoice not found" });
      const { paymentIntentId } = body;
      if (!paymentIntentId || typeof paymentIntentId !== 'string') {
        return res.status(400).json({ success: false, error: "Missing paymentIntentId" });
      }

      const config=await resolveStripeRuntimeConfig(organizationId);if(!config.ok)return res.status(409).json({success:false,error:config.error,code:config.code});
      const observation=await invoiceReceiptObservation(organizationId,inv.id,paymentIntentId,config.data.connectedAccountId);
      const result=await observation.save();
      if(result?.reconciliationRequired)return res.status(409).json({success:false,code:'PAYMENT_RECEIVED_NOT_ALLOCATED',error:'Funds received and held for reconciliation. Do not collect again.'});
      const piStatus=observation.status,currentStatus=observation.prior;

      // Fetch updated invoice with payments for rollup
      const updatedInvoice = await getInvoiceWithRelations(inv.id);
      const paymentRows = await db
        .select()
        .from(payments)
        .where(and(eq(payments.invoiceId, inv.id), eq(payments.organizationId, organizationId)))
        .orderBy(desc(payments.createdAt));

      const rollup = computeInvoicePaymentRollup({
        invoiceTotalCents: Number(inv.totalCents || 0),
        payments: paymentRows.map((p: any) => ({
          id: p.id,
          status: String(p.status || 'succeeded'),
          amountCents: Number(p.amountCents || 0),
        })),
      });

      const response = {
        success: true,
        data: {
          paymentStatus: piStatus,
          updated: piStatus === 'succeeded' && currentStatus !== 'succeeded',
          invoice: updatedInvoice?.invoice,
          rollup,
        },
      };
      return res.json(response);
    } catch (error: any) {
      console.error('[StripeConfirm] failed', {
        invoiceId: String(req?.params?.id || ''),
        organizationId: actor.organizationId || null,
        message: String(error?.message || error),
      });
      return res.status(500).json({ success: false, error: error.message || 'Failed to confirm payment' });
    }
  });
const post=(s:string)=>[{method:'POST' as const,path:base+s},...(s==='start-reviewed'?[invoiceBrowserStart]:s==='reconcile-reviewed'?[invoiceBrowserConfirm]:[])];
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
  ops.register(validateInvoiceCard);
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
