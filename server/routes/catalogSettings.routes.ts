import type { Express, Request, Response } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { globalVariables, insertGlobalVariableSchema } from '@shared/schema';
import { db } from '../db';
import { staffActorFromRequest, staffOperationsFor, StaffOperationError } from '../operations';
import { productTypeOperations as products, numberingOperations as numbers, isNumberingName, takeHumanVariables } from '../operations/catalogSettings';
export { normalizeStartingNumberValue, normalizeGlobalVariableValueForRequest, GlobalVariableValidationError, assertStartingNumberDoesNotMoveBackward } from '../services/catalogNumberValidation';

const privateInput = insertGlobalVariableSchema.strict();
const metadata = privateInput.pick({ description: true, category: true });
const sharedJob = () => Object.assign(new StaffOperationError(403, 'The shared Job Number sequence is managed by the system allocator.'), { code: 'SHARED_JOB_NUMBER_SEQUENCE_MANAGED' });

function respond(fn: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try { res.json(await fn(req)); } catch (error) {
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
  for (const op of [...Object.values(products), ...Object.values(numbers)]) registry.register(op);
  const write = (op: { id: string }, input: (r: Request) => unknown) => respond(req => {
    const actor = staffActorFromRequest(req);
    return db.transaction(tx => registry.execute(op.id, actor, input(req), tx));
  });
  app.get('/api/product-types', isAuthenticated, tenantContext, respond(req => registry.read(products.list.id, staffActorFromRequest(req), {})));
  app.post('/api/product-types', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.create, r => r.body));
  app.patch('/api/product-types/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.update, r => ({ ...r.body, id: r.params.id })));
  app.delete('/api/product-types/:id', isAuthenticated, tenantContext, requireOrgOwnerAdmin, write(products.remove, r => ({ id: r.params.id })));

  // Custom variable contents are human-only. Never use the unrestricted staff DTO as an operation result.
  app.get('/api/global-variables', isAuthenticated, tenantContext, respond(async req => {
    const actor = staffActorFromRequest(req);
    const numbering = await registry.read(numbers.list.id, actor, {}) as unknown[];
    return takeHumanVariables(numbering);
  }));
  app.post('/api/global-variables', isAuthenticated, tenantContext, isAdmin, respond(async req => {
    const actor = staffActorFromRequest(req);
    if (req.body?.name === 'next_job_number') throw sharedJob();
    if (isNumberingName(req.body?.name)) {
      const { description, category, ...input } = req.body;
      const fields = metadata.parse({ description, category });
      return db.transaction(async tx => {
        const result = await registry.execute(numbers.create.id, actor, input, tx) as { id: string };
        if (description === undefined && category === undefined) return result;
        return (await tx.update(globalVariables).set({ ...fields, category: fields.category || 'numbering' }).where(and(eq(globalVariables.id, result.id), eq(globalVariables.organizationId, actor.organizationId))).returning())[0];
      });
    }
    const input = privateInput.parse(req.body);
    return db.transaction(async tx => (await tx.insert(globalVariables).values({ ...input, organizationId: actor.organizationId }).returning())[0]);
  }));
  const editVariable = (remove: boolean) => respond(async req => {
    const actor = staffActorFromRequest(req);
    const id = String(req.params.id);
    const where = and(eq(globalVariables.organizationId, actor.organizationId), eq(globalVariables.id, id));
    return db.transaction(async tx => {
      const [row] = await tx.select({ name: globalVariables.name }).from(globalVariables).where(where).for('update');
      if (!row) throw new StaffOperationError(404, 'Global variable not found');
      if (row.name === 'next_job_number' || req.body?.name === 'next_job_number') throw sharedJob();
      if (isNumberingName(row.name)) {
        if (!remove && req.body?.name !== undefined && req.body.name !== row.name) throw new StaffOperationError(400, 'Cannot rename numbering variables');
        const { name, description, category, ...fields } = req.body ?? {};
        if (remove) return registry.execute(numbers.remove.id, actor, { id }, tx);
        const privateFields = metadata.parse({ description, category });
        const hasMetadata = description !== undefined || category !== undefined;
        const result = !hasMetadata || Object.keys(fields).length ? await registry.execute(numbers.update.id, actor, { ...fields, id }, tx) : null;
        if (!hasMetadata) return result;
        return (await tx.update(globalVariables).set({ ...privateFields, updatedAt: new Date() }).where(where).returning())[0];
      }
      if (remove) { await tx.delete(globalVariables).where(where); return { message: 'Global variable deleted successfully' }; }
      const changes = privateInput.partial().parse(req.body);
      if (isNumberingName(changes.name)) throw new StaffOperationError(400, 'Cannot rename a custom variable into a managed numbering variable');
      return (await tx.update(globalVariables).set({ ...changes, updatedAt: new Date() }).where(where).returning())[0];
    });
  });
  app.patch('/api/global-variables/:id', isAuthenticated, tenantContext, isAdmin, editVariable(false));
  app.delete('/api/global-variables/:id', isAuthenticated, tenantContext, isAdmin, editVariable(true));
}
