import type { Express, RequestHandler } from "express";
import {groupedBrowserStart,groupedBrowserConfirm,groupedBrowserStatus} from '../operations/groupedCardCheckout';
import {registerSelectionRecovery,selectionRecoveryBrowser,selectionRecoveryStatus} from '../operations/stripeSelectionRecovery';
import { z } from "zod";
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { registerGroupedCardOperations, prepareGroupedCard, groupedCardStatus, startGroupedCard, reconcileGroupedCard, groupedRequestStatus,releaseGroupedCard } from '../operations/groupedCardCheckout';
import { getRequestOrganizationId } from "../tenantContext";
import { requireInvoiceBulkAction } from "../lib/invoiceBulkActionAuthority";
import { resolveStripeRuntimeConfig } from "../services/stripeRuntimeConfig.service";
import { prepareFullBalanceStripePayment, initiateFullBalanceStripePayment, validateGroupedStripePayment,
  confirmGroupedStripePayment, readGroupedStripePayment } from "../services/billing/groupedStripePaymentOperations";
import { previewCustomerPayment } from "../services/billing/customerPaymentOperations";
import { recoverStripeInvoiceClaims } from "../services/stripeInvoicePaymentClaims.service";

const selection = z.object({ invoiceIds: z.array(z.string().trim().min(1)).min(1).max(50) });
const initiation = selection.extend({ idempotencyKey: z.string().trim().min(8).max(200),
  restartCheckout: z.boolean().optional(),
  expectedCustomerId:z.string().uuid(),expectedCurrency:z.string().regex(/^[A-Z]{3}$/),
  expectedRemainingCents: z.record(z.string(), z.number().int().positive()) });
const intent = z.object({ paymentIntentId: z.string().trim().min(1) });

export function registerGroupedStripePaymentRoutes(app: Express, deps: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  const boundary = [deps.isAuthenticated, deps.tenantContext, requireInvoiceBulkAction("payment")];
  const ops=staffOperationsFor(app);
  registerGroupedCardOperations(ops);
  registerSelectionRecovery(ops);
  const post = (path: string, work: (req: any, organizationId: string, actorUserId: string) => Promise<unknown>) => {
    app.post("/api/invoices/customer-payment/stripe/" + path, ...boundary, async (req: any, res) => {
      try {
        const organizationId = getRequestOrganizationId(req);
        const actorUserId = String(req.user?.claims?.sub ?? req.user?.id ?? "");
        if (!actorUserId) return res.status(401).json({ success: false, error: "Authentication required." });
        const data = await work(req, organizationId, actorUserId);
        return res.json({ success: true, data });
      } catch (error: any) {
        return res.status(error?.statusCode || (error instanceof StaffOperationError ? error.status : error?.name === "ZodError" ? 400 : 500))
          .json({ success: false, error: error.message || "Unable to process payment.", code: error.code, blockedInvoice: error.blockedInvoice });
      }
    });
  };
  post('prepare',req=>ops.read(prepareGroupedCard.id,staffActorFromRequest(req),req.body));
  post('batch-status',req=>ops.read(groupedCardStatus.id,staffActorFromRequest(req),req.body));
  post('request-status',req=>ops.read(groupedRequestStatus.id,staffActorFromRequest(req),req.body));
  const reviewed=(op:string,req:any)=>ops.preview(op,staffActorFromRequest(req),req.body);
  post('start-reviewed',req=>reviewed(startGroupedCard,req));
  post('reconcile-reviewed',req=>reviewed(reconcileGroupedCard,req));
  post('release-reviewed',req=>reviewed(releaseGroupedCard,req));
  post("runtime-config", async (req, organizationId) => {
    const body = selection.parse(req.body);
    await prepareFullBalanceStripePayment(organizationId, body.invoiceIds);
    const config = await resolveStripeRuntimeConfig(organizationId);
    if (!config.ok) throw Object.assign(new Error(config.error), { statusCode: 409, code: config.code });
    return config.data;
  });
  app.post('/api/invoices/customer-payment/stripe/create-intent',...boundary,ops.bindAttendedPost(groupedBrowserStart));
  post("validate", async (req, organizationId) => validateGroupedStripePayment({ organizationId, ...intent.parse(req.body) }));
  app.post('/api/invoices/customer-payment/stripe/confirm',...boundary,ops.bindAttendedPost(groupedBrowserConfirm));
  app.post('/api/invoices/customer-payment/stripe/status',...boundary,ops.bindAttendedPost(groupedBrowserStatus));
  app.post('/api/invoices/customer-payment/stripe/recover',...boundary,ops.bindAttendedPost(selectionRecoveryBrowser));
  post('recovery-status',req=>ops.read(selectionRecoveryStatus.id,staffActorFromRequest(req),req.body));
}
