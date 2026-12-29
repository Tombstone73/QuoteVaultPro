import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { products, productTypes, globalVariables } from '@shared/schema';
import { POSTGRES_INTEGER_MAX } from '@shared/documentNumbering';
import { db } from '../db';
import { storage } from '../storage';
import { normalizeGlobalVariableValueForRequest as checkedValue, assertAboveMaximum } from '../services/catalogNumberValidation';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { tenantProjectionEvidence } from './readEvidence';

export const settingsManager = (a: StaffOperationActor) => ['admin', 'owner'].includes(a.organizationRole ?? '');
export const settingsRevision = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const read = { available: () => true, authorize: () => {} };
const manage = { available: settingsManager, authorize: () => {}, version: '1' };
const empty = z.object({}).strict();
const target = z.object({ id: z.string().min(1).max(128) }).strict();
const product = z.object({ name: z.string().trim().min(1).max(100), description: z.string().max(4000).nullish(), sortOrder: z.number().int().min(-2147483648).max(2147483647).default(0),
  defaultStationKey: z.string().max(40).nullish(), defaultStepKey: z.string().max(40).nullish(), sendToProductionDefault: z.boolean().default(false), requiresPrepressOverride: z.boolean().nullish() }).strict();
const productColumns = { id: productTypes.id, name: productTypes.name, description: productTypes.description, sortOrder: productTypes.sortOrder, defaultStationKey: productTypes.defaultStationKey, defaultStepKey: productTypes.defaultStepKey, sendToProductionDefault: productTypes.sendToProductionDefault, requiresPrepressOverride: productTypes.requiresPrepressOverride };
const whereProduct = (a: StaffOperationActor, id: string) => and(eq(productTypes.organizationId, a.organizationId), eq(productTypes.id, id));
const missing = () => new StaffOperationError(404, 'Settings entry not found');
async function priorProduct(a: StaffOperationActor, id: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select(productColumns).from(productTypes).where(whereProduct(a, id));
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw missing();
  return row;
}

const productPath = '/api/product-types';
export const productTypeOperations = {
  list: defineStaffRead({ ...read, id: 'catalog.product_types', mcpRead: true, description: 'List tenant product types and production routing defaults.', transports: [{ method: 'GET', path: productPath }], input: empty,
    evidence:tenantProjectionEvidence(),
    read: a => db.select(productColumns).from(productTypes).where(eq(productTypes.organizationId, a.organizationId)).orderBy(productTypes.sortOrder, productTypes.name, productTypes.id) }),
  create: defineStaffProtected({ ...manage, id: 'catalog.create_product_type', description: 'Create a product type.', transports: [{ method: 'POST', path: productPath }], input: product, effects: ['Create a catalog product type'],
    preview: (_a, i) => ({ summary: `Create product type: ${i.name}`, revision: 'new', details: { after: i } }),
    execute: async (a, i, tx) => (await tx.insert(productTypes).values({ ...i, organizationId: a.organizationId }).returning(productColumns))[0] }),
  update: defineStaffProtected({ ...manage, id: 'catalog.update_product_type', description: 'Edit product type settings.', transports: [{ method: 'PATCH', path: productPath + '/:id' }], input: product.partial().merge(target).refine(i => Object.keys(i).length > 1), effects: ['Update catalog product type and routing defaults'],
    preview: async (a, i, tx) => { const before = await priorProduct(a, i.id, tx); return { summary: `Edit product type: ${before.name}`, revision: settingsRevision(before), details: { before, after: { ...before, ...i } } }; },
    execute: async (a, { id, ...changes }, tx) => { const [row] = await tx.update(productTypes).set({ ...changes, updatedAt: new Date() }).where(whereProduct(a, id)).returning(productColumns); if (!row) throw missing(); return row; } }),
  remove: defineStaffProtected({ ...manage, id: 'catalog.delete_product_type', description: 'Delete a product type not used by products.', transports: [{ method: 'DELETE', path: productPath + '/:id' }], input: target, effects: ['Remove catalog product type'],
    preview: async (a, i, tx) => { const before = await priorProduct(a, i.id, tx);
      const [used] = await (tx ?? db).select({ id: products.id }).from(products).where(and(eq(products.organizationId, a.organizationId), eq(products.productTypeId, i.id))).limit(1);
      if (used) throw new StaffOperationError(409, 'Cannot delete a product type in use');
      return { summary: `Delete product type: ${before.name}`, revision: settingsRevision(before), details: { before } }; },
    execute: async (a, i, tx) => { const rows = await tx.delete(productTypes).where(whereProduct(a, i.id)).returning({ id: productTypes.id }); if (!rows.length) throw missing(); return { success: true }; } }),
};

