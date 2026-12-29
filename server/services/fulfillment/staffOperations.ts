import { createHash } from 'node:crypto';
import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { orders, pickupHandoffs, pickupTickets, fulfillmentEvents, shipmentItems, shipmentPackages, shipments, upsPackageLabels } from '@shared/schema';
import { canEditFulfillmentHistoryNotes, fulfillmentHistoryNoteSchema, PICKUP_HISTORY_NOTE_UPDATED } from '@shared/fulfillmentHistoryNote';
import { shippingDocumentTypeSchema } from '@shared/shippingDocuments';
import { trackingCarriers } from '@shared/shipmentTracking';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { db } from '../../db';
import { defineStaffProtected, defineStaffRead, type StaffOperationRegistry } from '../../operations';
import { loadOrderTrackingSummaries } from '../shipmentTrackingService';
import { canonicalFulfillmentOperations as fulfillment } from './canonicalFulfillmentOperations';
import { createShipmentSchema, fulfillmentNoteSchema, fulfillmentOrderIdSchema, listQueueQuerySchema, fulfillmentReadyQuantityAdjustmentHttpSchema } from './schemas';
import { FulfillmentHttpError } from './types';
import { recordFulfillmentCompletion } from './completion';
import { terminalFulfillmentReversalSchema, pickupHandoffSchema, patchShipmentSchema } from './schemas';
import { administrativeReopenSchema } from '@shared/administrativeFulfillment';
import { pickupDetailsSchema } from './schemas';
import { FulfillmentDashboardRepo } from './repository';
import { getShipmentCustomerAddressTarget, saveShipmentDestinationToCustomer } from './customerAddress';
import { saveShipmentCustomerAddressSchema } from '@shared/fulfillmentCustomerAddress';
import { customers, invoices, orderLineItems, organizations, shipmentOrders } from '@shared/schema';
import { BillingInvoiceAutomationService } from '../billingInvoiceAutomation';
import { pickupReadySchema } from './schemas';
import { readRepackEvidence, readRepackLink } from './shipmentRepackEvidence';
import { fulfillmentProductionOverrideSchema } from '@shared/fulfillmentProductionOverride';
import { fulfillmentProductionCompletionSchema } from './schemas';
import { completeProductionFromFulfillment, completeSelectedProductionFromFulfillment, previewFulfillmentProductionOverride } from './productionCompletion';

const scoped = { available: () => true, authorize: () => {} };
const id = z.string().min(1);
const shipment = z.object({ shipmentId: id }).strict();
const revision = (state: unknown) => createHash('sha256').update(JSON.stringify(state)).digest('hex');

export const detail = defineStaffRead({ ...scoped, id: 'fulfillment.order_detail', mcpRead: true, description: 'Inspect line readiness, shipments, pickup history, and tracking for an order.',
  transports: [{ method: 'GET', path: '/api/fulfillment/orders/:orderId' }], input: z.object({ orderId: fulfillmentOrderIdSchema }).strict(),
  async read(actor, { orderId }) {
    const data = await fulfillment.getOrderDetail(actor.organizationId, orderId, actor.organizationRole);
    const tracking = await loadOrderTrackingSummaries(actor.organizationId, [orderId], db, true);
    return { ...data, shipmentTracking: tracking.get(orderId) ?? null };
  } });

export const shipmentDetail = defineStaffRead({ ...scoped, id: 'fulfillment.shipment_detail', mcpRead: true, description: 'Inspect saved shipment packages, allocations, and tracking. This cannot see pending browser edits.', input: shipment,
  projectForDispatch: (_actor, result) => ({ ...(result as NonNullable<Awaited<ReturnType<typeof fulfillment.getShipment>>>),
    dataSource: 'Saved shipment. This read cannot see pending browser edits.' }),
  transports: [{ method: 'GET', path: '/api/fulfillment/shipments/:shipmentId' }], async read(actor, { shipmentId }) {
    const result = await fulfillment.getShipment(actor.organizationId, shipmentId);
    if (!result) throw new FulfillmentHttpError(404, 'Shipment not found', 'NOT_FOUND');
    return result;
  } });

export const destination = defineStaffRead({ ...scoped, id: 'fulfillment.current_destination', mcpRead: true, description: 'Inspect the current order destination for a single-order draft shipment.', input: shipment,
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
  }, execute: (actor, input, tx) => fulfillment.inTransaction(tx).createShipment(actor.organizationId, { ...input, initializePackage: true, actorUserId: actor.userId }) });

