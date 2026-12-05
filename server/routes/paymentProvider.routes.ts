import type { Express } from "express";
import { z } from "zod";
import type { StripeReadinessSource } from '../services/stripeReadiness.service';
import { paymentReadinessCheck } from '../operations/paymentReadiness';
import { hasPaymentRecordPermission,registerEpsOperations,stageHostedAttestation } from '../operations/epsHostedCheckout';
import {db} from '../db';
import {currencyEvidenceRead,currencyEvidenceApply,registerMerchantEvidence,stageMerchantEvidence} from '../operations/epsMerchantEvidence';
import { paymentSettingsReceipt } from '../operations/staffBatchReceipt';
import { getRequestOrganizationId } from "../tenantContext";
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import {
  createHostedSession,
  preparePaymentSettings,
  getLocalPaymentConfiguration,
  PaymentProviderError,
  recordHostedResult,
  updatePaymentSettings,
} from "../services/payments/paymentProvider.service";

function getUserId(user: any): string | undefined {
  return user?.claims?.sub || user?.id;
}

function getActor(req: any) {
  return {
    userId: getUserId(req.user) || null,
    userName: `${req.user?.firstName || ""} ${req.user?.lastName || ""}`.trim() || req.user?.email || null,
  };
}

function requirePaymentRecordPermission(req: any, res: any, next: any) {
  if (hasPaymentRecordPermission(req.user)) return next();
  return res.status(403).json({
    success: false,
    code: "PAYMENT_PERMISSION_REQUIRED",
    error: "Recording EPS hosted payment results requires a staff/admin user with payment permission.",
  });
}

function safeErrorPayload(error: any) {
  if (error instanceof PaymentProviderError) {
    return {
      statusCode: error.statusCode,
      payload: { success: false, code: error.code, error: error.message },
    };
  }
  if (error?.name === "ZodError") {
    return {
      statusCode: 400,
      payload: { success: false, code: "INVALID_REQUEST", error: "Invalid request", details: error.flatten?.() ?? error.message },
    };
  }
  return {
    statusCode: Number(error?.statusCode || error?.status || 500),
    payload: { success: false, code: "PAYMENT_ERROR", error: error?.message || "Payment request failed" },
  };
}

function sendPaymentError(res: any, error: any, context: Record<string, unknown>) {
  const safe = safeErrorPayload(error);
  console.error("[Payments] request failed", {
    ...context,
    code: safe.payload.code,
    message: safe.payload.error,
  });
  return res.status(safe.statusCode).json(safe.payload);
}

export const EPS_PHASE1_DISABLED_MESSAGE =
  "This EPS action is disabled in Phase 1. It requires EPS certification documentation and official status/callback handling before activation.";

export function sendEpsPhase1Disabled(res: any, action: string) {
  return res.status(501).json({
    success: false,
    code: "EPS_PHASE1_DISABLED",
    error: EPS_PHASE1_DISABLED_MESSAGE,
    data: {
      action,
      enabledPhase1Modes: ["hosted_cnp"],
      requiredBeforeActivation: ["EPS certification docs", "official EPS status or callback handling"],
    },
  });
}

const paymentSettingsPatchSchema = z.object({
  provider: z.enum(["none", "stripe", "eps"]).optional(),
  stripeEnabled: z.boolean().optional(),
  epsEnabled: z.boolean().optional(),
  epsMode: z.enum(["test", "live"]).optional(),
  epsTestAccountNumber: z.string().trim().max(100).nullable().optional(),
  epsTestApiKey: z.string().trim().max(500).nullable().optional(),
  epsTestBaseUrl: z.string().url().optional(),
  epsLiveAccountNumber: z.string().trim().max(100).nullable().optional(),
  epsLiveApiKey: z.string().trim().max(500).nullable().optional(),
  epsLiveBaseUrl: z.string().url().optional(),
  epsSupportedModes: z.array(z.enum(["hosted_cnp", "token_cnp", "card_present", "ach", "gift_card"])).optional(),
});

const amountInvoiceSchema = z.object({
  invoiceId: z.string().trim().min(1),
  amountCents: z.coerce.number().int().positive(),
  idempotencyKey: z.string().trim().optional().nullable(),
});

const hostedSessionSchema = amountInvoiceSchema.extend({
  review:z.object({customerId:z.string().nullable(),contactId:z.string().nullable(),currency:z.string().regex(/^[A-Z]{3}$/)}),resumePaymentId:z.string().uuid().optional(),
  idempotencyKey: z.string().trim().max(160).optional().nullable(),
});

