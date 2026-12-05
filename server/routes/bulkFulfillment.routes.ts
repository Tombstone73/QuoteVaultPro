import type { Express, RequestHandler } from 'express';
import { getRequestOrganizationId } from '../tenantContext';
import { bulkFulfillmentOperations } from '../services/fulfillment/bulkOperations';
import { FulfillmentHttpError } from '../services/fulfillment/types';
import { defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { bulkFulfillmentPreviewSchema } from '@shared/bulkFulfillment';
import { canEditFulfillmentHistoryNotes } from '@shared/fulfillmentHistoryNote';
import { z } from 'zod';

export function registerBulkFulfillmentRoutes(app: Express, middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  const registry = staffOperationsFor(app);
  const context = defineStaffRead({ id: 'fulfillment.bulk_order_context', description: 'Inspect physical line quantities, delivery sources, and pending quantities for bulk selection.',
    transports: [{ method: 'GET', path: '/api/fulfillment/orders/:orderId/bulk-context' }], input: z.object({ orderId: z.string().min(1) }).strict(),
    available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole), authorize: () => {},
    read: (actor, { orderId }) => bulkFulfillmentOperations.context(actor.organizationId, actor.userId, orderId) });
  const preview = defineStaffRead({ id: 'fulfillment.inspect_bulk_selection', description: 'Check eligibility and skipped lines for a proposed bulk fulfillment selection. Does not execute it.',
    transports: [{ method: 'POST', path: '/api/fulfillment/bulk/preview' }], input: bulkFulfillmentPreviewSchema,
    available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole), authorize: () => {},
    read: (actor, input) => bulkFulfillmentOperations.preview(actor.organizationId, actor.userId, input) });
  registry.register(context); registry.register(preview);
  const handle = (operation: (req: any, organizationId: string, userId: string) => Promise<unknown>) => async (req: any, res: any) => {
    try {
      const orgId = getRequestOrganizationId(req), userId = String(req.user?.claims?.sub || req.user?.id || '');
      if (!orgId || !userId) return res.status(401).json({ success: false, message: 'Sign in again.' });
      return res.json({ success: true, data: await operation(req, orgId, userId) });
    } catch (error) {
      if (error instanceof StaffOperationError) return res.status(error.status === 404 ? 403 : error.status).json({ success: false, message: error.message, code: error.status === 400 ? 'VALIDATION_ERROR' : 'FULFILLMENT_BULK_FORBIDDEN' });
      if (error instanceof FulfillmentHttpError) return res.status(error.status).json({ success: false, message: error.message, code: error.code });
      if (error instanceof Error && error.name === 'ZodError') return res.status(400).json({ success: false, message: 'Invalid bulk selection or confirmation.', code: 'VALIDATION_ERROR' });
      console.error('[fulfillment bulk] command failed', error);
      return res.status(500).json({ success: false, message: 'Unable to finish this request. Retry the same operation to recover safely.', code: 'BULK_RECOVERY_REQUIRED' });
    }
  };
  const boundary = [middleware.isAuthenticated, middleware.tenantContext];
  app.get('/api/fulfillment/bulk/permissions', ...boundary, handle((_req, org, actor) => bulkFulfillmentOperations.permissions(org, actor)));
  app.get('/api/fulfillment/orders/:orderId/bulk-context', ...boundary, handle(req => registry.read(context.id, staffActorFromRequest(req), { orderId: req.params.orderId })));
  app.post('/api/fulfillment/bulk/preview', ...boundary, handle(req => registry.read(preview.id, staffActorFromRequest(req), req.body)));
  app.post('/api/fulfillment/bulk/execute', ...boundary, handle((req, org, actor) => bulkFulfillmentOperations.execute(org, actor, req.body)));
}