export function registerFulfillmentOperations(registry: StaffOperationRegistry) {
  for (const op of [billingReconcile,readyByOrder,readyByTicket,repack,productionOptions, productionOverride, completeProduction, methodChange, pickupCorrection, customerTarget, customerAddress]) registry.register(op);
  for (const operation of [reopen, voidDraft, repackAvailability, addBox, packing, handoff, reverseShipment, reverseHandoff, delivery, completedArchive, readiness, checklist, tracking, dispatch, queue, archivePickup, detail, shipmentDetail, destination, documentSource, orderNote, pickupNote, pickupTicket, removePackage, createDraft]) registry.register(operation);
}

export const queue = defineStaffRead({ ...scoped, id: 'fulfillment.queue', mcpRead: true, description: 'Inspect the shipping and pickup work queue without recording retention events.',
  transports: [{ method: 'GET', path: '/api/fulfillment/queue' }],
  input: listQueueQuerySchema.extend({ showArchived: z.boolean().default(false), overdueOnly: z.boolean().default(false) }).strict(),
  async read(actor, filters) { const { rows, total } = await fulfillment.listQueue(actor.organizationId, filters); return { rows, total }; } });

export const dispatch = defineStaffProtected({ ...scoped, id: 'fulfillment.dispatch_shipment', version: '1', description: 'Record the physical dispatch of saved package allocations; do not buy, void, or send a carrier label.',
  input: shipment, transports: [{ method: 'POST', path: '/api/fulfillment/shipments/:shipmentId/mark-shipped' }],
  effects: ['mark_shipped_and_capture_document', 'consume_physical_readiness_and_tracked_stock', 'reconcile_order_completion', 'append_shipment_and_checklist_events', 'post_commit_billing_and_closure_for_nonreplacement_orders'],
  async preview(actor, { shipmentId }, tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewDispatch(actor.organizationId, shipmentId);
    return { summary: 'Dispatch the reviewed shipment packages and quantities', details, revision: revision(details) }; },
  execute: (actor, { shipmentId }, tx) => fulfillment.inTransaction(tx).markShipmentShipped(actor.organizationId, shipmentId, actor.userId) });

export const trackingInput = z.object({ expectedUpdatedAt: z.string().datetime({ offset: true }), clientRequestId: z.string().uuid(),
  packages: z.array(z.object({ packageId: id, carrier: z.enum(trackingCarriers).nullable(), trackingNumber: z.string().trim().min(1).max(160).nullable() }).strict()).min(1) }).strict();

function completion(action: 'delivered' | 'archive', path: string) {
  return defineStaffProtected({ ...scoped, available: a => canEditFulfillmentHistoryNotes(a.organizationRole), id: action === 'delivered' ? 'fulfillment.confirm_delivery' : 'fulfillment.archive_completed', version: '1',
    description: action === 'delivered' ? 'Attest delivery of shipped quantities against their source shipment. Does not contact a carrier.' : 'Archive fulfilled physical lines without closing a financial order.',
    input: z.object({ orderId: id, reason: z.string().trim().min(10).max(500), clientRequestId: z.string().uuid(), items: z.array(z.object({ orderLineItemId: id, quantity: z.number().int().positive(), shipmentId: id.optional() }).strict()).min(1).optional() }).strict(),
    transports: [{ method: 'POST', path }], effects: action === 'delivered' ? ['append_delivery_confirmation_and_audit', 'set_delivered_if_all_complete', 'publish_queue_after_commit'] : ['append_archive_confirmation_and_audit', 'publish_queue_after_commit'],
    async preview(a,input,tx) { const plan = await recordFulfillmentCompletion({ ...input, organizationId: a.organizationId, actorUserId: a.userId, actorOrgRole: a.organizationRole ?? '' }, action, (tx ?? db) as typeof db, true);
      const details = plan.details ?? { replayed: true, eventId: plan.eventId }; return { summary: action === 'delivered' ? 'Confirm delivery' : 'Archive completed fulfillment', details, revision: revision(details) }; },
    execute: (a,input,tx) => recordFulfillmentCompletion({ ...input, organizationId: a.organizationId, actorUserId: a.userId, actorOrgRole: a.organizationRole ?? '' }, action, tx as unknown as typeof db) });
}
export const delivery = completion('delivered', '/api/fulfillment/orders/:orderId/confirm-delivery');
export const completedArchive = completion('archive', '/api/fulfillment/orders/:orderId/archive-completed');