const editable = ['next_quote_number','next_order_number','next_invoice_number','next_purchase_order_number','quote_number_prefix','order_number_prefix','invoice_number_prefix','purchase_order_number_prefix'] as const;
const readable = [...editable, 'next_job_number'];
export const isNumberingName = (v: unknown): boolean => typeof v === 'string' && readable.includes(v);
const columns = { id: globalVariables.id, name: globalVariables.name, value: globalVariables.value, isActive: globalVariables.isActive };
type Variable = { id: string; name: string; value: string; isActive: boolean };
export function numberingProjection(row: Variable) {
  if (!isNumberingName(row.name)) return null;
  try { return { id: row.id, name: row.name, value: checkedValue(row.name, row.value), isActive: row.isActive }; }
  catch { return { id: row.id, name: row.name, value: null, isActive: row.isActive }; }
}
// Do not serialize human-only custom configuration into a model observation.
const humanVariables = new WeakMap<object, Awaited<ReturnType<typeof storage.getAllGlobalVariables>>>();
export function takeHumanVariables(result: object) {
  const rows = humanVariables.get(result);
  humanVariables.delete(result);
  return rows ?? [];
}
const value = z.union([z.string().max(32), z.number().int().positive().max(POSTGRES_INTEGER_MAX)]);
const variablePath = '/api/global-variables';
async function beforeVariable(a: StaffOperationActor, id: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select(columns).from(globalVariables).where(and(eq(globalVariables.organizationId, a.organizationId), eq(globalVariables.id, id), inArray(globalVariables.name, [...editable])));
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw missing();
  return row;
}
async function proposedValue(org: string, name: string, input: number | string, tx?: StaffOperationTransaction) {
  const v = checkedValue(name, input);
  const query = name === 'next_quote_number' ? sql`select max(coalesce(number_core,quote_number)) as n from quotes where organization_id=${org}`
    : name === 'next_order_number' ? sql`select max(coalesce(number_core, case when order_number ~ '^[0-9]+$' then order_number::numeric end)) as n from orders where organization_id=${org}`
    : name === 'next_invoice_number' ? sql`select max(coalesce(number_core,invoice_number)) as n from invoices where organization_id=${org}`
    : name === 'next_purchase_order_number' ? sql`select max(nullif(regexp_replace(po_number, '[^0-9]', '', 'g'),'')::numeric) as n from purchase_orders where organization_id=${org}` : null;
  if (query) {
    const max = (await (tx ?? db).execute(query)).rows[0]?.n;
    assertAboveMaximum(v, max);
  }
  return v;
}
export const numberingOperations = {
  list: defineStaffRead({ ...read, id: 'catalog.numbering_variables', mcpRead: true, description: 'List defined document numbering variables. Custom configuration values are private.', transports: [{ method: 'GET', path: variablePath }], input: empty,
    read: async a => {
      const rows = await storage.getAllGlobalVariables(a.organizationId);
      const visible = rows.filter(r => isNumberingName(r.name)).sort((x, y) => x.name.localeCompare(y.name) || x.id.localeCompare(y.id)).map(numberingProjection);
      humanVariables.set(visible, rows);
      return visible;
    } }),
  create: defineStaffProtected({ ...manage, id: 'catalog.create_numbering_variable', description: 'Create a defined document counter or prefix.', transports: [{ method: 'POST', path: variablePath }], input: z.object({ name: z.enum(editable), value, isActive: z.boolean().default(true) }).strict(), effects: ['Create a document numbering variable'],
    preview: async (a, i, tx) => { const [existing] = await (tx ?? db).select({ id: globalVariables.id }).from(globalVariables).where(and(eq(globalVariables.organizationId, a.organizationId), eq(globalVariables.name, i.name))); if (existing) throw new StaffOperationError(409, 'Numbering variable already exists'); return { summary: `Create ${i.name}`, revision: 'new', details: { after: { ...i, value: await proposedValue(a.organizationId, i.name, i.value, tx) } } }; },
    execute: async (a, i, tx) => numberingProjection((await tx.insert(globalVariables).values({ ...i, organizationId: a.organizationId, value: await proposedValue(a.organizationId, i.name, i.value, tx), category: 'numbering' }).returning(columns))[0]) }),
  update: defineStaffProtected({ ...manage, id: 'catalog.update_numbering_variable', description: 'Set a numbering value or its active flag for future documents.', transports: [{ method: 'PATCH', path: variablePath + '/:id' }], input: target.extend({ value: value.optional(), isActive: z.boolean().optional() }).refine(i => i.value !== undefined || i.isActive !== undefined), effects: ['Change document numbering settings'],
    preview: async (a, i, tx) => { const row = await beforeVariable(a, i.id, tx); const before = numberingProjection(row); return { summary: `Set ${row.name}`, revision: settingsRevision(before), details: { before, after: { ...before, ...i, value: i.value === undefined ? before?.value : await proposedValue(a.organizationId, row.name, i.value, tx) } } }; },
    execute: async (a, i, tx) => { const row = await beforeVariable(a, i.id, tx); return numberingProjection((await tx.update(globalVariables).set({ isActive: i.isActive, value: i.value === undefined ? undefined : await proposedValue(a.organizationId, row.name, i.value, tx), updatedAt: new Date() }).where(and(eq(globalVariables.organizationId, a.organizationId), eq(globalVariables.id, i.id))).returning(columns))[0]); } }),
  remove: defineStaffProtected({ ...manage, id: 'catalog.delete_numbering_variable', description: 'Remove a numbering override.', transports: [{ method: 'DELETE', path: variablePath + '/:id' }], input: target, effects: ['Remove numbering override; subsequent allocations use system defaults'],
    preview: async (a, i, tx) => { const row = await beforeVariable(a, i.id, tx); const before = numberingProjection(row); return { summary: `Remove ${row.name}`, revision: settingsRevision(before), details: { before } }; },
    execute: async (a, i, tx) => { await beforeVariable(a, i.id, tx); await tx.delete(globalVariables).where(and(eq(globalVariables.organizationId, a.organizationId), eq(globalVariables.id, i.id))); return { message: 'Global variable deleted successfully' }; } }),
};
