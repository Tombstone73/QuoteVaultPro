import type { Express, Request, Response } from 'express';
import { z } from 'zod';
import { db } from '../db';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { productTypeOperations as products, numberingOperations as numbers, takeHumanVariables } from '../operations/catalogSettings';
import { capturedVariable, captureVariable, variableFormResult } from '../operations/capturedGlobalVariables';
export { normalizeStartingNumberValue, normalizeGlobalVariableValueForRequest, GlobalVariableValidationError, assertStartingNumberDoesNotMoveBackward } from '../services/catalogNumberValidation';

function respond(fn: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { res.set('Cache-Control','no-store').json(await fn(req)); } catch (error) {
      const e = error as { code?: string; field?: string };
      const status = error instanceof StaffOperationError ? error.status : error instanceof z.ZodError ? 400 : ['23503','23505'].includes(e.code ?? '') ? 409 : 500;
      res.status(status).json({ success: false, code: error instanceof StaffOperationError ? e.code : undefined, field: e.field,
        message: error instanceof StaffOperationError ? error.message : status === 400 ? 'Invalid settings fields' : status === 409 ? 'Entry is in use or already exists' : 'Settings request failed' });
    }
  };
}
export function registerCatalogSettingsRoutes(app: Express, middleware: { isAuthenticated: any; tenantContext: any; isAdmin: any; requireOrgOwnerAdmin: any }) {
  const { isAuthenticated, tenantContext, isAdmin, requireOrgOwnerAdmin } = middleware;
  const registry = staffOperationsFor(app);
  for (const op of [...Object.values(products), ...Object.values(numbers), capturedVariable]) registry.register(op);
  const write = (op: { id: string }, input: (r: Request) => unknown) => respond(req => {
    const actor = staffActorFromRequest(req);
    return db.transaction(tx => registry.execute(op.id, actor, input(req), tx));
  });
  app.get('/api/product-types', isAuthenticated, tenantContext, respond(req => registry.read(products.list.id, staffActorFromRequest(req), {})));
  app.post('/api/product-types', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.create, r => r.body));
  app.patch('/api/product-types/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.update, r => ({ ...r.body, id: r.params.id })));
  app.delete('/api/product-types/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.remove, r => ({ id: r.params.id })));
  app.get('/api/global-variables', isAuthenticated, tenantContext, respond(async req => takeHumanVariables(await registry.read(numbers.list.id, staffActorFromRequest(req), {}) as object)));
  const variableForm = (action: 'create'|'edit'|'delete') => respond(async req => {
    const actor = staffActorFromRequest(req);
    const data = captureVariable(actor,action,req.params.id ? String(req.params.id) : undefined,req.body);
    if (req.get('X-Native-Input-Mode') === 'capture') return { success:true, operation:capturedVariable.id, data };
    return variableFormResult(await db.transaction(tx => registry.execute(capturedVariable.id,actor,data,tx)) as object);
  });
  app.post('/api/global-variables', isAuthenticated, tenantContext, isAdmin, variableForm('create'));
  app.patch('/api/global-variables/:id', isAuthenticated, tenantContext, isAdmin, variableForm('edit'));
  app.delete('/api/global-variables/:id', isAuthenticated, tenantContext, isAdmin, variableForm('delete'));
}