function reversal(sourceType: 'SHIPMENT' | 'PICKUP_HANDOFF', path: string) {
  return defineStaffProtected({ ...scoped, available: a => ['owner','admin'].includes(a.organizationRole ?? ''),
    id: sourceType === 'SHIPMENT' ? 'fulfillment.reverse_shipment' : 'fulfillment.reverse_pickup_handoff', version: '1',
    description: 'Append a terminal quantity correction without editing the original shipment or handoff. Restored units require physical confirmation.',
    input: terminalFulfillmentReversalSchema.extend({ sourceId: id, items:z.array(terminalFulfillmentReversalSchema.shape.items.element.strict()).min(1) }).strict(), transports: [{ method: 'POST', path }],
    effects: ['append_reversal_evidence', 'restore_net_unfulfilled_quantities', 'reconcile_order_and_ticket_state', 'append_order_audit'],
    async preview(a, input, tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewReversal(a.organizationId, { sourceType, ...input });
      return { revision: revision(details), details, summary: 'Reverse reviewed quantities from terminal fulfillment' }; },
    execute: (a, input, tx) => fulfillment.inTransaction(tx).reverseTerminalFulfillment(a.organizationId, { ...input, sourceType, actorUserId: a.userId, actorOrgRole: a.organizationRole }) });
}
export const reverseShipment = reversal('SHIPMENT', '/api/fulfillment/shipments/:shipmentId/reverse');
export const reverseHandoff = reversal('PICKUP_HANDOFF', '/api/fulfillment/pickup/handoffs/:handoffId/reverse');

export const reopen = defineStaffProtected({ ...scoped,available:a=>['admin','owner'].includes(a.organizationRole ?? ''),id:'fulfillment.reopen_administrative',version:'1',description:'Reopen reviewed administrative or legacy quantities without reversing physical evidence.',
  input:administrativeReopenSchema.extend({orderId:id,items:z.array(administrativeReopenSchema.shape.items.element.strict()).min(1)}).strict(), effects:['append_administrative_correction','restore_order_and_ticket_work','append_audit_and_publish_queue'],transports:[{method:'POST',path:'/api/fulfillment/orders/:orderId/reopen-administrative'}],
  async preview(a,{orderId,...input},tx) { const details=await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewAdministrativeReopen(a.organizationId,orderId,input);return {details,revision:revision(details),summary:'Reopen reviewed administrative quantities'}; },
  execute:(a,{orderId,...input},tx)=>fulfillment.inTransaction(tx).reopenAdministrativeFulfillment(a.organizationId,orderId,input,a.userId,a.organizationRole) });
export const voidDraft = defineStaffProtected({ ...scoped,id:'fulfillment.void_draft',version:'1',description:'Void a local draft and release reservations. Cannot void purchased labels.',
  input:shipment,effects:['void_draft','release_reservations','append_void_event'],transports:[{method:'POST',path:'/api/fulfillment/shipments/:shipmentId/void'}],
  async preview(a,{shipmentId},tx) { const details=await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewVoidDraft(a.organizationId,shipmentId);return {details,revision:revision(details),summary:'Void the draft and release reserved quantities'}; },
  execute:(a,{shipmentId},tx)=>fulfillment.inTransaction(tx).voidShipment(a.organizationId,shipmentId,a.userId) });
export const repackAvailability = defineStaffRead({ ...scoped,available:a=>['owner','admin'].includes(a.organizationRole ?? ''),id:'fulfillment.inspect_repack', mcpRead: true,description:'Inspect local eligibility and blockers for a replacement shipment without contacting a carrier.',input:shipment,
  transports:[{method:'GET',path:'/api/fulfillment/shipments/:shipmentId/reopen-for-shipping'}],read:(a,{shipmentId})=>fulfillment.getShipmentRepackAvailability(a.organizationId,shipmentId) });

const dims = patchShipmentSchema.shape.dims.unwrap().strict().optional();
export const boxInput = z.object({ weightLbs:z.coerce.number().min(0).nullable().optional(), dims, upsPackagingType:z.enum(['02','21']).optional(), notes:z.string().max(2000).nullable().optional(), allocateReady:z.boolean().optional(),expectedUpdatedAt:z.string().datetime().optional() }).strict();
export const addBox = defineStaffProtected({ ...scoped, id:'fulfillment.add_shipment_package',version:'1',description:'Add a box and optionally allocate remaining ready quantities from already packed lines.',
  input:boxInput.extend({shipmentId:id}),effects:['create_package','advance_shipment_revision_and_box_count','reserve_reviewed_allocations','append_shipment_event'],transports:[{method:'POST',path:'/api/fulfillment/shipments/:shipmentId/packages'}],
  async preview(a,{shipmentId,...input},tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewBox(a.organizationId,shipmentId,input); return {details,revision:revision(details),summary:'Add reviewed shipment package'}; },
  execute:(a,{shipmentId,...input},tx)=>fulfillment.inTransaction(tx).createShipmentPackage(a.organizationId,shipmentId,{...input,actorUserId:a.userId}) });

