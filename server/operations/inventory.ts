import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { materials, materialReorderRequests, vendors, insertMaterialReorderRequestSchema, orderMaterialUsage, orders } from '@shared/schema';
import { materialReorderRequestStatusValues } from '@shared/materialInventory';
import { createHash } from 'node:crypto';
import { jobs, productionRuns, orderLineItems, materialImportRows, materialProductLinks, materialVariantValues, purchaseOrderLineItems, inventoryAdjustments } from '@shared/schema';
import { db } from '../db';
import { InventoryRepository, quantityDeltaToString } from '../storage/inventory.repo';
import { buildManualInventoryAdjustment, transitionMaterialReorderRequest } from '../services/materialInventoryLogic';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationRegistry, type StaffOperationActor, type StaffOperationTransaction } from './index';

const id = z.string().min(1);
export function toPublicMaterial(material: any) {
  const { unitOfMeasure, sellPriceUnit, wholesalePriceUnit, wholesaleBaseRate, wholesaleMinCharge, retailBaseRate, retailMinCharge, ...publicMaterial } = material;
  return publicMaterial;
}
export function buildMaterialLinkWarning(ignoredProductIds: string[]) {
    if (ignoredProductIds.length === 0) return null;
    return {
        code: "MATERIAL_PRODUCT_LINKS_IGNORED",
        message: "Some linked products were inactive, invalid, or unavailable in this organization.",
        productIds: ignoredProductIds,
    };
}

export const materialReorderReceiveSchema = z.object({ receivedQuantity: z.coerce.number().positive(), notes: z.string().trim().optional() });
const materialTarget = z.object({ materialId: id }).strict();
export const canAdministerInventory = (actor: Pick<StaffOperationActor, 'organizationRole'>) =>
  actor.organizationRole === 'admin' || actor.organizationRole === 'owner';

export function inventoryReviewRevision(value: unknown) {
  const ordered = JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
  return createHash('sha256').update(ordered).digest('hex');
}
const materialReceipt = async (a: StaffOperationActor, i: { materialId: string }, tx?: StaffOperationTransaction) => {
  if (!await new InventoryRepository(tx ?? db).getMaterialById(a.organizationId, i.materialId)) throw new StaffOperationError(404, 'Material not found');
};
const adjustment = materialTarget.extend({
  adjustmentMode: z.enum(['set_quantity', 'add_quantity', 'subtract_quantity']), quantity: z.number().finite().nonnegative(),
  reason: z.enum(['damage', 'miscount', 'scrap', 'correction', 'received_outside_reorder', 'other']),
  otherReason: z.string().trim().optional(), notes: z.string().trim().optional(),
}).refine(v => v.adjustmentMode === 'set_quantity' || v.quantity > 0, 'Quantity must be greater than zero')
  .refine(v => v.reason !== 'other' || !!v.otherReason, 'Other reason is required');

async function adjustmentState(actor: StaffOperationActor, input: z.infer<typeof adjustment>, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select().from(materials).where(and(eq(materials.organizationId, actor.organizationId), eq(materials.id, input.materialId)));
  const [material] = await (tx ? query.for('update') : query);
  if (!material) throw new StaffOperationError(404, 'Material not found');
  if (!material.materialForm || !material.inventoryUnit || !material.consumptionUnit) throw new StaffOperationError(400, 'Material requires a form, inventory unit, and consumption unit before inventory can be changed.');
  const currentQuantity = Number(material.stockQuantity || 0);
  try { return { material, movement: buildManualInventoryAdjustment({ ...input, currentQuantity }) }; }
  catch (e) { if (e instanceof Error && e.message === 'Adjustment would make stock negative') throw new StaffOperationError(400, e.message); throw e; }
}