const recordHostedResultSchema = z.object({
  paymentId: z.string().trim().min(1),
  epsTransactionId: z.string().trim().max(160).optional().nullable(),
  authCode: z.string().trim().max(100).optional().nullable(),
  tokenLast4: z.string().trim().regex(/^\d{4}$/, "EPS card last four digits must contain exactly four digits.").optional().nullable(),
  approvedAmountCents: z.coerce.number().int().min(0),
  responseCode: z.string().trim().max(100).optional().nullable(),
  responseMessage: z.string().trim().max(500).optional().nullable(),
  internalNote: z.string().trim().max(2000).optional().nullable(),
  result: z.enum(["approved", "failed", "canceled"]),
  amountOverride: z.boolean().optional(),
}).superRefine((value, context) => {
  if (value.result !== "approved") return;
  if (!value.epsTransactionId) context.addIssue({ code: z.ZodIssueCode.custom, path: ["epsTransactionId"], message: "EPS transaction id is required for an approved hosted payment." });
  if (!value.authCode) context.addIssue({ code: z.ZodIssueCode.custom, path: ["authCode"], message: "EPS auth code is required for an approved hosted payment." });
  if (!value.tokenLast4) context.addIssue({ code: z.ZodIssueCode.custom, path: ["tokenLast4"], message: "EPS card last four digits are required for an approved hosted payment." });
});