// The route parses the native document before invoking the contract; GO must run that same parser.
const packingInput = z.object({shipmentId:id, changes:boundedStaffDocument(patchShipmentSchema.strict())}).strict();
export const packing = defineStaffProtected({ ...scoped,id:'fulfillment.save_shipment_packing',version:'1',description:'Edit draft logistics, box specifications and saved item allocations without buying a label or shipping.',
  input:packingInput, effects:['edit_draft_and_packages','replace_requested_allocations','expire_saved_rates_if_carrier_changes','append_shipment_event'],transports:[{method:'PATCH',path:'/api/fulfillment/shipments/:shipmentId'}],
  async preview(a,{shipmentId,changes},tx) { const details=await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewPacking(a.organizationId,shipmentId,changes);return {details,revision:revision(details),summary:'Save reviewed draft packing changes'}; },
  execute:(a,{shipmentId,changes},tx)=>fulfillment.inTransaction(tx).patchShipment(a.organizationId,shipmentId,{...changes,actorUserId:a.userId}) });

export const handoff = defineStaffProtected({ ...scoped, id: 'fulfillment.record_pickup_handoff', version: '1', description: 'Record physical pickup of selected quantities and associate the reviewed traveler paperwork.',
  input: pickupHandoffSchema.extend({ ticketId: id, items:z.array(pickupHandoffSchema.shape.items.element.strict()).min(1) }).strict(), effects: ['append_handoff_and_line_evidence', 'save_or_bind_pickup_traveler', 'consume_ready_quantities_and_stock', 'update_order_and_ticket', 'reconcile_billing_and_closure_after_commit'], transports: [{ method:'POST',path:'/api/fulfillment/pickup/:ticketId/handoffs' }],
  async preview(a,{ticketId,...input},tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewHandoff(a.organizationId,ticketId,a.userId,input);
    return { details, revision:revision(details), summary:'Record selected pickup quantities' }; },
  execute: (a,{ticketId,...input},tx) => fulfillment.inTransaction(tx).recordPickupHandoff(a.organizationId,ticketId,input,a.userId) });
export const tracking = defineStaffProtected({ ...scoped, id: 'fulfillment.save_package_tracking', version: '1', description: 'Save or clear manual tracking on draft boxes without contacting a carrier.',
  input: trackingInput.extend({ shipmentId: id }), transports: [{ method: 'PATCH', path: '/api/fulfillment/shipments/:shipmentId/package-tracking' }], effects: ['save_manual_package_tracking', 'advance_draft_revision_and_append_audit'],
  async preview(actor, { shipmentId, ...input }, tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewPackageTracking(actor.organizationId, shipmentId, input);
    return { summary: 'Update tracking on the reviewed packages', details, revision: revision(details) }; },
  execute: (actor, { shipmentId, ...input }, tx) => fulfillment.inTransaction(tx).savePackageTracking(actor.organizationId, shipmentId, { ...input, actorUserId: actor.userId }) });

export const checklist = defineStaffProtected({ ...scoped, id: 'fulfillment.verify_checklist', version: '1', description: 'Set verified quantity and notes for a physical fulfillment line.',
  input: z.object({ orderId: id, lineItemId: id, checked: z.boolean(), fulfilledQuantity: z.number().int().nonnegative().optional(), notes: z.string().trim().max(2000).nullable().optional() }).strict(),
  transports: [{ method: 'PATCH', path: '/api/fulfillment/orders/:orderId/checklist/:lineItemId' }], effects: ['materialize_order_checklist', 'update_line_verification', 'append_checklist_event'],
  async preview(actor, { orderId, lineItemId, ...input }, tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewChecklist(actor.organizationId, orderId, lineItemId, input);
    return { summary: 'Update line verification', details, revision: revision(details) }; },
  execute: (actor, { orderId, lineItemId, ...input }, tx) => fulfillment.inTransaction(tx).updateChecklistItem(actor.organizationId, orderId, lineItemId, input, actor.userId) });

const readyItems = z.array(z.object({ orderLineItemId: id, quantityDelta: z.number().int() }).strict()).min(1);
export const methodChange = defineStaffProtected({ ...scoped,id:'fulfillment.change_method',version:'1',description:'Change pickup, delivery or shipping; review any affected draft shipments and shipping charge.',
  input:z.object({orderId:fulfillmentOrderIdSchema,method:z.enum(['pickup','deliver','ship'])}).strict(),transports:[{method:'POST',path:'/api/fulfillment/orders/:orderId/change-method'}],effects:['change_order_method_and_shipping_charge','void_reviewed_single_order_drafts','reconcile_pickup_and_administrative_readiness','publish_queue_after_commit'],
  async preview(a,{orderId,method},tx) {const {details}=await (tx?fulfillment.inTransaction(tx):fulfillment).changeFulfillmentMethod(a.organizationId,orderId,method,a.userId,true);if(!details) throw Error('Missing method change plan');return {details,revision:revision(details),summary:`Change fulfillment method to ${method}`};},
  execute:(a,{orderId,method},tx)=>fulfillment.inTransaction(tx).changeFulfillmentMethod(a.organizationId,orderId,method,a.userId) });
