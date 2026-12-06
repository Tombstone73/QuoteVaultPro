import type { Express, RequestHandler, Response } from 'express';
import { db } from '../db';
import { existingTenantContext } from '../tenantContext';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { aiCapabilities, aiSettings, captureAiSettings, editAiSettings } from '../operations/aiAdministration';

function fail(res: Response, error: unknown) {
  const status = error instanceof StaffOperationError ? error.status : 500;
  return res.status(status).json({ success: false, code: status === 400 ? 'AI_SETTINGS_INVALID' : 'AI_SETTINGS_ERROR',
    message: status === 400 ? 'Invalid AI settings edit.' : 'AI settings request unavailable.' });
}

export function registerAiFoundationRoutes(app: Express, middleware: {
  isAuthenticated: RequestHandler; tenantContext: RequestHandler; requireOrgOwnerAdmin: RequestHandler;
}) {
  const { isAuthenticated, tenantContext, requireOrgOwnerAdmin } = middleware;
  const registry = staffOperationsFor(app);
  for (const operation of [aiCapabilities, aiSettings, editAiSettings]) registry.register(operation);
  for (const [operation, guards] of [[aiCapabilities, []], [aiSettings, [requireOrgOwnerAdmin]]] as const) {
    app.get(operation.transports[0].path, isAuthenticated, tenantContext, ...guards, async (req, res) => {
      try { return res.json({ success: true, data: await registry.read(operation.id, staffActorFromRequest(req), {}) }); }
      catch (error) { return fail(res, error); }
    });
  }
  app.post('/api/ai/settings/input', isAuthenticated, existingTenantContext, requireOrgOwnerAdmin, async (req, res) => {
    try { return res.set('Cache-Control', 'private, no-store').json({ success: true, data: await captureAiSettings(staffActorFromRequest(req), req.body) }); }
    catch (error) { return fail(res, error); }
  });
  app.patch('/api/ai/settings', isAuthenticated, tenantContext, requireOrgOwnerAdmin, async (req, res) => {
    try {
      const actor = staffActorFromRequest(req);
      const input = await captureAiSettings(actor, req.body);
      const data = await db.transaction(tx => registry.execute(editAiSettings.id, actor, input, tx));
      return res.json({ success: true, data });
    } catch (error) { return fail(res, error); }
  });
}
