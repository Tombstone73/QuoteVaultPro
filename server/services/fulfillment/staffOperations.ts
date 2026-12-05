import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { orders, pickupHandoffs, pickupTickets, fulfillmentEvents, shipmentItems, shipmentPackages, shipments, upsPackageLabels } from '@shared/schema';
import { canEditFulfillmentHistoryNotes, fulfillmentHistoryNoteSchema, PICKUP_HISTORY_NOTE_UPDATED } from '@shared/fulfillmentHistoryNote';
import { shippingDocumentTypeSchema } from '@shared/shippingDocuments';
import { db } from '../../db';
import { defineStaffProtected, defineStaffRead, type StaffOperationRegistry } from '../../operations';
import { loadOrderTrackingSummaries } from '../shipmentTrackingService';
import { canonicalFulfillmentOperations as fulfillment } from './canonicalFulfillmentOperations';
import { createShipmentSchema, fulfillmentNoteSchema, fulfillmentOrderIdSchema } from './schemas';
import { FulfillmentHttpError } from './types';

const scoped = { available: () => true, authorize: () => {} };
const id = z.string().min(1);
const shipment = z.object({ shipmentId: id }).strict();
const revision = (state: unknown) => createHash('sha256').update(JSON.stringify(state)).digest('hex');

export const detail = defineStaffRead({ ...scoped, id: 'fulfillment.order_detail', description: 'Inspect line readiness, shipments, pickup history, and tracking for an order.',
  transports: [{ method: 'GET', path: '/api/fulfillment/orders/:orderId' }], input: z.object({ orderId: fulfillmentOrderIdSchema }).strict(),
  async read(actor, { orderId }) {
    const data = await fulfillment.getOrderDetail(actor.organizationId, orderId, actor.organizationRole);
    const tracking = await loadOrderTrackingSummaries(actor.organizationId, [orderId]);
    return { ...data, shipmentTracking: tracking.get(orderId) ?? null };
  } });

export const shipmentDetail = defineStaffRead({ ...scoped, id: 'fulfillment.shipment_detail', description: 'Inspect a shipment, packages, allocations, and tracking.', input: shipment,
  transports: [{ method: 'GET', path: '/api/fulfillment/shipments/:shipmentId' }], async read(actor, { shipmentId }) {
    const result = await fulfillment.getShipment(actor.organizationId, shipmentId);
    if (!result) throw new FulfillmentHttpError(404, 'Shipment not found', 'NOT_FOUND');
    return result;
  } });

export const destination = defineStaffRead({ ...scoped, id: 'fulfillment.current_destination', description: 'Inspect the current order destination for a single-order draft shipment.', input: shipment,
  transports: [{ method: 'GET', path: '/api/fulfillment/shipments/:shipmentId/current-order-destination' }],
  read: (actor, { shipmentId }) => fulfillment.getCurrentOrderDestination(actor.organizationId, shipmentId) });

export const documentSource = defineStaffRead({ ...scoped, id: 'fulfillment.shipment_document', description: 'Inspect the shipment document source without printing or sending it.',
  transports: [{ method: 'GET', path: '/api/fulfillment/shipments/:shipmentId/documents/:documentType' }],
  input: shipment.extend({ documentType: shippingDocumentTypeSchema, packageId: id.optional() }),
  read: (actor, input) => fulfillment.getShipmentDocument(actor.organizationId, input.shipmentId, input.documentType, input.packageId) });

export const orderNote = defineStaffProtected({ ...scoped, id: 'fulfillment.append_order_note', description: 'Append an internal fulfillment note to an order.', version: '1',
  effects: ['append_fulfillment_note_event'], input: fulfillmentNoteSchema.extend({ orderId: id }).strict(),
  transports: [{ method: 'POST', path: '/api/fulfillment/orders/:orderId/note' }],
  async preview(actor, { orderId, note }, tx) {
    const query = (tx ?? db).select({ orderNumber: orders.orderNumber, updatedAt: orders.updatedAt }).from(orders)
      .where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, orderId))).limit(1);
    const [row] = await (tx ? query.for('update') : query);
    if (!row) throw new FulfillmentHttpError(404, 'Fulfillment row not found', 'NOT_FOUND');
    return { revision: revision(row), summary: `Append internal note to order ${row.orderNumber}`, details: { orderId, note } };
  }, execute: (actor, { orderId, note }, tx) => fulfillment.inTransaction(tx).addOrderNote(actor.organizationId, orderId, note, actor.userId) });