export const pickupCorrection = defineStaffProtected({ ...scoped,id:'fulfillment.correct_pickup_details',version:'1',description:'Correct pickup metadata without changing quantities or the original handoff timestamp.',available:a=>canEditFulfillmentHistoryNotes(a.organizationRole),
  authorize:(a,i)=>{if(i.changes.effectivePickupDate!==undefined&&!['admin','owner'].includes(a.organizationRole??''))throw new FulfillmentHttpError(403,'Owner or Admin authority is required to adjust a recorded pickup date.','PICKUP_DATE_EDIT_FORBIDDEN');},
  input:z.object({orderId:fulfillmentOrderIdSchema,handoffId:fulfillmentOrderIdSchema,changes:pickupDetailsSchema}).strict(),transports:[{method:'PATCH',path:'/api/fulfillment/orders/:orderId/pickup-handoffs/:handoffId/details'}],effects:['correct_date_or_note','append_attributed_change_history'],
  async preview(a,{orderId,handoffId,changes},tx) {const plan=await new FulfillmentDashboardRepo((tx??db) as typeof db).updatePickupDetails(a.organizationId,orderId,handoffId,changes,a.userId,true);if(!plan.details)throw new FulfillmentHttpError(404,'Pickup history record not found','NOT_FOUND');return {details:plan.details,revision:revision(plan.details),summary:'Correct reviewed pickup details'};},
  execute:(a,{orderId,handoffId,changes},tx)=>fulfillment.inTransaction(tx).updatePickupDetails(a.organizationId,orderId,handoffId,changes,a.userId,a.organizationRole) });
const addressPath='/api/fulfillment/shipments/:shipmentId/customer-shipping-address';
function readyOperation(byOrder:boolean) {
  const path=byOrder?'/api/fulfillment/orders/:orderId/ready-for-pickup':'/api/fulfillment/pickup/:ticketId/ready';
  return defineStaffProtected({...scoped,id:byOrder?'fulfillment.ready_order_for_pickup':'fulfillment.ready_pickup_ticket',version:'1',description:'Mark pickup ready, queue one email to the reviewed contact, and apply configured billing after commit.',
    input:z.object({targetId:id,contact:pickupReadySchema.strict()}).strict(),transports:[{method:'POST',path}],effects:['mark_ticket_ready','record_checklist_and_notification','apply_billing_policy_after_commit','send_reviewed_pickup_email_after_commit'],
    async preview(a,{targetId,contact},tx){const runner=tx??db;const [ticket]=await runner.select().from(pickupTickets).where(and(eq(pickupTickets.organizationId,a.organizationId),byOrder?eq(pickupTickets.orderId,targetId):eq(pickupTickets.id,targetId))).limit(1);
      if(!byOrder&&!ticket)throw new FulfillmentHttpError(404,'Pickup ticket not found','NOT_FOUND');
      if(ticket&&ticket.status!=='DRAFT')throw new FulfillmentHttpError(409,'Only a draft ticket can be marked ready','INVALID_STATE');
      const orderId=ticket?.orderId??targetId;await (tx?fulfillment.inTransaction(tx):fulfillment).getEligiblePickupOrder(a.organizationId,orderId);
      const [shipped]=await runner.select({id:shipments.id}).from(shipmentOrders).innerJoin(shipments,eq(shipments.id,shipmentOrders.shipmentId)).where(and(eq(shipmentOrders.organizationId,a.organizationId),eq(shipmentOrders.orderId,orderId),eq(shipments.organizationId,a.organizationId),eq(shipments.status,'SHIPPED'))).limit(1);
      if(shipped)throw new FulfillmentHttpError(409,'Reverse shipped fulfillment before readying pickup','FULFILLMENT_METHOD_TERMINAL');
      const [order]=await runner.select({display:orders.displayNumber,number:orders.orderNumber,customer:customers.companyName}).from(orders).leftJoin(customers,eq(customers.id,orders.customerId)).where(and(eq(orders.organizationId,a.organizationId),eq(orders.id,orderId)));
      const details={orderId,ticketId:ticket?.id??null,createTicket:!ticket,recipient:contact.contactEmail??ticket?.contactEmail??null,subject:`Order ${order.display||order.number} is ready for pickup`,name:contact.contactName??ticket?.contactName??order.customer,staging:contact.stagingLocation??ticket?.stagingLocation??null,notes:contact.pickupNotes??ticket?.pickupNotes??null,phone:contact.contactPhone??ticket?.contactPhone??null};return {details,revision:revision(details),summary:'Mark pickup ready and process reviewed notification'};},
    execute:async(a,{targetId,contact},tx)=>byOrder?fulfillment.inTransaction(tx).markOrderReadyForPickup(a.organizationId,targetId,contact,a.userId,a.organizationRole):fulfillment.inTransaction(tx).markPickupReady(a.organizationId,targetId,contact,a.userId,a.organizationRole)});
}
export const readyByOrder=readyOperation(true),readyByTicket=readyOperation(false);
export const repack=defineStaffProtected({...scoped,available:a=>['owner','admin'].includes(a.organizationRole??''),id:'fulfillment.reopen_for_shipping',version:'1',description:'Verify canceled labels with UPS and create a replacement draft only if UPS confirms non-acceptance. Never buy or void a label.',
  input:shipment.extend({reason:z.string().trim().min(10).max(500),confirmedNotHandedToCarrier:z.literal(true)}),transports:[{method:'POST',path:'/api/fulfillment/shipments/:shipmentId/reopen-for-shipping'}],effects:['verify_reviewed_tracking_numbers_with_ups','append_original_reversal','create_replacement_draft_and_link'],
  async preview(a,{shipmentId,reason},tx){const runner=tx??db,link=await readRepackLink(runner,a.organizationId,shipmentId);if(link)throw new FulfillmentHttpError(409,'A replacement draft already exists','REPACK_ALREADY_OPEN');const e=await readRepackEvidence(runner,a.organizationId,shipmentId);const details={shipmentId,reason,purchaseId:e.purchaseId,trackingNumbers:e.numbers,packages:e.packages.map(p=>p.id),items:e.items.map(i=>({id:i.id,line:i.orderLineItemId,qty:i.quantity,package:i.packageId})).sort((a,b)=>a.id.localeCompare(b.id))};return {details,revision:revision(details),summary:'Verify carrier non-acceptance and create replacement draft'};},
  execute:(a,input,tx)=>fulfillment.inTransaction(tx).reopenShipmentForShipping(a.organizationId,{...input,actorUserId:a.userId,actorOrgRole:a.organizationRole??''})});
