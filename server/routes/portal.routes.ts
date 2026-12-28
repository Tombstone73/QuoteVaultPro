import { buildContentDisposition } from "../lib/contentDisposition";
import { portalMutationLimiter, portalPricingLimiter, portalPaymentLimiter, portalArtworkChunkLimiter } from '../middleware/portalRateLimit';
import { startPortalArtworkUpload, getPortalArtworkUpload, putPortalArtworkChunk, finishPortalArtworkUpload, cancelPortalArtworkUpload } from '../services/portalArtworkUploads';
import { requirePortalAction } from '../services/portalAuthorization';
import { recoverPortalGroupedStripePayment } from "../services/portal.service";
import { validatePortalStripePayment, validatePortalGroupedStripePayment } from '../services/portal.service';
import type { Express, Request, Response } from "express";
import {diagnosticCartActor} from '../operations/diagnosticCart';
import { stripeDiagnosticHandler, stripeDiagnosticLimiter } from "../services/stripePaymentDiagnostics";
import { getPortalStripeDiagnosticScope } from "../services/portal.service";
import { Readable } from "node:stream";
import { createReadStream, promises as fsPromises } from "node:fs";
import { pipeline } from 'node:stream/promises';

import {
  approvePortalQuote,
  approvePortalProof,
  confirmPortalStripePayment,
  confirmPortalGroupedStripePayment,
  createPortalStripePaymentIntent,
  createPortalGroupedStripePaymentIntent,
  declinePortalQuote,
  getPortalCustomerQuoteDebug,
  portalQuoteDebugStatus,
  getPortalCustomerStatementPdf,
  getPortalInvoiceFileDownload,
  getPortalInvoicePdf,
  getPortalStripeRuntimeConfig,
  getPortalOrderFileDownload,
  getPortalProofFileDownload,
  getPortalQuoteFileDownload,
  type PortalFileDownloadResult,
  rejectPortalProof,
  requestPortalProofRevision,
  requestPortalQuoteRevision,
  submitPortalOrderFile,
  submitPortalQuoteFile,
  toPortalErrorResponse,
  updatePortalProfile,
} from "../services/portal.service";
import { isSupabaseConfigured, SupabaseStorageService } from "../supabaseStorage";
import { resolveLocalStoragePath } from "../services/localStoragePath";
import { isStaffPortalPreviewReadMethod } from "../services/staffPortalPreviewService";
import { authorizeStaffPreviewPayment } from "../middleware/authorizeStaffPreviewPayment";
import { registerPortalPreviewReconciliation } from '../operations/portalPreviewReconciliation';
import { PortalProductPriceError, previewPortalStorefrontPrice } from "../services/portalStorefront.service";
import { mountPortalPreviewReads } from '../operations/portalPreviewReads';
import { staffOperationsFor, StaffOperationError } from '../operations';
import {
  addPortalStorefrontCartLine, getPortalStorefrontCart, removePortalStorefrontCartFile,
  removePortalStorefrontCartLine, reviewPortalStorefrontCart, submitPortalStorefrontCart,
  updatePortalStorefrontCartLine, updatePortalStorefrontFulfillment, updatePortalStorefrontOrderDetails, uploadPortalStorefrontCartFile,
} from "../services/portalStorefrontCheckout.service";

type PortalHandler<T> = (req: Request) => Promise<T>;

function sendPortalError(res: Response, error: unknown) {
  if(error instanceof StaffOperationError && [403,404].includes(error.status))return res.status(error.status).json({success:false,message:'Portal operation unavailable.'});
  const { statusCode, message } = toPortalErrorResponse(error);
  if (error instanceof PortalProductPriceError) {
    return res.status(statusCode).json({ success: false, code: error.code, message: error.message, ...(error.referenceId ? { referenceId: error.referenceId } : {}) });
  }
  const safeMessage = statusCode >= 500 ? "Portal request failed" : message;
  return res.status(statusCode).json({ success: false, message: safeMessage });
}

