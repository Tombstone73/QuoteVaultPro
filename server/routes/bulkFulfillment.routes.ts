import type { Express, RequestHandler } from 'express';
import { getRequestOrganizationId } from '../tenantContext';
import { bulkFulfillmentOperations, BulkFulfillmentOperations } from '../services/fulfillment/bulkOperations';
import { FulfillmentHttpError } from '../services/fulfillment/types';
import { defineStaffProtected, defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { bulkFulfillmentExecuteSchema, bulkFulfillmentPreviewSchema } from '@shared/bulkFulfillment';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { db } from '../db';
import { canEditFulfillmentHistoryNotes } from '@shared/fulfillmentHistoryNote';
import { z } from 'zod';

export function registerBulkFulfillmentRoutes(app: Express, middleware: { isAuthenticated: RequestHandler; tenantContext: RequestHandler }) {
  const registry = staffOperationsFor(app);
  const permissions = defineStaffRead({ id: 'fulfillment.bulkPermissions', description: 'Check current bulk fulfillment permissions without applying a bulk action.',
    transports: [{ method: 'GET', path: '/api/fulfillment/bulk/permissions' }], input: z.object({}).strict(), available: () => true, authorize: () => {},
    read: a => bulkFulfillmentOperations.permissions(a.organizationId, a.userId) });
  registry.register(permissions);
  const context = defineStaffRead({ id: 'fulfillment.bulk_order_context', description: 'Inspect physical line quantities, delivery sources, and pending quantities for bulk selection.',
    transports: [{ method: 'GET', path: '/api/fulfillment/orders/:orderId/bulk-context' }], input: z.object({ orderId: z.string().min(1) }).strict(),
    available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole), authorize: () => {},
    read: (actor, { orderId }) => bulkFulfillmentOperations.context(actor.organizationId, actor.userId, orderId) });
  const preview = defineStaffRead({ id: 'fulfillment.inspect_bulk_selection', description: 'Check eligibility and skipped lines for a proposed bulk fulfillment selection. Does not execute it.',
    transports: [{ method: 'POST', path: '/api/fulfillment/bulk/preview' }], input: bulkFulfillmentPreviewSchema,
    available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole), authorize: () => {},
    read: (actor, input) => bulkFulfillmentOperations.preview(actor.organizationId, actor.userId, input) });
  registry.register(context); registry.register(preview);
  const bulk = defineStaffProtected({ id: 'fulfillment.execute_bulk', version: '1', description: 'Apply the reviewed bulk fulfillment decision to eligible units and record each success, failure or skip.',
    input: bulkFulfillmentExecuteSchema, available: a => canEditFulfillmentHistoryNotes(a.organizationRole), authorize: (a,i) => { if (i.action === 'legacy' && (!i.legacyConfirmed || !['owner','admin'].includes(a.organizationRole ?? ''))) throw new FulfillmentHttpError(403,'Explicit administrative confirmation required.','LEGACY_CONFIRMATION_REQUIRED'); },
    transports: [{ method:'POST',path:'/api/fulfillment/bulk/execute' }], effects: ['apply_selected_fulfillment_action_per_eligible_unit', 'persist_per_unit_results', 'publish_successful_units_after_commit'],
    async preview(a,input,tx) { const plan = await (tx ? BulkFulfillmentOperations.inTransaction(tx) : bulkFulfillmentOperations).preview(a.organizationId,a.userId,{ action:input.action, selection:input.selection });
      if (!plan.units.length || plan.previewToken !== input.previewToken) throw new FulfillmentHttpError(409,'Refresh the bulk selection before confirmation.','BULK_PREVIEW_STALE');
      return { revision:plan.previewToken, summary:`${input.action}: ${plan.eligibleCount} eligible, ${plan.skippedCount} skipped`, details:{ ...plan, reason:input.reason, effectivePickupDate:input.effectivePickupDate ?? null } }; },
    execute:(a,input,tx) => BulkFulfillmentOperations.inTransaction(tx).execute(a.organizationId,a.userId,input) });
  registry.register(bulk);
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
  app.get('/api/fulfillment/bulk/permissions', ...boundary, handle(req => registry.read(permissions.id, staffActorFromRequest(req), {})));
  app.get('/api/fulfillment/orders/:orderId/bulk-context', ...boundary, handle(req => registry.read(context.id, staffActorFromRequest(req), { orderId: req.params.orderId })));
  app.post('/api/fulfillment/bulk/preview', ...boundary, handle(req => registry.read(preview.id, staffActorFromRequest(req), req.body)));
  app.post('/api/fulfillment/bulk/execute', ...boundary, handle(req => withOperationalEventScope(() => db.transaction(tx => registry.execute(bulk.id,staffActorFromRequest(req),req.body,tx)), { origin:'staff' })));
}