export const billingReconcile=defineStaffProtected({...scoped,available:a=>['owner','admin','manager'].includes(a.organizationRole??''),id:'fulfillment.reconcile_terminal_billing',version:'1',description:'Reapply configured billing to a terminal order and reconcile closure. Never create a competing invoice.',
  input:z.object({orderId:id}).strict(),transports:[{method:'POST',path:'/api/fulfillment/orders/:orderId/reconcile-billing'}],effects:['apply_terminal_billing_policy','record_invoice_or_skip_audit','reconcile_order_closure_after_commit'],
  async preview(a,{orderId},tx){const runner=tx??db;const [order]=await runner.select().from(orders).where(and(eq(orders.organizationId,a.organizationId),eq(orders.id,orderId)));if(!order)throw new FulfillmentHttpError(404,'Order not found','NOT_FOUND');if(!['shipped','delivered'].includes(order.fulfillmentStatus??''))throw new FulfillmentHttpError(409,'Billing reconciliation requires terminal fulfillment','FULFILLMENT_NOT_TERMINAL');
    const policy=await new BillingInvoiceAutomationService(runner as typeof db).getBillingInvoiceTriggerPolicy(a.organizationId);
    const linked=await runner.select({id:invoices.id,status:invoices.status,updatedAt:invoices.updatedAt}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.orderId,orderId))).orderBy(invoices.id);
    const lines=await runner.select().from(orderLineItems).where(eq(orderLineItems.orderId,orderId)).orderBy(orderLineItems.id);
    const [org]=await runner.select({settings:organizations.settings}).from(organizations).where(eq(organizations.id,a.organizationId));
    const details={orderId,policy,fulfillmentStatus:order.fulfillmentStatus,orderState:order.state,orderTotal:order.total,linkedInvoices:linked.map(i=>({id:i.id,status:i.status})),billableLines:lines.map(l=>({id:l.id,quantity:l.quantity,total:l.totalPrice}))};return {details,revision:revision([order,lines,linked,org?.settings]),summary:'Reconcile terminal order billing and closure'};},
  execute:(a,{orderId},tx)=>fulfillment.inTransaction(tx).reconcileTerminalBilling(a.organizationId,orderId,a.userId)});