function portalGet<T>(handler: PortalHandler<T>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await handler(req);
      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal] request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalGetById<T>(
  paramName: string,
  handler: (req: Request, id: string) => Promise<T | null>,
) {
  return async (req: Request, res: Response) => {
    try {
      const id = String(req.params[paramName] || "").trim();
      if (!id) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const data = await handler(req, id);
      if (!data) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal] request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalPostById<T>(
  paramName: string,
  handler: (req: Request, id: string) => Promise<T | null>,
) {
  return async (req: Request, res: Response) => {
    try {
      const id = String(req.params[paramName] || "").trim();
      if (!id) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const data = await handler(req, id);
      if (!data) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal] request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalPost<T>(handler: PortalHandler<T>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await handler(req);
      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal] request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalPatch<T>(handler: PortalHandler<T>) {
  return async (req: Request, res: Response) => {
    try {
      const data = await handler(req);
      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal] request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalInvoicePdf() {
  return async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || "").trim();
      if (!id) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const result = await getPortalInvoicePdf(req, id);
      if (!result) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const wantsDownload = String(req.query.download || "") === "1";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Disposition", `${wantsDownload ? "attachment" : "inline"}; filename="${result.filename}"`);
      return res.status(200).send(result.bytes);
    } catch (error) {
      console.error("[Portal] PDF request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function portalStatementPdf() {
  return async (req: Request, res: Response) => {
    try {
      const result = await getPortalCustomerStatementPdf(req);
      const wantsDownload = String(req.query.download || "") === "1";
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Disposition", `${wantsDownload ? "attachment" : "inline"}; filename="${contentDispositionFilename(result.filename)}"`);
      return res.status(200).send(Buffer.from(result.bytes));
    } catch (error) {
      console.error("[Portal] statement PDF request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function contentDispositionFilename(filename: string) {
  return filename.replace(/[\r\n\t\0]/g, " ").replace(/"/g, "'").slice(0, 240) || "download";
}

async function sendPortalFile(res: Response, result: PortalFileDownloadResult, proofDisposition?: "inline" | "attachment") {
  res.setHeader("Content-Type", result.mimeType || "application/octet-stream");
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Disposition", buildContentDisposition(proofDisposition ?? 'attachment', result.filename));

  if (result.bytes) {
    return res.status(200).send(result.bytes);
  }

  if (result.handle) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const abort = new AbortController();
    res.once('close', () => abort.abort());
    const { kind, value } = result.handle;
    const stream = kind === 'local_path'
      ? await fsPromises.access(value).then(() => createReadStream(value))
      : await fetch(value, { redirect: 'error', signal: abort.signal }).then(upstream => {
          if (!upstream.ok || !upstream.body) throw new Error('The original could not be read from storage.');
          return Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]);
        });
    if (result.sizeBytes) res.setHeader('Content-Length', result.sizeBytes);
    await pipeline(stream, res);
    return;
  }

  if (!result.objectPath) {
    return res.status(404).json({ success: false, message: "Not found" });
  }

  if (isSupabaseConfigured()) {
    try {
      const storage = new SupabaseStorageService();
      const signedUrl = await storage.getSignedDownloadUrl(result.objectPath, 600);
      const upstream = await fetch(signedUrl);
      if (upstream.ok) {
        const upstreamType = upstream.headers.get("content-type");
        if (upstreamType) res.setHeader("Content-Type", upstreamType);

        const body: any = (upstream as any).body;
        if (body && typeof Readable.fromWeb === "function") {
          const nodeStream = Readable.fromWeb(body);
          nodeStream.on("error", (error) => {
            console.error("[Portal] file stream failed", { message: error instanceof Error ? error.message : String(error) });
            if (!res.headersSent) res.status(500).end();
          });
          return nodeStream.pipe(res);
        }

        return res.status(200).send(Buffer.from(await upstream.arrayBuffer()));
      }
    } catch (error) {
      console.warn("[Portal] Supabase file read failed; trying local storage fallback", {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  try {
    const localPath = resolveLocalStoragePath(result.objectPath);
    const bytes = await fsPromises.readFile(localPath);
    return res.status(200).send(bytes);
  } catch {
    return res.status(404).json({ success: false, message: "Not found" });
  }
}

function portalFileDownload(
  handler: (req: Request, entityId: string, fileId: string) => Promise<PortalFileDownloadResult | null>,
) {
  return async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || "").trim();
      const fileId = String(req.params.fileId || "").trim();
      if (!id || !fileId) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const result = await handler(req, id, fileId);
      if (!result) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      return await sendPortalFile(res, result);
    } catch (error) {
      console.error("[Portal] file request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      if (res.headersSent || res.destroyed) return res.destroy();
      return sendPortalError(res, error);
    }
  };
}

function portalProofFileDownload(
  handler: (req: Request, proofId: string) => Promise<PortalFileDownloadResult | null>,
) {
  return async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id || "").trim();
      if (!id) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      const result = await handler(req, id);
      if (!result) {
        return res.status(404).json({ success: false, message: "Not found" });
      }

      return sendPortalFile(res, result, req.query.view === "1" ? "inline" : "attachment");
    } catch (error) {
      console.error("[Portal] proof file request failed", {
        path: req.path,
        method: req.method,
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  };
}

function denyOutOfPhasePortalSurface(_req: Request, res: Response) {
  return res.status(404).json({ success: false, message: "Not found" });
}

function denyStaffPreviewMutations(req: Request, res: Response, next: () => void) {
  if ((req as any).staffPortalPreview && !isStaffPortalPreviewReadMethod(req.method)) {
    return res.status(403).json({
      success: false,
      code: "STAFF_PORTAL_PREVIEW_READ_ONLY",
      message: "Staff portal preview is read-only.",
    });
  }

  return next();
}

export function registerPortalRoutes(
  app: Express,
  middleware: {
    isAuthenticated: any;
    portalContext: any;
    tenantContext: any;
  },
): void {
  const { isAuthenticated, portalContext, tenantContext } = middleware;
  registerPortalPreviewReconciliation(staffOperationsFor(app));
  const ops=staffOperationsFor(app);
  const { getPortalSession, getPortalDashboard, getPortalProfile, getPortalCustomerStatement, listPortalInvoices, getPortalInvoice,
    listPortalInvoiceFiles, listPortalInvoicePayments, listPortalOrders, getPortalOrder, listPortalOrderFiles, listPortalQuotes, getPortalQuote,
    listPortalQuoteFiles, listPortalProofs, getPortalProof, getPortalStorefrontProduct, listPortalStorefrontProducts } = mountPortalPreviewReads(staffOperationsFor(app));
  const portalMiddlewares = [isAuthenticated, portalContext, denyStaffPreviewMutations,
    (req: Request, res: Response, next: () => void) => isStaffPortalPreviewReadMethod(req.method) ? next() : portalMutationLimiter(req, res, next)];
  // Pricing preview reads the canonical price without creating portal state.
  // Its POST body carries configuration; staff preview may use this one read.
  const portalPricingPreviewMiddlewares = [isAuthenticated, portalContext, portalPricingLimiter];
  const portalPaymentMiddlewares = [isAuthenticated, portalContext, authorizeStaffPreviewPayment, portalPaymentLimiter,
    async (req: Request, res: Response, next: () => void) => {
      try { await requirePortalAction(req, 'payment'); next(); }
      catch (error) { sendPortalError(res, error); }
    }];

  function requireNonProductionStaff(req: Request, res: Response, next: () => void) {
    const status = portalQuoteDebugStatus(req);
    if (status === 404) {
      return res.status(404).json({ success: false, message: "Not found" });
    }

    if (status === 403) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }
    return next();
  }

  app.get("/api/portal/me", ...portalMiddlewares, portalGet(getPortalSession));
  app.get("/api/portal/dashboard", ...portalMiddlewares, portalGet(getPortalDashboard));
  app.get("/api/portal/statement", ...portalMiddlewares, portalGet(getPortalCustomerStatement));
  app.get("/api/portal/statement/pdf", ...portalMiddlewares, portalStatementPdf());
  app.get("/api/portal/profile", ...portalMiddlewares, portalGet(getPortalProfile));
  app.patch("/api/portal/profile", ...portalMiddlewares, portalPatch(updatePortalProfile));
  app.get("/api/portal/products", ...portalMiddlewares, portalGet(listPortalStorefrontProducts));
  app.get("/api/portal/products/:id", ...portalMiddlewares, portalGetById("id", getPortalStorefrontProduct));
  app.post("/api/portal/products/:id/price", ...portalPricingPreviewMiddlewares, portalPostById("id", previewPortalStorefrontPrice));
  app.get("/api/portal/cart", ...portalMiddlewares, portalGet(async req => req.developerPortalImpersonation
    ? ops.read('portal.diagnostics.cart', await diagnosticCartActor(req), {}) : getPortalStorefrontCart(req)));
  app.post("/api/portal/cart/items", ...portalMiddlewares, portalPost(addPortalStorefrontCartLine));
  app.patch("/api/portal/cart/details", ...portalMiddlewares, portalPost(updatePortalStorefrontOrderDetails));
  app.patch("/api/portal/cart/fulfillment", ...portalMiddlewares, portalPost(updatePortalStorefrontFulfillment));
  app.put("/api/portal/cart/items/:lineId", ...portalMiddlewares,
    portalPostById("lineId", updatePortalStorefrontCartLine));
  app.delete("/api/portal/cart/items/:lineId", ...portalMiddlewares,
    portalPostById("lineId", removePortalStorefrontCartLine));
  app.post("/api/portal/cart/items/:lineId/files", ...portalMiddlewares,
    portalPostById("lineId", uploadPortalStorefrontCartFile));
  app.delete("/api/portal/cart/files/:fileId", ...portalMiddlewares,
    portalPostById("fileId", removePortalStorefrontCartFile));
  app.post("/api/portal/cart/review", ...portalMiddlewares, portalPost(reviewPortalStorefrontCart));
  app.post("/api/portal/cart/submit", ...portalMiddlewares, portalPost(submitPortalStorefrontCart));

  const artworkUploads = '/api/portal/artwork/:kind/:targetId/uploads';
  app.post(artworkUploads, ...portalMiddlewares, portalPost(startPortalArtworkUpload));
  app.get(`${artworkUploads}/:uploadId`, ...portalMiddlewares, portalGet(getPortalArtworkUpload));
  app.put(`${artworkUploads}/:uploadId/chunks/:chunkIndex`, isAuthenticated, portalContext, denyStaffPreviewMutations,
    portalArtworkChunkLimiter, portalPost(putPortalArtworkChunk));
  app.post(`${artworkUploads}/:uploadId/complete`, ...portalMiddlewares, portalPost(finishPortalArtworkUpload));
  app.delete(`${artworkUploads}/:uploadId`, ...portalMiddlewares, portalPost(cancelPortalArtworkUpload));
  app.get("/api/portal/debug/customer-quotes", isAuthenticated, tenantContext, requireNonProductionStaff, async (req: Request, res: Response) => {
    try {
      const customerId = String(req.query.customerId || "").trim();
      if (!customerId) {
        return res.status(400).json({ success: false, message: "customerId is required" });
      }
      const data = await getPortalCustomerQuoteDebug(req.organizationId!, customerId);
      return res.json({ success: true, data });
    } catch (error) {
      console.error("[Portal Debug] customer quote diagnostic failed", {
        message: error instanceof Error ? error.message : String(error),
      });
      return sendPortalError(res, error);
    }
  });

  app.get("/api/portal/invoices", ...portalMiddlewares, portalGet(listPortalInvoices));
  app.get("/api/portal/invoices/:id/pdf", ...portalMiddlewares, portalInvoicePdf());
  app.get("/api/portal/invoices/:id/files", ...portalMiddlewares, portalGetById("id", listPortalInvoiceFiles));
  app.get("/api/portal/invoices/:id/files/:fileId", ...portalMiddlewares, portalFileDownload(getPortalInvoiceFileDownload));
  app.get("/api/portal/invoices/:id/payments", ...portalMiddlewares, portalGetById("id", listPortalInvoicePayments));
  app.get("/api/portal/invoices/:id/payments/stripe/runtime-config", ...portalMiddlewares, portalGetById("id", getPortalStripeRuntimeConfig));
  app.post("/api/portal/invoices/:id/payments/stripe/diagnostics", stripeDiagnosticLimiter, ...portalPaymentMiddlewares,
    stripeDiagnosticHandler((req) => getPortalStripeDiagnosticScope(req, req.params.id), ["portal_invoice", "grouped_portal_invoices"]));
  app.post("/api/portal/invoices/:id/payments/stripe/create-intent", ...portalPaymentMiddlewares, portalPostById("id", createPortalStripePaymentIntent));
  app.post("/api/portal/payments/stripe/create-intent", ...portalPaymentMiddlewares, portalPost(createPortalGroupedStripePaymentIntent));
  app.post("/api/portal/invoices/:id/payments/stripe/validate", ...portalPaymentMiddlewares, portalPostById("id", validatePortalStripePayment));
  app.post("/api/portal/payments/stripe/validate", ...portalPaymentMiddlewares, portalPost(validatePortalGroupedStripePayment));
  app.post("/api/portal/payments/stripe/recover", ...portalPaymentMiddlewares, portalPost(recoverPortalGroupedStripePayment));
  app.post("/api/portal/payments/stripe/confirm", ...portalPaymentMiddlewares, portalPost(confirmPortalGroupedStripePayment));
  app.post("/api/portal/invoices/:id/payments/stripe/confirm", ...portalPaymentMiddlewares, portalPostById("id", confirmPortalStripePayment));
  app.get("/api/portal/invoices/:id/impersonation-diagnostics", ...portalMiddlewares, portalGetById("id", async (req, id) => {
    const marker = req.developerPortalImpersonation;
    if (!marker) return null;
    const invoice = await getPortalInvoice(req, id);
    if (!invoice) return null;
    const [{ and, eq }, { invoices }, { db }, { auditDeveloperPortalImpersonation }, { getPaymentSettings }, { resolveStripeRuntimeConfig }] = await Promise.all([
      import("drizzle-orm"), import("@shared/schema"), import("../db"), import("../services/developerPortalImpersonationService"), import("../services/payments/paymentProvider.service"), import("../services/stripeRuntimeConfig.service"),
    ]);
    const [state] = await db.select({ customerReleasedAt: invoices.customerReleasedAt, accountingApprovedAt: invoices.accountingApprovedAt, accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt })
      .from(invoices).where(and(eq(invoices.id, id), eq(invoices.organizationId, marker.organizationId))).limit(1);
    const session = await getPortalSession(req);
    let selectedProvider: string | null = null;
    let providerReadiness: "ready" | "unavailable" | "unverified" = "unverified";
    let providerReason: string | null = null;
    try {
      const [settings, readiness] = await Promise.all([getPaymentSettings(marker.organizationId), resolveStripeRuntimeConfig(marker.organizationId)]);
      selectedProvider = settings.provider ?? null;
        providerReadiness = settings.provider === "stripe" ? (readiness.ok ? "ready" : "unavailable") : settings.provider === "none" ? "unavailable" : "unverified";
        providerReason = settings.provider === "stripe" ? (readiness.ok ? null : readiness.code) : null;
    } catch {
      providerReadiness = "unverified";
    }
    await auditDeveloperPortalImpersonation(req, marker, "DEVELOPER_PORTAL_IMPERSONATION_INVOICE_DIAGNOSTICS_VIEWED", { invoiceId: id });
    return {
      invoiceNumber: invoice.displayNumber || String(invoice.invoiceNumber),
      customerName: session.customerName,
      contactName: marker.contactName,
      portalAccessId: marker.accessId,
      portalRole: marker.role,
      invoiceStatus: invoice.status,
      customerReleased: Boolean(state?.customerReleasedAt),
      accountingApproved: Boolean(state?.accountingApprovedAt && !state.accountingApprovalRevokedAt),
      outstandingBalance: invoice.amountDue,
      currency: invoice.currency,
      customerInvoiceVisible: true,
      customerCanPayInvoices: session.permissions.canPayInvoices,
      selectedProvider,
      providerReadiness,
      providerReason,
      customerCheckoutEligible: invoice.paymentEligibility.payable && session.permissions.canPayInvoices,
      blockingReason: invoice.paymentEligibility.blockedReason,
      reasonCode: invoice.paymentEligibility.reasonCode ?? null,
      developerMayInitiatePayment: false,
      lastCheckoutFailure: null,
    };
  }));
  app.get("/api/portal/invoices/:id", ...portalMiddlewares, portalGetById("id", getPortalInvoice));

  app.get("/api/portal/orders", ...portalMiddlewares, portalGet(listPortalOrders));
  app.post("/api/portal/orders/:id/files", ...portalMiddlewares, portalPostById("id", submitPortalOrderFile));
  app.get("/api/portal/orders/:id/files", ...portalMiddlewares, portalGetById("id", listPortalOrderFiles));
  app.get("/api/portal/orders/:id/files/:fileId", ...portalMiddlewares, portalFileDownload(getPortalOrderFileDownload));
  app.get("/api/portal/orders/:id", ...portalMiddlewares, portalGetById("id", getPortalOrder));

  app.get("/api/portal/proofs", ...portalMiddlewares, portalGet(listPortalProofs));
  app.get("/api/portal/proofs/:id/file", ...portalMiddlewares, portalProofFileDownload(getPortalProofFileDownload));
  app.post("/api/portal/proofs/:id/approve", ...portalMiddlewares, portalPostById("id", approvePortalProof));
  app.post("/api/portal/proofs/:id/reject", ...portalMiddlewares, portalPostById("id", rejectPortalProof));
  app.post("/api/portal/proofs/:id/request-revision", ...portalMiddlewares, portalPostById("id", requestPortalProofRevision));
  app.get("/api/portal/proofs/:id", ...portalMiddlewares, portalGetById("id", getPortalProof));

  app.get("/api/portal/quotes", ...portalMiddlewares, portalGet(listPortalQuotes));
  app.post("/api/portal/quotes/:id/approve", ...portalMiddlewares, portalPostById("id", approvePortalQuote));
  app.post("/api/portal/quotes/:id/decline", ...portalMiddlewares, portalPostById("id", declinePortalQuote));
  app.post("/api/portal/quotes/:id/request-revision", ...portalMiddlewares, portalPostById("id", requestPortalQuoteRevision));
  app.post("/api/portal/quotes/:id/files", ...portalMiddlewares, portalPostById("id", submitPortalQuoteFile));
  app.get("/api/portal/quotes/:id/files", ...portalMiddlewares, portalGetById("id", listPortalQuoteFiles));
  app.get("/api/portal/quotes/:id/files/:fileId", ...portalMiddlewares, portalFileDownload(getPortalQuoteFileDownload));
  app.get("/api/portal/quotes/:id", ...portalMiddlewares, portalGetById("id", getPortalQuote));

  // Compatibility aliases for older draft frontend calls; still served by safe DTO mappers.
  app.get("/api/portal/my-orders", ...portalMiddlewares, portalGet(listPortalOrders));
  app.get("/api/portal/my-quotes", ...portalMiddlewares, portalGet(listPortalQuotes));

  // Storefront Beta allows only the scoped catalog/detail/price-preview routes above.
  // Keep all other legacy storefront and quote-conversion methods unavailable.
  app.all("/api/portal/convert-quote/:id", ...portalMiddlewares, denyOutOfPhasePortalSurface);
  app.all("/api/portal/products", ...portalMiddlewares, denyOutOfPhasePortalSurface);
}