export function registerInventoryOperations(registry: StaffOperationRegistry) {
  const inventory = new InventoryRepository();
  registry.register(defineStaffProtected({ id: 'materials.delete', description: 'Permanently delete a material and its dependent inventory history', transports: [{ method: 'DELETE', path: '/api/materials/:id' }], input: materialTarget,
    available: canAdministerInventory, authorize: () => {}, version: '1', effects: ['Remove the material and its remaining stock, variant values, product links, reorder requests, ledger and usage history', 'Clear material references on affected order lines, jobs, production runs, purchase lines and staged import rows'],
    async preview({ organizationId }, { materialId }, tx) {
      const executor = tx ?? db, q = executor.select().from(materials).where(and(eq(materials.id, materialId), eq(materials.organizationId, organizationId)));
      const [material] = await (tx ? q.for('update') : q);
      if (!material) return { revision: 'absent', summary: 'No matching material to delete', details: { materialId, deleted: false } };
      // Dependencies below mirror the schema's cascade / SET NULL references.
      // Hash row identities and contents, but never return dependent business records.
      const deps = {
        orderLines: await executor.select({ id: orderLineItems.id }).from(orderLineItems).where(eq(orderLineItems.materialId, materialId)).orderBy(orderLineItems.id),
        jobs: await executor.select({ id: jobs.id }).from(jobs).where(eq(jobs.materialId, materialId)).orderBy(jobs.id),
        productionRuns: await executor.select({ id: productionRuns.id }).from(productionRuns).where(eq(productionRuns.materialId, materialId)).orderBy(productionRuns.id),
        purchaseLines: await executor.select({ id: purchaseOrderLineItems.id }).from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.materialId, materialId)).orderBy(purchaseOrderLineItems.id),
        importRows: await executor.select({ id: materialImportRows.id }).from(materialImportRows).where(eq(materialImportRows.existingMaterialId, materialId)).orderBy(materialImportRows.id),
        links: await executor.select().from(materialProductLinks).where(eq(materialProductLinks.materialId, materialId)).orderBy(materialProductLinks.id),
        variants: await executor.select().from(materialVariantValues).where(eq(materialVariantValues.materialId, materialId)).orderBy(materialVariantValues.id),
        requests: await executor.select().from(materialReorderRequests).where(eq(materialReorderRequests.materialId, materialId)).orderBy(materialReorderRequests.id),
        adjustments: await executor.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, materialId)).orderBy(inventoryAdjustments.id),
        usage: await executor.select().from(orderMaterialUsage).where(eq(orderMaterialUsage.materialId, materialId)).orderBy(orderMaterialUsage.id),
      };
      return { revision: createHash('sha256').update(JSON.stringify([material, deps])).digest('hex'), summary: `Permanently delete ${material.name} (${material.stockQuantity} ${material.inventoryUnit} remaining)`, details: { materialId, sku: material.sku, stock: material.stockQuantity, cost: material.costPerUnit, counts: Object.fromEntries(Object.entries(deps).map(([k, v]) => [k, v.length])) } };
    }, async execute({ organizationId }, { materialId }, tx) { await new InventoryRepository(tx).deleteMaterial(organizationId, materialId); return { success: true }; } }));
  async function usage(organizationId: string, target: { materialId: string } | { orderId: string }) {
      const rows = await db.select({ usage: orderMaterialUsage }).from(orderMaterialUsage)
        .innerJoin(materials, and(eq(materials.id, orderMaterialUsage.materialId), eq(materials.organizationId, organizationId)))
        .innerJoin(orders, and(eq(orders.id, orderMaterialUsage.orderId), eq(orders.organizationId, organizationId)))
        .where('materialId' in target ? eq(orderMaterialUsage.materialId, target.materialId) : eq(orderMaterialUsage.orderId, target.orderId)).orderBy(orderMaterialUsage.createdAt);
      return rows.map(r => r.usage);
  }
  registry.register(defineStaffRead({ id: 'inventory.materialUsage', mcpRead: true, description: 'Read material usage on organization orders', transports: [{ method: 'GET', path: '/api/materials/:id/usage' }],
    input: materialTarget, available: () => true, authorize: () => {}, read: (a, i) => usage(a.organizationId, i) }));
  registry.register(defineStaffRead({ id: 'inventory.orderUsage', mcpRead: true, description: 'Read materials used on an organization order', transports: [{ method: 'GET', path: '/api/orders/:id/material-usage' }],
    input: z.object({ orderId: id }).strict(), available: () => true, authorize: () => {}, read: (a, i) => usage(a.organizationId, i) }));
  registry.register(defineStaffRead({ id: 'inventory.lowStock', mcpRead: true, description: 'List low-stock material alerts', transports: [{ method: 'GET', path: '/api/materials/low-stock' }],
    input: z.object({}).strict(), available: () => true, authorize: () => {}, read: async actor => (await inventory.getMaterialLowStockAlerts(actor.organizationId)).map(toPublicMaterial) }));
  registry.register(defineStaffRead({ id: 'inventory.reorders', mcpRead: true, description: 'List material reorder requests', transports: [{ method: 'GET', path: '/api/material-reorder-requests' }],
    input: z.object({}).strict(), available: () => true, authorize: () => {}, read: actor => inventory.listMaterialReorderRequests(actor.organizationId) }));
  registry.register(defineStaffRead({ id: 'inventory.adjustments', mcpRead: true, description: 'Read the movement history for a material', transports: [{ method: 'GET', path: '/api/materials/:id/adjustments' }],
    input: materialTarget, available: () => true, authorize: () => {}, read: (actor, i) => inventory.getInventoryAdjustments(actor.organizationId, i.materialId) }));
  registry.register(defineStaffProtected({ id: 'inventory.adjust', description: 'Adjust the on-hand quantity of a material', transports: [{ method: 'POST', path: '/api/materials/:id/adjust' }],
    version: '1', effects: ['Update material stock quantity', 'Record inventory movement with actor and reason'], input: adjustment, available: canAdministerInventory,
    authorize: materialReceipt, async preview(actor, i, tx) {
      const { material, movement } = await adjustmentState(actor, i, tx);
      const after = Number(quantityDeltaToString(movement.quantityAfter));
      return { revision: JSON.stringify([material.id, material.updatedAt, material.stockQuantity]), summary: `Adjust ${material.name} from ${movement.quantityBefore} to ${after} ${material.inventoryUnit}`,
        details: { materialId: material.id, name: material.name, unit: material.inventoryUnit, ...movement, quantityAfter: after, recordedDelta: quantityDeltaToString(movement.quantityDelta) } };
    }, async execute(actor, i, tx) {
      const { movement } = await adjustmentState(actor, i, tx);
      return new InventoryRepository(tx).adjustInventory(actor.organizationId, i.materialId, movement.detailType, movement.quantityDelta, actor.userId, movement.reason, undefined, { notes: movement.notes, movementType: movement.movementType });
    },
  }));
  const reorder = insertMaterialReorderRequestSchema.strict();
  const reorderState = async (actor: StaffOperationActor, i: z.infer<typeof reorder>, tx?: StaffOperationTransaction) => {
    const executor = tx ?? db;
    const query = executor.select().from(materials).where(and(eq(materials.organizationId, actor.organizationId), eq(materials.id, i.materialId)));
    const [material] = await (tx ? query.for('update') : query);
    if (!material) throw new StaffOperationError(404, 'Material not found');
    if (!material.isActive) throw new StaffOperationError(400, 'Cannot create reorder request for an inactive material');
    if (await new InventoryRepository(executor).getOpenReorderRequestForMaterial(actor.organizationId, material.id)) throw new StaffOperationError(409, 'Open reorder request already exists for this material');
    const vendorQuery = executor.select({ name: vendors.name }).from(vendors).where(and(eq(vendors.organizationId, actor.organizationId), eq(vendors.id, i.vendorId ?? '')));
    const [vendor] = i.vendorId ? await (tx ? vendorQuery.for('share') : vendorQuery) : [];
    if (i.vendorId && !vendor) throw new StaffOperationError(400, 'Vendor not found');
    return { material, vendor };
  };
  registry.register(defineStaffProtected({ id: 'inventory.requestReorder', description: 'Create a material reorder request', transports: [{ method: 'POST', path: '/api/materials/:id/reorder-requests' }],
    version: '1', effects: ['Create requested reorder with quantity, vendor, stock snapshot and requesting staff'], input: reorder, available: canAdministerInventory,
    authorizeReceipt: materialReceipt, authorize: async (a, i, tx) => { await reorderState(a, i, tx); }, async preview(a, i, tx) {
      const { material, vendor } = await reorderState(a, i, tx);
      const requestedQuantity = quantityDeltaToString(i.requestedQuantity);
      return { revision: JSON.stringify([material.id, material.updatedAt, material.stockQuantity, vendor?.name]), summary: `Request ${requestedQuantity} ${material.inventoryUnit} of ${material.name}`,
        details: { ...i, requestedQuantity, materialName: material.name, currentStock: material.stockQuantity, vendorName: vendor?.name ?? null } };
    }, execute(a, i, tx) { return new InventoryRepository(tx).createMaterialReorderRequest(a.organizationId, { ...i, requestedByUserId: a.userId }); },
  }));
  const receive = materialReorderReceiveSchema.extend({ requestId: id }).strict();
  const receiptRequest = async (actor: StaffOperationActor, { requestId }: { requestId: string }, tx?: StaffOperationTransaction) => {
    const q = (tx ?? db).select().from(materialReorderRequests).where(and(eq(materialReorderRequests.organizationId, actor.organizationId), eq(materialReorderRequests.id, requestId)));
    const [request] = await (tx ? q.for('update') : q);
    if (!request) throw new StaffOperationError(404, 'Reorder request not found');
    return request;
  };
  registry.register(defineStaffProtected({ id: 'inventory.receiveReorder', description: 'Receive stock against a material reorder request, not a purchase order',
    transports: [{ method: 'POST', path: '/api/material-reorder-requests/:id/receive' }], input: receive, available: canAdministerInventory, version: '1',
    effects: ['Mark the reorder request received with quantity, notes, staff and time', 'Update material stock and record one linked reorder receipt movement; no purchase order or payment changes'],
    authorize: async (a, i, tx) => { await receiptRequest(a, i, tx); }, authorizeReceipt: async (a, i, tx) => { await receiptRequest(a, i, tx); },
    async preview(a, i, tx) {
      const request = await receiptRequest(a, i, tx);
      try { transitionMaterialReorderRequest({ currentStatus: z.enum(materialReorderRequestStatusValues).parse(request.status), action: 'receive' }); }
      catch (e) { throw new StaffOperationError(400, (e as Error).message); }
      const q = (tx ?? db).select().from(materials).where(and(eq(materials.id, request.materialId), eq(materials.organizationId, a.organizationId)));
      const [material] = await (tx ? q.for('update') : q);
      if (!material) throw new StaffOperationError(404, 'Material not found');
      if (!material.materialForm || !material.inventoryUnit || !material.consumptionUnit) throw new StaffOperationError(400, 'Material requires a form, inventory unit, and consumption unit before inventory can be changed.');
      const stockAfter = quantityDeltaToString(Number(material.stockQuantity || 0) + i.receivedQuantity);
      const receivedQuantity = quantityDeltaToString(i.receivedQuantity);
      return { revision: createHash('sha256').update(JSON.stringify([request, material])).digest('hex'), summary: `Receive ${receivedQuantity} ${material.inventoryUnit} of ${material.name}; stock changes from ${material.stockQuantity} to ${stockAfter}`,
        details: { requestId: request.id, status: request.status, nextStatus: 'received', requestedQuantity: request.requestedQuantity, receivedQuantity, notes: i.notes || request.notes, movementNotes: i.notes || null,
          materialId: material.id, name: material.name, unit: material.inventoryUnit, stockBefore: material.stockQuantity, stockAfter } };
    }, execute(a, i, tx) { return new InventoryRepository(tx).receiveMaterialReorderRequest(a.organizationId, i.requestId, i.receivedQuantity, a.userId, i.notes); },
  }));
  for (const action of ['mark_ordered', 'cancel'] as const) {
    const ordered = action === 'mark_ordered';
    const state = async (actor: StaffOperationActor, requestId: string, tx?: StaffOperationTransaction) => {
      const query = (tx ?? db).select().from(materialReorderRequests).where(and(eq(materialReorderRequests.organizationId, actor.organizationId), eq(materialReorderRequests.id, requestId)));
      const [request] = await (tx ? query.for('update') : query);
      if (!request) throw new StaffOperationError(404, 'Reorder request not found');
      try { return { request, nextStatus: transitionMaterialReorderRequest({ currentStatus: z.enum(materialReorderRequestStatusValues).parse(request.status), action }) }; }
      catch (e) { throw new StaffOperationError(400, (e as Error).message); }
    };
    registry.register(defineStaffProtected({ id: ordered ? 'inventory.markOrdered' : 'inventory.cancelReorder', description: ordered ? 'Mark a material reorder request ordered' : 'Cancel a material reorder request',
      transports: [{ method: 'POST', path: `/api/material-reorder-requests/:id/${ordered ? 'mark-ordered' : 'cancel'}` }], input: z.object({ requestId: id }).strict(),
      version: '1', effects: [ordered ? 'Mark request ordered and record ordering staff and time' : 'Cancel request and record cancelling staff and time'], available: canAdministerInventory,
      async authorizeReceipt(a, i, tx) { if (!await new InventoryRepository(tx ?? db).getMaterialReorderRequestById(a.organizationId, i.requestId)) throw new StaffOperationError(404, 'Reorder request not found'); },
      authorize: async (a, i, tx) => { await state(a, i.requestId, tx); }, async preview(a, i, tx) {
        const { request, nextStatus } = await state(a, i.requestId, tx);
        return { revision: JSON.stringify([request.id, request.status, request.updatedAt]), summary: `Change reorder request from ${request.status} to ${nextStatus}`,
          details: { requestId: request.id, materialId: request.materialId, requestedQuantity: request.requestedQuantity, status: request.status, nextStatus } };
      }, execute(a, i, tx) { const repo = new InventoryRepository(tx); return ordered ? repo.markMaterialReorderRequestOrdered(a.organizationId, i.requestId, a.userId) : repo.cancelMaterialReorderRequest(a.organizationId, i.requestId, a.userId); },
    }));
  }
}