const productionPath='/api/fulfillment/orders/:orderId/production-override';
const productionAuthority = {available:(a:{organizationRole:string|null})=>canEditFulfillmentHistoryNotes(a.organizationRole),authorize:()=>{}};
export const productionOptions=defineStaffRead({...productionAuthority,id:'fulfillment.production_options',description:'Inspect eligible jobs and physical line quantities before a production override.',input:z.object({orderId:id}).strict(),transports:[{method:'GET',path:productionPath}],read:(a,{orderId})=>previewFulfillmentProductionOverride({organizationId:a.organizationId,orderId,actorOrgRole:a.organizationRole})});
const productionEffects=['complete_reviewed_production_work','advance_physical_readiness','append_production_and_fulfillment_events','route_completed_order_and_update_pill_after_commit'];
export const productionOverride=defineStaffProtected({...productionAuthority,id:'fulfillment.complete_selected_production',version:'1',description:'Complete selected physical production quantities and confirm readiness. Does not dispatch or notify.',input:z.object({orderId:id,selection:fulfillmentProductionOverrideSchema}).strict(),effects:productionEffects,transports:[{method:'POST',path:productionPath}],
  async preview(a,{orderId,selection},tx){const plan=await completeSelectedProductionFromFulfillment({organizationId:a.organizationId,actorOrgRole:a.organizationRole,actorUserId:a.userId,orderId,...selection},(tx??db) as typeof db,true);const details=plan.details!;return {details,revision:revision(details),summary:'Complete reviewed production quantities'};},
  execute:(a,{orderId,selection},tx)=>completeSelectedProductionFromFulfillment({organizationId:a.organizationId,actorOrgRole:a.organizationRole,actorUserId:a.userId,actorUserName:a.email,ipAddress:a.ipAddress,userAgent:a.userAgent,orderId,...selection},tx as unknown as typeof db)});
export const completeProduction=defineStaffProtected({...productionAuthority,id:'fulfillment.complete_line_production',version:'1',description:'Complete a standalone production job and release its full physical line to fulfillment.',input:fulfillmentProductionCompletionSchema.extend({orderId:id,lineItemId:id}),effects:productionEffects,transports:[{method:'POST',path:'/api/fulfillment/orders/:orderId/lines/:lineItemId/complete-production'}],
  async preview(a,input,tx){const plan=await completeProductionFromFulfillment({organizationId:a.organizationId,actorOrgRole:a.organizationRole,actorUserId:a.userId,...input},(tx??db) as typeof db,true);const details=plan.details??{replayed:true,jobId:input.jobId};return {details,revision:revision(details),summary:'Complete reviewed standalone job'};},
  execute:(a,input,tx)=>completeProductionFromFulfillment({organizationId:a.organizationId,actorOrgRole:a.organizationRole,actorUserId:a.userId,actorUserName:a.email,ipAddress:a.ipAddress,userAgent:a.userAgent,...input},tx as unknown as typeof db)});
export const customerTarget = defineStaffRead({...scoped,id:'fulfillment.customer_address_target',description:'Inspect the linked customer default address for a non-blind draft shipment.',input:shipment,transports:[{method:'GET',path:addressPath}],read:(a,{shipmentId})=>getShipmentCustomerAddressTarget(a.organizationId,shipmentId,a.userId)});
export const customerAddress = defineStaffProtected({...scoped,id:'fulfillment.copy_customer_shipping_address',version:'1',description:'Copy the saved shipment destination to the linked customer default address. Billing and shipment records stay unchanged.',
  input:saveShipmentCustomerAddressSchema.extend({shipmentId:id}),transports:[{method:'POST',path:addressPath}],effects:['replace_customer_default_shipping_address','append_customer_and_shipment_audit'],
  async preview(a,{shipmentId,...input},tx){const result=await saveShipmentDestinationToCustomer(a.organizationId,shipmentId,a.userId,input,(tx??db) as typeof db,true);if(!('details' in result))throw Error('Missing address plan');return {details:result.details,revision:revision(result.details),summary:'Replace the reviewed customer shipping address'};},
  execute:(a,{shipmentId,...input},tx)=>saveShipmentDestinationToCustomer(a.organizationId,shipmentId,a.userId,input,tx as unknown as typeof db) });
const readyBody = z.union([z.object({ items: readyItems, reason: z.string().trim().min(10).max(500), clientRequestId: z.string().uuid().optional(),
  expectedReadyByLine: boundedStaffDocument(z.record(z.number().int().nonnegative())).optional() }).strict(),
  z.object({ action: z.literal('confirm_stock'), items: readyItems.length(1), clientRequestId: z.string().uuid() }).strict()]);