export function registerPaymentProviderRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    tenantContext: any;
    isAdminOrOwner: any;
    readinessSource?: StripeReadinessSource;
  },
): void {
  const { isAuthenticated, tenantContext, isAdminOrOwner } = middleware;
  const operations = staffOperationsFor(app);
  registerEpsOperations(operations);
  registerMerchantEvidence(operations);
  const evidenceError=(res:any,e:unknown)=>res.status(e instanceof StaffOperationError?e.status:e instanceof z.ZodError?400:500).json({error:e instanceof StaffOperationError?e.message:'Currency verification unavailable.'});
  app.get('/api/payment-settings/eps-merchant-currency',isAuthenticated,tenantContext,isAdminOrOwner,async(req,res)=>{try{return res.json(await operations.read(currencyEvidenceRead,staffActorFromRequest(req),{}));}catch(e){return evidenceError(res,e);}});
  app.post('/api/payment-settings/eps-merchant-currency/stage',isAuthenticated,tenantContext,isAdminOrOwner,async(req,res)=>{try{return res.json(await stageMerchantEvidence(staffActorFromRequest(req),req.body));}catch(e){return evidenceError(res,e);}});
  app.post('/api/payment-settings/eps-merchant-currency',isAuthenticated,tenantContext,isAdminOrOwner,async(req,res)=>{try{return res.json(await db.transaction(tx=>operations.execute(currencyEvidenceApply,staffActorFromRequest(req),req.body,tx)));}catch(e){return evidenceError(res,e);}});
  const readEps=(name:string)=>(req:any,res:any)=>operations.read(name,staffActorFromRequest(req),req.body).then(data=>res.json({success:true,data})).catch(()=>res.status(409).json({success:false,error:'EPS review unavailable.'}));
  const applyEps=(name:string)=>async(req:any,res:any)=>{try{const data=await operations.preview(name,staffActorFromRequest(req),req.body);return res.json({success:true,data});}catch{return res.status(409).json({success:false,error:'EPS review unavailable or changed.'});}};
  app.post('/api/payments/eps/prepare',isAuthenticated,tenantContext,readEps('payments.prepareHostedEps'));
  app.post('/api/payments/eps/start-reviewed',isAuthenticated,tenantContext,applyEps('payments.startHostedEps'));
  app.post('/api/payments/eps/request-status',isAuthenticated,tenantContext,readEps('payments.hostedEpsStatus'));
  app.post('/api/payments/eps/attestations',isAuthenticated,tenantContext,requirePaymentRecordPermission,readEps('payments.hostedAttestations'));
  app.post('/api/payments/eps/apply-attestation',isAuthenticated,tenantContext,requirePaymentRecordPermission,applyEps('payments.applyHostedAttestation'));
  app.post('/api/payments/eps/stage-attestation',isAuthenticated,tenantContext,requirePaymentRecordPermission,async(req,res)=>{try{
    const a=staffActorFromRequest(req),body=recordHostedResultSchema.parse(req.body);
    const data=await db.transaction(tx=>stageHostedAttestation(a,body,tx));return res.json({success:true,data});
  }catch{return res.status(409).json({success:false,error:'Could not stage the pending payment evidence.'});}});
  const localStatus = defineStaffRead({ id: 'payments.provider_configuration', description: 'Inspect local payment provider configuration. Does not check live Stripe readiness.',
    transports: [{ method: 'GET', path: '/api/payment-settings/configuration' }], input: z.object({}).strict(), available: () => true, authorize: () => {},
    read: a => getLocalPaymentConfiguration(a.organizationId),
  });
  operations.register(localStatus);
  operations.register(defineStaffProtected({ id: 'payments.update_provider_configuration', version: '1', description: 'Change payment processor selection, enabled flags, or EPS mode without changing credentials.',
    transports: [{ method: 'PATCH', path: '/api/payment-settings' }], available: a => ['admin', 'owner'].includes(a.organizationRole ?? ''), authorize: () => {},
    input: paymentSettingsPatchSchema.pick({ provider: true, stripeEnabled: true, epsEnabled: true, epsMode: true }).strict().refine(v => Object.keys(v).length > 0),
    effects: ['Change payment routing for future transactions; Stripe selection may query Stripe readiness. Does not charge a payment.'],
    preview: async (a, changes, tx) => {
      const { revision, ...before } = await getLocalPaymentConfiguration(a.organizationId, tx);
      return { revision, summary: 'Update payment provider configuration', details: { before, requested: changes } };
    },
    execute: async (a, changes, tx) => {
      try { await updatePaymentSettings(a.organizationId, { ...changes, epsSupportedModes: ['hosted_cnp'] }, tx); }
      catch { throw new StaffOperationError(409, 'Payment provider settings could not be updated. Check configuration in payment settings.'); }
    },
  }));
  app.get('/api/payment-settings/configuration', isAuthenticated, tenantContext, async (req, res) => {
    try { return res.json({ success: true, data: await operations.read(localStatus.id, staffActorFromRequest(req), {}) }); }
    catch (err) { return res.status(err instanceof StaffOperationError ? err.status : 500).json({ success: false, error: 'Could not read payment configuration' }); }
  });

  paymentReadinessCheck(app,[isAuthenticated,tenantContext],{id:'payments.provider.settings', path:'/api/payment-settings',
    summary:'Check effective payment routing and EPS configuration. A Stripe default may require a live readiness lookup.',
    prepare:(org,tx)=>preparePaymentSettings(org,tx,middleware.readinessSource),
    project: s => paymentSettingsReceipt({provider:s.provider, stripeEnabled:s.stripeEnabled, epsEnabled:s.epsEnabled, epsMode:s.epsMode,
      epsReady:s.epsReady, epsSupportedModes:s.epsSupportedModes, epsApiKeyConfigured:s.epsApiKeyConfigured}),
  });

  app.patch("/api/payment-settings", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    try {
      const body = paymentSettingsPatchSchema.parse(req.body || {});
      const settings = await updatePaymentSettings(organizationId, {
        ...body,
        epsSupportedModes: ["hosted_cnp"],
      } as any);
      return res.json({ success: true, data: settings });
    } catch (error: any) {
      return sendPaymentError(res, error, { route: "PATCH /api/payment-settings", organizationId });
    }
  });

  app.post("/api/payments/eps/hosted-session", isAuthenticated, tenantContext, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    try {
      const body = hostedSessionSchema.parse(req.body || {});
      const data = await createHostedSession({ ...body, organizationId, actor: getActor(req) });
      return res.json({ success: true, data });
    } catch (error: any) {
      return sendPaymentError(res, error, { route: "POST /api/payments/eps/hosted-session", organizationId });
    }
  });

  app.post("/api/payments/eps/record-hosted-result", isAuthenticated, tenantContext, requirePaymentRecordPermission, async (req: any, res) => {
    const organizationId = getRequestOrganizationId(req);
    if (!organizationId) return res.status(500).json({ success: false, error: "Missing organization context" });
    try {
      const body = recordHostedResultSchema.parse(req.body || {});
      const data = await recordHostedResult({ ...body, organizationId, actor: getActor(req) });
      return res.json({ success: true, data });
    } catch (error: any) {
      return sendPaymentError(res, error, { route: "POST /api/payments/eps/record-hosted-result", organizationId });
    }
  });

  app.post("/api/payments/eps/token-sale", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "token-sale");
  });

  app.post("/api/payments/eps/card-present-sale", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "card-present-sale");
  });

  app.post("/api/payments/eps/ach-sale", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "ach-sale");
  });

  app.post("/api/payments/eps/gift-card-sale", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "gift-card-sale");
  });

  app.post("/api/payments/eps/void", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "void");
  });

  app.post("/api/payments/eps/refund", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "refund");
  });

  app.post("/api/payments/eps/capture", isAuthenticated, tenantContext, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "capture");
  });

  app.post("/api/payments/eps/close-batch", isAuthenticated, tenantContext, isAdminOrOwner, async (req: any, res) => {
    return sendEpsPhase1Disabled(res, "close-batch");
  });
}
