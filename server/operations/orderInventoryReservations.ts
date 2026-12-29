import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getInventoryReservationsGate, resolveInventoryPolicyFromOrgPreferences } from '@shared/inventoryPolicy';
import { materials, orders, organizations } from '@shared/schema';
import { convertReservationInputToBaseQty } from '@shared/uomConversions';
import { db } from '../db';
import {
  addQty6dp,
  createManualReservation,
  deleteManualReservation,
  getManualReservationById,
  listManualReservationsForOrder,
  normalizeQty6dp,
} from '../lib/manualInventoryReservationsRepo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationTransaction } from './index';
import { canAdministerInventory, inventoryReviewRevision } from './inventory';

export const reservationOrderInput = z.object({ orderId: z.string().min(1) }).strict();

export async function loadInventoryPolicyForOrg(organizationId: string, executor: typeof db | StaffOperationTransaction = db) {
  const [org] = await executor.select({ settings: organizations.settings }).from(organizations)
    .where(eq(organizations.id, organizationId)).limit(1);
  return resolveInventoryPolicyFromOrgPreferences(org?.settings?.preferences);
}

export async function reservationEnabled({ organizationId }: { organizationId: string }, tx?: StaffOperationTransaction) {
  return getInventoryReservationsGate(await loadInventoryPolicyForOrg(organizationId, tx)).allowed;
}

export async function reservationOrderExists(organizationId: string, orderId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ id: orders.id }).from(orders)
    .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
  // Reviewed execution and native writes serialize on the same Order row.
  const [order] = await (tx ? query.for('update') : query);
  return order !== undefined;
}

export async function requireReservationOrder(
  { organizationId }: { organizationId: string },
  { orderId }: { orderId: string },
  tx?: StaffOperationTransaction,
) {
  if (!await reservationOrderExists(organizationId, orderId, tx)) throw new StaffOperationError(404, 'Order not found');
}

export const manualReservations = defineStaffRead({
  id: 'inventory.manualReservations', mcpRead: true,
  description: 'List manual reservations for an order',
  transports: [{ method: 'GET', path: '/api/orders/:orderId/manual-reservations' }],
  input: reservationOrderInput,
  available: reservationEnabled,
  authorize: requireReservationOrder,
  read: ({ organizationId }, input) => listManualReservationsForOrder(db, { organizationId, ...input }),
});

const manualInput = reservationOrderInput.extend({
  materialId: z.string().min(1),
  quantity: z.coerce.number().finite().positive(),
  inputUom: z.string().trim().min(1).optional(),
});

async function prepareManualReservation(organizationId: string, input: z.infer<typeof manualInput>, tx?: StaffOperationTransaction) {
  const executor = tx ?? db;
  const { orderId } = input;
  const [order] = await executor
    .select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
    .from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);

  if (!order) throw new StaffOperationError(404, 'Order not found');
  if (String(order.state || '') === 'canceled' || String(order.status || '') === 'canceled' || order.canceledAt) {
    throw new StaffOperationError(409, 'Cannot reserve inventory for a canceled order.');
  }

  const [material] = await executor.select({
    id: materials.id,
    sku: materials.sku,
    materialForm: materials.materialForm,
    inventoryUnit: materials.inventoryUnit,
    consumptionUnit: materials.consumptionUnit,
    width: materials.width,
    rollLengthFt: materials.rollLengthFt,
    edgeWasteInPerSide: materials.edgeWasteInPerSide,
    leadWasteFt: materials.leadWasteFt,
    tailWasteFt: materials.tailWasteFt,
  }).from(materials).where(and(eq(materials.organizationId, organizationId), eq(materials.id, input.materialId))).limit(1);

  if (!material) throw new StaffOperationError(404, 'Material not found');

  const conversion = convertReservationInputToBaseQty({
    material,
    inputUom: input.inputUom ?? String(material.consumptionUnit),
    inputQuantity: input.quantity,
  });
  if (!conversion.ok) throw new StaffOperationError(400, conversion.message);

  const rows = await listManualReservationsForOrder(executor, { organizationId, orderId });
  const matching = rows.filter(row => row.status === 'RESERVED' && row.sourceKey === material.sku && row.uom === conversion.baseUom);
  if (matching.length > 1) throw new StaffOperationError(409, 'Ambiguous active manual reservation; reconcile existing rows first');
  return {
    material,
    conversion,
    before: matching[0]?.qty ?? '0.000000',
    reservationId: matching[0]?.id ?? null,
    after: addQty6dp(matching[0]?.qty ?? 0, normalizeQty6dp(conversion.convertedQty)),
    policy: await loadInventoryPolicyForOrg(organizationId, executor),
  };
}

export const reserveManualInventory = defineStaffProtected({
  id: 'inventory.reserveManual',
  description: 'Add or extend a manual material reservation in base units',
  transports: [{ method: 'POST', path: '/api/orders/:orderId/manual-reservations' }],
  input: manualInput,
  available: (actor, tx) => canAdministerInventory(actor) && reservationEnabled(actor, tx),
  authorize: requireReservationOrder,
  version: '1',
  effects: ['Insert or increment the reviewed manual reservation; no on-hand stock change'],
  async preview({ organizationId }, input, tx) {
    const details = await prepareManualReservation(organizationId, input, tx);
    return {
      revision: inventoryReviewRevision(details),
      summary: `Reserve ${details.after} ${details.conversion.baseUom} total for ${details.material.sku}`,
      details,
    };
  },
  async execute({ organizationId, userId: createdByUserId }, input, tx) {
    const { orderId } = input;
    const { material, conversion } = await prepareManualReservation(organizationId, input, tx);
    const created = await createManualReservation(tx, {
      organizationId,
      orderId,
      sourceKey: String(material.sku),
      uom: String(conversion.baseUom),
      qty: conversion.convertedQty,
      createdByUserId,
    });
    const hydrated = await getManualReservationById(tx, {
      organizationId,
      orderId,
      reservationId: String(created.id),
    });
    return hydrated ?? created;
  },
});

export const deleteManualInventoryReservation = defineStaffProtected({
  id: 'inventory.deleteManual',
  description: 'Delete one manual reservation',
  transports: [{ method: 'DELETE', path: '/api/orders/:orderId/manual-reservations/:reservationId' }],
  input: reservationOrderInput.extend({ reservationId: z.string().min(1) }),
  available: (actor, tx) => canAdministerInventory(actor) && reservationEnabled(actor, tx),
  authorize: requireReservationOrder,
  version: '1',
  effects: ['Delete only this manual reservation; no stock adjustment'],
  async preview({ organizationId }, input, tx) {
    const row = await getManualReservationById(tx ?? db, { organizationId, ...input });
    if (!row) throw new StaffOperationError(404, 'Manual reservation not found');
    const { id, orderId, sourceKey, status, uom, qty } = row;
    const details = { id, orderId, sourceKey, status, uom, qty };
    return {
      revision: inventoryReviewRevision([row.updatedAt, details]),
      summary: `Delete manual reservation of ${qty} ${uom} for ${sourceKey}`,
      details,
    };
  },
  async execute({ organizationId }, input, tx) {
    const count = await deleteManualReservation(tx, { organizationId, ...input });
    if (!count) throw new StaffOperationError(404, 'Manual reservation not found');
    return count;
  },
});