const receiptSchema = z.object({ source: z.string(), clientRequestId: z.string(), operatorUserId: z.string(), reason: z.string(), adjustments: z.array(z.object({
  orderLineItemId: z.string(), quantityDelta: z.number().int(), previousReadyQuantity: z.number().int().nonnegative(), nextReadyQuantity: z.number().int().nonnegative() })).max(100) });
async function verifyReadyReceipt(runner: Pick<typeof db,'select'>, org: string, orderId: string, userId: string, input: z.output<typeof fulfillmentReadyQuantityAdjustmentHttpSchema>) {
  if (!input.clientRequestId) return;
  const unverified = () => new FulfillmentHttpError(503, 'The native receipt could not be verified. Retry this same confirmation; do not enter another quantity.', 'READY_OUTCOME_UNVERIFIED');
  const rows = await runner.select({ payload: fulfillmentEvents.payloadJson }).from(fulfillmentEvents).where(and(eq(fulfillmentEvents.organizationId, org), eq(fulfillmentEvents.entityId, orderId),
    eq(fulfillmentEvents.eventType, 'FULFILLMENT_READY'), sql`${fulfillmentEvents.payloadJson}->>'clientRequestId' = ${input.clientRequestId}`)).limit(1).catch(() => { throw unverified(); });
  const parsed = receiptSchema.safeParse(rows[0]?.payload); if (!parsed.success) throw unverified();
  const r = parsed.data, stock = 'stockConfirmation' in input && input.stockConfirmation;
  const expected = new Map(input.items.map(i => [i.orderLineItemId, i.quantityDelta]));
  if (r.operatorUserId !== userId || r.clientRequestId !== input.clientRequestId || r.reason !== input.reason || r.source !== (stock ? 'operator_stock_confirmation' : 'operator_physical_confirmation') ||
    r.adjustments.length !== expected.size || new Set(r.adjustments.map(i => i.orderLineItemId)).size !== expected.size ||
    r.adjustments.some(i => expected.get(i.orderLineItemId) !== i.quantityDelta || (!stock && i.previousReadyQuantity !== input.expectedReadyByLine?.[i.orderLineItemId]) || i.nextReadyQuantity !== i.previousReadyQuantity + i.quantityDelta))
    throw new FulfillmentHttpError(409, 'This retry key belongs to a different physical confirmation.', 'READY_REQUEST_CONFLICT');
}

export const readiness = defineStaffProtected({ ...scoped, id: 'fulfillment.adjust_readiness', version: '1', description: 'Confirm untracked stock or adjust physical ready quantities with an attributed reason. Does not notify, pick up, or ship.',
  available: a => canEditFulfillmentHistoryNotes(a.organizationRole), input: z.object({ orderId: id, adjustment: readyBody }).strict(),
  transports: [{ method: 'POST', path: '/api/fulfillment/orders/:orderId/ready-quantities' }], effects: ['adjust_physical_ready_pool', 'append_attributed_readiness_evidence'],
  async preview(a, { orderId, adjustment }, tx) { const input = fulfillmentReadyQuantityAdjustmentHttpSchema.parse(adjustment);
    const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).previewReadiness(a.organizationId, orderId, input, a.userId);
    if (details.replayed) await verifyReadyReceipt(tx ?? db, a.organizationId, orderId, a.userId, input);
    return { summary: 'Adjust reviewed line readiness', details, revision: revision(details) }; },
  async execute(a, { orderId, adjustment }, tx) { const input = fulfillmentReadyQuantityAdjustmentHttpSchema.parse(adjustment);
    const result = await fulfillment.inTransaction(tx).adjustReadyQuantities(a.organizationId, orderId, input, a.userId, a.organizationRole);
    await verifyReadyReceipt(tx, a.organizationId, orderId, a.userId, input); return result; } });

export const archivePickup = defineStaffProtected({ ...scoped, id: 'fulfillment.record_pickup_retention', description: 'Record that a completed pickup reached archive retention. Does not change its handoff or visibility.',
  version: '1', effects: ['append_pickup_retention_event_once'], available: actor => canEditFulfillmentHistoryNotes(actor.organizationRole),
  transports: [{ method: 'POST', path: '/api/fulfillment/pickup/:ticketId/record-retention' }], input: z.object({ ticketId: id }).strict(),
  async preview(actor, { ticketId }, tx) { const details = await (tx ? fulfillment.inTransaction(tx) : fulfillment).pickupArchiveEvidence(actor.organizationId, ticketId);
    return { summary: details.recorded ? 'Retention audit already recorded' : 'Record completed pickup retention audit', revision: revision(details), details }; },
  execute: (actor, { ticketId }, tx) => fulfillment.inTransaction(tx).recordPickupArchive(actor.organizationId, ticketId, actor.userId) });