export const pickupNote = defineStaffProtected({ ...scoped, id: 'fulfillment.edit_pickup_note', description: 'Replace or clear the displayed pickup handoff note, preserving its history.', version: '1',
  available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole), effects: ['append_pickup_note_revision'],
  input: fulfillmentHistoryNoteSchema.extend({ orderId: fulfillmentOrderIdSchema, handoffId: fulfillmentOrderIdSchema }),
  transports: [{ method: 'PUT', path: '/api/fulfillment/orders/:orderId/pickup-handoffs/:handoffId/note' }],
  async preview(actor, { orderId, handoffId, note }, tx) {
    const runner = tx ?? db;
    const query = runner.select({ ticketId: pickupHandoffs.pickupTicketId, note: pickupHandoffs.notes }).from(pickupHandoffs)
      .where(and(eq(pickupHandoffs.organizationId, actor.organizationId), eq(pickupHandoffs.orderId, orderId), eq(pickupHandoffs.id, handoffId))).limit(1);
    const [handoff] = await (tx ? query.for('update') : query);
    if (!handoff) throw new FulfillmentHttpError(404, 'Pickup history record not found', 'NOT_FOUND');
    const [previous] = await runner.select({ id: fulfillmentEvents.id, payload: fulfillmentEvents.payloadJson }).from(fulfillmentEvents)
      .where(and(eq(fulfillmentEvents.organizationId, actor.organizationId), eq(fulfillmentEvents.entityType, 'PICKUP_TICKET'),
        eq(fulfillmentEvents.entityId, handoff.ticketId), eq(fulfillmentEvents.eventType, PICKUP_HISTORY_NOTE_UPDATED),
        sql`${fulfillmentEvents.payloadJson}->>'pickupHandoffId' = ${handoffId}`, sql`${fulfillmentEvents.payloadJson}->>'orderId' = ${orderId}`))
      .orderBy(desc(fulfillmentEvents.createdAt), desc(fulfillmentEvents.id)).limit(1);
    const before = previous?.payload.note ?? handoff.note ?? '';
    return { revision: revision([handoff, previous?.id, before]), summary: 'Update pickup handoff note', details: { orderId, handoffId, before, after: note } };
  }, execute: (actor, { orderId, handoffId, note }, tx) => fulfillment.inTransaction(tx).updatePickupHistoryNote(actor.organizationId, orderId, handoffId, note, actor.userId, actor.organizationRole) });

