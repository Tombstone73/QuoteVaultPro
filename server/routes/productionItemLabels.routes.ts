import type { Express, Request, Response } from "express";
import { z } from "zod";
import { productionLabelConfirmationThreshold, productionLabelPreviewRequestSchema, productionLabelPrintRequestSchema } from "@shared/productionItemLabels";
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { db } from "../db";
import { defineStaffRead, defineStaffProtected, staffActorFromRequest, staffOperationsFor, StaffOperationError } from "../operations";
import { withOperationalEventScope } from "../services/operationalDependencyEvents";
import {
  listProductionLabelDestinations, loadProductionLabelSource, previewProductionLabels, ProductionLabelError, queueProductionLabels,
} from "../services/productionItemLabelService";

function sendFailure(res: Response, error: unknown) {
  if (error instanceof StaffOperationError) return res.status(error.status).json({ success: false, error: error.message });
  if (error instanceof z.ZodError) return res.status(400).json({ success: false, error: "Check the label quantities, ranges, and media dimensions." });
  console.error("[PRODUCTION ITEM LABELS]", error);
  return res.status(500).json({ success: false, error: "Could not complete the production label request. Retry from the print dialog." });
}

export function registerProductionItemLabelRoutes(app: Express, middleware: {
  isAuthenticated: any; tenantContext: any; assertInternalUser: (req: Request, res: Response) => boolean;
}) {
  const { isAuthenticated, tenantContext, assertInternalUser } = middleware;
  const operations = staffOperationsFor(app);
  const path = '/api/orders/:orderId/production-item-labels';
  const order = { orderId: z.string().min(1).max(160) };
  const policy = { available: () => true, authorize: () => {} }; // All authenticated tenant staff, as on the native dialog.
  const readId = 'printing.item_labels.destinations', previewId = 'printing.item_labels.preview', printId = 'printing.item_labels.queue';
  operations.register(defineStaffRead({ ...policy, id: readId, description: 'Read saved order lines and production label printers.',
    transports: [{ method: 'GET', path }], input: z.object(order).strict(), read: async ({ organizationId, organizationRole }, { orderId }) => ({
      source: await loadProductionLabelSource(organizationId, orderId), destinations: await listProductionLabelDestinations(organizationId),
      canEditPrinterProfiles: hasAdminOrOwnerOperationalRole(organizationRole ?? ""),
    }) }));
  operations.register(defineStaffRead({ ...policy, id: previewId, description: 'Preview production labels and obtain the fingerprint for a print request. Does not print.',
    transports: [{ method: 'POST', path: path + '/preview' }], input: productionLabelPreviewRequestSchema.extend(order),
    read: async ({ organizationId }, { orderId, options, destination }) => {
      const { printer, ...preview } = await previewProductionLabels(organizationId, orderId, options, destination);
      return { ...preview, destination: printer?.destination ?? null };
    } }));
  operations.register(defineStaffProtected({ ...policy, id: printId, description: 'Queue reviewed production labels for a saved order on a paired physical printer.',
    transports: [{ method: 'POST', path: path + '/print' }], input: productionLabelPrintRequestSchema.extend(order), version: '1',
    effects: ['Queues one physical print job containing the reviewed labels on the specified agent and Windows queue.'],
    preview: async ({ organizationId }, input, tx) => {
      const { printer, previewFingerprint, summary } = await previewProductionLabels(organizationId, input.orderId, input.options, {type: 'printer', id: input.destinationId}, tx);
      if (previewFingerprint !== input.previewFingerprint) throw new ProductionLabelError(409, 'The saved Order or printer changed. Preview the labels again.');
      if (summary.labelCount > productionLabelConfirmationThreshold && !input.confirmedLargeJob) throw new ProductionLabelError(400, 'Confirm the number of labels before sending this large print job.');
      return { revision: previewFingerprint, summary: `Queue ${summary.labelCount} labels on ${printer!.destination.name} (${printer!.queueName}).`,
        details: { orderId: input.orderId, destination: printer!.destination, agentId: printer!.agent.id, ...summary } };
    }, execute: (actor, {orderId, ...request}, tx) => queueProductionLabels(actor.organizationId, orderId, actor.userId, request, tx),
  }));
  app.get("/api/orders/:orderId/production-item-labels", isAuthenticated, tenantContext, async (req, res) => {
    if (!assertInternalUser(req, res)) return;
    try {
      const data = await operations.read(readId, staffActorFromRequest(req), { orderId: req.params.orderId });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data });
    } catch (error) { return sendFailure(res, error); }
  });
  app.post("/api/orders/:orderId/production-item-labels/preview", isAuthenticated, tenantContext, async (req, res) => {
    if (!assertInternalUser(req, res)) return;
    try {
      const input = productionLabelPreviewRequestSchema.parse(req.body);
      const data = await operations.read(previewId, staffActorFromRequest(req), { ...input, orderId: req.params.orderId });
      res.setHeader("Cache-Control", "private, no-store");
      return res.json({ success: true, data });
    } catch (error) { return sendFailure(res, error); }
  });
  app.post("/api/orders/:orderId/production-item-labels/print", isAuthenticated, tenantContext, async (req, res) => {
    if (!assertInternalUser(req, res)) return;
    try {
      const user = req.user as { id?: string; claims?: { sub?: string } } | undefined;
      const userId = user?.claims?.sub ?? user?.id;
      if (!userId) return res.status(401).json({ success: false, error: "Sign in as staff before printing." });
      const input = productionLabelPrintRequestSchema.parse(req.body);
      if (req.header("Idempotency-Key") !== input.requestKey) return res.status(400).json({ success: false, error: "Print request keys must match." });
      const actor = staffActorFromRequest(req);
      const job = await withOperationalEventScope(() => db.transaction(tx => operations.execute(printId, actor, { ...input, orderId: req.params.orderId }, tx))) as Awaited<ReturnType<typeof queueProductionLabels>>;
      return res.status(job.duplicate ? 200 : 202).json({ success: true, data: job });
    } catch (error) { return sendFailure(res, error); }
  });
}