export const removePackage = defineStaffProtected({ ...scoped, id: 'fulfillment.remove_empty_package', description: 'Remove an empty draft package with no saved carrier label.', version: '1',
  effects: ['delete_draft_package', 'update_shipment_box_count', 'append_shipment_event'], input: shipment.extend({ packageId: id }),
  transports: [{ method: 'DELETE', path: '/api/fulfillment/shipments/:shipmentId/packages/:packageId' }],
  async preview(actor, { shipmentId, packageId }, tx) {
    const org = actor.organizationId, runner = tx ?? db;
    const query = runner.select({ status: shipments.status, updatedAt: shipments.updatedAt, boxCount: shipments.boxCount, package: shipmentPackages }).from(shipments)
      .innerJoin(shipmentPackages, and(eq(shipmentPackages.shipmentId, shipments.id), eq(shipmentPackages.organizationId, org)))
      .where(and(eq(shipments.organizationId, org), eq(shipments.id, shipmentId), eq(shipmentPackages.id, packageId))).limit(1);
    const [target] = await (tx ? query.for('update') : query);
    if (!target || target.status !== 'DRAFT') throw new FulfillmentHttpError(404, 'Draft shipment package not found', 'NOT_FOUND');
    const [allocation] = await runner.select({ id: shipmentItems.id }).from(shipmentItems).where(and(eq(shipmentItems.organizationId, org), eq(shipmentItems.shipmentId, shipmentId), eq(shipmentItems.packageId, packageId))).limit(1);
    if (allocation) throw new FulfillmentHttpError(409, 'Move allocated quantities before removing this package.', 'PACKAGE_HAS_ALLOCATIONS');
    const [label] = await runner.select({ id: upsPackageLabels.id }).from(upsPackageLabels).where(and(eq(upsPackageLabels.organizationId, org), eq(upsPackageLabels.packageId, packageId))).limit(1);
    if (label) throw new FulfillmentHttpError(409, 'This package has saved carrier label history.', 'PACKAGE_HAS_LABEL_HISTORY');
    const { packageReference, weightLbs, dimLengthIn, dimWidthIn, dimHeightIn, notes, manualTrackingCarrier, manualTrackingNumber } = target.package;
    return { revision: revision(target), summary: `Remove empty package ${packageReference}`, details: { shipmentId, packageId, packageReference, weightLbs, dimLengthIn, dimWidthIn, dimHeightIn, notes, manualTrackingCarrier, manualTrackingNumber } };
  }, execute: (actor, { shipmentId, packageId }, tx) => fulfillment.inTransaction(tx).deleteShipmentPackage(actor.organizationId, shipmentId, packageId, actor.userId) });

export const pickupTicket = defineStaffProtected({ ...scoped, id: 'fulfillment.open_pickup_ticket', description: 'Open an existing pickup ticket or create a draft without marking it ready or notifying the customer.', version: '1',
  effects: ['create_draft_pickup_ticket_if_missing'], input: z.object({ orderId: id }).strict(),
  transports: [{ method: 'POST', path: '/api/fulfillment/pickup/:orderId' }],
  async preview(actor, { orderId }, tx) {
    const order = await (tx ? fulfillment.inTransaction(tx) : fulfillment).getEligiblePickupOrder(actor.organizationId, orderId);
    const [existing] = await (tx ?? db).select({ ticketId: pickupTickets.id, status: pickupTickets.status }).from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, actor.organizationId), eq(pickupTickets.orderId, orderId))).limit(1);
    return { revision: revision([order, existing ?? null]), summary: `${existing ? 'Open existing' : 'Create draft'} pickup ticket for order ${order.orderNumber}`,
      details: { orderId, orderNumber: order.orderNumber, existingTicket: existing ?? null, statusAfter: existing?.status ?? 'DRAFT' } };
  }, execute: (actor, { orderId }, tx) => fulfillment.inTransaction(tx).createOrGetPickupTicket(actor.organizationId, orderId, actor.userId) });

export const createDraft = defineStaffProtected({ ...scoped, id: 'fulfillment.create_shipment_draft', description: 'Create a draft shipment with its first package and reserve available ready quantities. Does not ship, purchase a label, or notify anyone.', version: '1',
  effects: ['create_draft_shipment', 'link_orders', 'create_initial_package', 'reserve_reviewed_ready_quantities', 'append_shipment_event'], input: createShipmentSchema.strict(),
  transports: [{ method: 'POST', path: '/api/fulfillment/shipments' }],
  async preview(actor, input, tx) {
    const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewShipmentDraft(actor.organizationId, input);
    return { revision: revision(details), summary: `Create shipment draft for ${details.orderIds.length} order(s) with one package`, details };
  }, execute: (actor, input, tx) => fulfillment.inTransaction(tx).createShipment(actor.organizationId, { ...input, allocateReady: true, actorUserId: actor.userId }) });

export function registerFulfillmentOperations(registry: StaffOperationRegistry) {
  for (const operation of [detail, shipmentDetail, destination, documentSource, orderNote, pickupNote, pickupTicket, removePackage, createDraft]) registry.register(operation);
}
