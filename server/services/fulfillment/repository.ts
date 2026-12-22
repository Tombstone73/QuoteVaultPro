import { withOperationalEventScope } from '../operationalDependencyEvents';
import { createHash } from 'node:crypto';
import { shipmentDateValue } from '@shared/fulfillmentVerification';
import type { ShipmentShippingContext } from '@shared/shippingDocuments';
import { resolveShipmentShippingContext, validateShipmentShippingContext } from './shippingContext';
import { getShippingDocumentSource } from '../shippingDocumentService';
import { administrativeCorrectionPreview, administrativeReopenedByLine, ADMINISTRATIVE_FULFILLMENT_REOPENED } from '@shared/administrativeFulfillment';
import { effectiveOrderFulfillmentMethod } from '@shared/orderFulfillmentMethod';
import { inheritedShipmentCarrier, normalizeShippingCarrier } from '@shared/shippingCarrier';
import { carrierSelectionRequiredSql, chooseShipmentCarrierMessage } from './shipmentCarrier';
import { currentPickupHistoryNote, fulfillmentHistoryNoteSchema, PICKUP_HISTORY_NOTE_UPDATED } from "@shared/fulfillmentHistoryNote";
import { effectivePickupDateSchema } from '@shared/pickupEffectiveDate';
import { organizationBusinessToday, validOrganizationTimezone } from '../../lib/orderDueDate';
import { bindPickupTravelers, lockPickupTravelers, listPickupTravelers } from '../pickupTravelerLifecycle';
import { getOrderTravelerSource } from '../orderTravelerSourceService';
import type { PickupTravelerPrintContext } from '@shared/productionTicket';
import { pickupReversalHistory, buildPickupTravelerProgressSnapshot } from '@shared/pickupTravelerProgress';
import { and, desc, eq, getTableColumns, gt, ilike, inArray, isNull, ne, notInArray, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import {
  auditLogs,
  customers,
  fulfillmentAdministrativeReconciliations,
  fulfillmentChecklistItems,
  fulfillmentEvents,
  fulfillmentReadyQuantities,
  materials,
  orderLineItems,
  orderStatusPills,
  orders,
  organizations,
  outboundNotifications,
  pickupHandoffItems,
  pickupHandoffs,
  pickupTickets,
  products,
  productionJobs,
  productionRunMembers,
  productionRuns,
  shipmentItems,
  shipmentOrders,
  shipmentPackages,
  shipments,
  upsLabelPurchases,
  upsPackageLabels,
  upsShipmentRateQuotes,
  users,
} from '@shared/schema';
import { FulfillmentHttpError, type DerivedOrderFulfillmentStatus, type FulfillmentDetailDto, type QueueRowDto } from './types';
import { assertChangedOrderShippingBilled } from './shippingBilling';
import { TERMINAL_PRODUCTION_STATUSES } from '@shared/operationalState';
import { isCanceledOrder } from '@shared/operationalState';
import { buildPrepressOptionRows, extractFinishingBullets } from '../../routes/flatStockNesting.shared';
import { fulfillmentQueueEligibleOrderCondition, fulfillmentQueueVisibility, isFulfillmentQueueEligibleOrder } from './eligibility';
import { readFulfillmentDelivery } from './deliveryReadModel';
import { assertRepackAllocations, hasActiveRepackDraft, readRepackEvidence, readRepackLink, repackSourceSql, sumRepackItems, type verifyRepackCarrier } from './shipmentRepackEvidence';
import { patchPackageTracking } from './packageTracking';
import { normalizeTrackingNumber, trackingCarrier, type ManualPackageTracking } from '@shared/shipmentTracking';
import { lineItemArtworkReadResolver, resolveProductionArtworkReferences } from '../artwork/LineItemArtworkReadResolver';
import { buildFulfillmentArtworkProjection } from '../artwork/FulfillmentArtworkProjection';
import { buildFulfillmentWorkspaceQueueRow } from './workspace';
import { isDispatchableUpsLabel, isUpsPlaceholderTracking } from '../ups/upsLabelEnvironment';
import { resolveActiveProductionOwners } from '../productionOwnership';
import { planPhysicalReadyAdjustment, resolveFulfillmentLineQuantity, summarizeFulfillmentOrderQuantities, type FulfillmentLineQuantityProjection } from '@shared/fulfillmentReadiness';
import { canAppendTerminalFulfillmentReversal, netTerminalFulfillmentQuantity, terminalReversalQuantitiesByLine } from '@shared/fulfillmentTerminalReversal';
import { isProvenLegacyCloseJobOverrideEvidence } from './legacyCloseJobOverrideEvidence';
import { ACTIVE_PRODUCTION_RUN_STATUSES } from '@shared/productionRunLifecycle';
import { operationalCompletionOrderPatch } from '@shared/orderOperationalStatus';
import { synchronizeCompletedProductionBulletInTransaction } from '../productionBulletReconciliationService';
import { configuredStockMaterial, moveFulfillmentStock, readStockAvailability, stockAllocationFits, type StockAvailability } from './stockAvailability';
import { hasOperationalEventScope, recordOperationalDependency, type OperationalRetentionChange } from '../operationalDependencyEvents';

const SHIP_READY_OVERDUE_HOURS = 48;
const DEFAULT_PICKUP_RETENTION_DAYS_AFTER_PICKED_UP = 7;
const PRINT_CONTEXT_EXCLUDED_STATIONS = new Set(['fulfillment', 'prepress', 'design']);

export function stageFulfillmentQueue(orgId: string, orderId: string, retentionChange?: OperationalRetentionChange): void {
  if (hasOperationalEventScope()) recordOperationalDependency({ organizationId: orgId,
    dependencies: ['fulfillment.queue'], entityId: orderId, origin: 'staff', retentionChange });
}

type FulfillmentArtworkDto = FulfillmentDetailDto['lineItems'][number]['artwork'][number];

type DbExecutor = typeof db;
type ReadyAdjustmentOptions = {
  clientRequestId?: string;
  requireProductionComplete?: boolean;
  expectedReadyByLine?: Record<string, number>;
  stockConfirmation?: boolean;
};

export type FulfillmentLineEligibilityRecord = {
  id: string;
  orderId: string;
  productName: string;
  projection: FulfillmentLineQuantityProjection;
  stock?: StockAvailability;
};

export function remainingPackageAllocations(lines: FulfillmentLineEligibilityRecord[], reserved: Map<string, number>) {
  const materialBalances = new Map<string, number>();
  // A scarce material shared by two lines must be assigned in the same order in preview and execution.
  return [...lines].sort((a, b) => a.id.localeCompare(b.id)).flatMap(({ id, orderId, projection, stock }) => {
    let quantity = Math.min(projection.remainingQuantity, projection.readyWaitingQuantity) - (reserved.get(id) ?? 0);
    if (stock?.status === 'tracked' && stock.materialId) {
      const balance = materialBalances.get(stock.materialId) ?? stock.availableQuantity ?? 0;
      quantity = Math.max(0, Math.min(quantity, balance));
      materialBalances.set(stock.materialId, balance - quantity);
    }
    return projection.requiresFulfillment && quantity > 0 ? [{ orderId, orderLineItemId: id, quantity, stockMaterialId: stock?.materialId ?? null }] : [];
  });
}

function toShipAddressKey(order: {
  shipToName: string | null;
  shipToCompany: string | null;
  shipToAddress1: string | null;
  shipToAddress2: string | null;
  shipToCity: string | null;
  shipToState: string | null;
  shipToPostalCode: string | null;
  shipToCountry: string | null;
}) {
  const normalize = (v: string | null | undefined) => String(v || '').trim();
  return [
    normalize(order.shipToName),
    normalize(order.shipToCompany),
    normalize(order.shipToAddress1),
    normalize(order.shipToAddress2),
    normalize(order.shipToCity),
    normalize(order.shipToState),
    normalize(order.shipToPostalCode),
    normalize(order.shipToCountry),
  ].join('|');
}

function cleanText(value: unknown): string {
  return String(value ?? '').trim();
}

/** Terminal handoffs consume the operator-confirmed pool in the same line-locked
 * transaction. Capping by Order remaining alone overstates partial readiness. */
async function consumePhysicalReadyQuantities(runner: Pick<typeof db, 'update'>, orgId: string, quantities: Map<string, number>) {
  for (const [lineId, quantity] of Array.from(quantities).sort(([left], [right]) => left.localeCompare(right))) {
    await runner.update(fulfillmentReadyQuantities).set({ readyWaitingQuantity: sql`greatest(0, ${fulfillmentReadyQuantities.readyWaitingQuantity} - ${quantity})`, updatedAt: new Date() })
      .where(and(eq(fulfillmentReadyQuantities.organizationId, orgId), eq(fulfillmentReadyQuantities.orderLineItemId, lineId)));
  }
}

async function readTerminalReversalQuantities(runner: any, orgId: string, lineItemIds: string[]) {
  if (!lineItemIds.length) return { shipment: new Map<string, number>(), pickup: new Map<string, number>(), administrative: new Map<string, number>() };
  const events = await runner.select({ eventType: fulfillmentEvents.eventType, payloadJson: fulfillmentEvents.payloadJson })
    .from(fulfillmentEvents)
    .where(and(
      eq(fulfillmentEvents.organizationId, orgId),
      inArray(fulfillmentEvents.eventType, ['SHIPMENT_REVERSED', 'PICKUP_HANDOFF_REVERSED', ADMINISTRATIVE_FULFILLMENT_REOPENED]),
      // Fetch only evidence for the requested lines, retaining the canonical
      // net-quantity calculation below (including historical mixed-Order events).
      sql`exists (select 1 from jsonb_array_elements(case
        when jsonb_typeof(${fulfillmentEvents.payloadJson}->'items') = 'array'
        then ${fulfillmentEvents.payloadJson}->'items' else '[]'::jsonb end) as reversal_item
        where ${inArray(sql`reversal_item->>'orderLineItemId'`, lineItemIds)})`,
    ));
  return { ...terminalReversalQuantitiesByLine(events, lineItemIds), administrative: administrativeReopenedByLine(events) };
}

function uniqueNonEmpty(values: unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = cleanText(value);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out;
}

function pushArtwork(
  map: Map<string, FulfillmentArtworkDto[]>,
  lineItemId: string | null | undefined,
  artwork: FulfillmentArtworkDto,
  seen: Set<string>,
) {
  if (!lineItemId) return;
  const dedupeKey = [
    artwork.source,
    artwork.id,
    artwork.objectPath || artwork.originalUrl || artwork.fileUrl || artwork.fileName,
  ].join(':');
  if (seen.has(dedupeKey)) return;
  seen.add(dedupeKey);
  const bucket = map.get(lineItemId) ?? [];
  bucket.push(artwork);
  map.set(lineItemId, bucket);
}

function latestIso(values: unknown[]): string | null {
  const latest = values
    .map((value) => {
      const ms = value ? new Date(value as any).getTime() : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    })
    .filter((value): value is number => value != null)
    .sort((a, b) => b - a)[0];
  return latest ? new Date(latest).toISOString() : null;
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  const date = new Date(value as any);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function getPickupRetentionDaysFromSettings(settings: unknown): number {
  const raw = (settings as any)?.preferences?.fulfillment?.pickupRetentionDaysAfterPickedUp;
  const days = Number(raw);
  if (!Number.isFinite(days) || days < 0) return DEFAULT_PICKUP_RETENTION_DAYS_AFTER_PICKED_UP;
  return Math.min(Math.floor(days), 365);
}

export function isPickedUpArchivedForRetention(ticket: { status?: string | null; pickedUpAt?: unknown }, retentionDays: number, nowMs = Date.now()): boolean {
  if (String(ticket?.status || '').toUpperCase() !== 'PICKED_UP') return false;
  if (retentionDays <= 0) return true;
  const pickedUpMs = ticket?.pickedUpAt ? new Date(ticket.pickedUpAt as any).getTime() : Number.NaN;
  if (!Number.isFinite(pickedUpMs)) return false;
  return nowMs - pickedUpMs >= retentionDays * 24 * 60 * 60 * 1000;
}

function buildLineItemProductionContext(lineItem: any) {
  const optionRows = buildPrepressOptionRows(lineItem);
  const lamination = optionRows.find((row) =>
    /laminat/i.test(row.optionLabel) && !/^(none|no|false|not selected|n\/a)$/i.test(cleanText(row.selectedLabel)),
  );
  const registrationMarks = optionRows
    .filter((row) => /(registration|reg\.?\s*mark|marks?)/i.test(row.optionLabel))
    .filter((row) => !/^(none|no|false|not selected|n\/a)$/i.test(cleanText(row.selectedLabel)))
    .map((row) => `${row.optionLabel}: ${row.selectedLabel}`);

  return {
    finishingRequirements: extractFinishingBullets(lineItem),
    lamination: lamination?.selectedLabel ?? null,
    registrationMarks,
    productionNotes: cleanText(lineItem?.productionNotes) ? [cleanText(lineItem.productionNotes)] : [],
  };
}

function formatLineItemSize(width: unknown, height: unknown): string | null {
  const w = cleanText(width);
  const h = cleanText(height);
  if (!w && !h) return null;
  if (!w || !h) return null;
  return `${w}" x ${h}"`;
}

function stationLabel(value: string | null | undefined): string | null {
  const station = cleanText(value);
  if (!station) return null;
  if (station === 'flatbed') return 'Flatbed';
  if (station === 'roll') return 'Roll';
  if (station === 'prepress') return 'Prepress';
  if (station === 'fulfillment') return 'Fulfillment';
  return station.charAt(0).toUpperCase() + station.slice(1);
}

export function summarizeFulfillmentChecklist(items: Array<{ checked?: boolean | null }>) {
  const total = items.length;
  const checked = items.filter((item) => item.checked === true).length;
  const unchecked = total - checked;
  return {
    total,
    checked,
    unchecked,
    complete: total > 0 && unchecked === 0,
  };
}

export async function resolveExistingActorUserId(dbRunner: any, actorUserId?: string | null): Promise<string | null> {
  const cleanActorUserId = cleanText(actorUserId);
  if (!cleanActorUserId) return null;
  if (typeof dbRunner?.select !== 'function') return null;

  try {
    const [actor] = await dbRunner
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, cleanActorUserId))
      .limit(1);

    return actor?.id ?? null;
  } catch (error) {
    console.warn('[fulfillment] actor lookup failed; continuing with null actor', {
      actorUserId: cleanActorUserId,
      message: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export function resolveFulfillmentUnreadyTransition(status: string | null | undefined): { ok: true; previousStatus: 'READY' | 'READY_FOR_PICKUP'; newStatus: 'DRAFT' | 'READY' } | { ok: false; code: 'INVALID_STATE' | 'TERMINAL_STATUS_REVERT_BLOCKED' } {
  const normalized = cleanText(status).toUpperCase();
  if (normalized === 'READY_FOR_PICKUP') {
    return { ok: true, previousStatus: 'READY_FOR_PICKUP', newStatus: 'READY' };
  }
  if (normalized === 'READY') {
    return { ok: true, previousStatus: 'READY', newStatus: 'DRAFT' };
  }
  if (normalized === 'PICKED_UP' || normalized === 'SHIPPED') {
    return { ok: false, code: 'TERMINAL_STATUS_REVERT_BLOCKED' };
  }
  return { ok: false, code: 'INVALID_STATE' };
}

type ShipmentConfirmationOptions = {
  clientRequestId?: string;
  requireProductionComplete?: boolean;
  expectedUpdatedAt?: string;
  confirmingUpsPurchaseId?: string;
};
type PendingUpsLabels = { packageIds: string[]; externalPayer: boolean };

export class ShipmentRepo {
  constructor(private readonly dbInstance: DbExecutor = db) {}

  private async syncShipOrderFulfillmentStatus(runner: any, orgId: string, orderId: string) {
    const [orderedRow] = await runner
      .select({
        orderedQty: sql<number>`COALESCE(SUM(${orderLineItems.quantity}), 0)::int`,
      })
      .from(orderLineItems)
      .where(eq(orderLineItems.orderId, orderId));

    const [shippedRow] = await runner
      .select({
        shippedQty: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int`,
      })
      .from(shipmentItems)
      .innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
      .where(and(
        eq(shipmentItems.orderId, orderId),
        eq(shipmentItems.organizationId, orgId),
        eq(shipments.organizationId, orgId),
        eq(shipments.status, 'SHIPPED'),
      ));

    const lineRows = await runner.select({ id: orderLineItems.id })
      .from(orderLineItems).where(eq(orderLineItems.orderId, orderId));
    const reversals = await readTerminalReversalQuantities(runner, orgId, lineRows.map((row: any) => row.id));

    const orderedQty = Number(orderedRow?.orderedQty || 0);
    const reversedShipmentQty = Array.from(reversals.shipment.values()).reduce((total, quantity) => total + quantity, 0);
    const shippedQty = Math.max(0, Number(shippedRow?.shippedQty || 0) - reversedShipmentQty);

    const nextStatus = shippedQty <= 0
      ? 'pending'
      : (orderedQty > 0 && shippedQty >= orderedQty ? 'shipped' : 'packed');

    await runner
      .update(orders)
      .set({
        fulfillmentStatus: nextStatus,
        updatedAt: new Date(),
      })
      .where(and(eq(orders.id, orderId), eq(orders.organizationId, orgId)));

    return nextStatus;
  }

  async createDraftShipment(orgId: string, payload: {
    scope: 'SINGLE_ORDER' | 'MULTI_ORDER';
    orderIds: string[];
    primaryOrderId?: string;
    createdByUserId?: string | null;
    autoInitializeAllocations?: boolean;
    defaultShipmentCarrier?: string | null;
    carrier?: string | null;
    shippingContext?: ShipmentShippingContext | null;
  }, executor?: DbExecutor) {
    const primaryOrderId = payload.primaryOrderId || payload.orderIds[0];
    if (!primaryOrderId || !payload.orderIds.includes(primaryOrderId)) throw new FulfillmentHttpError(400, 'A linked primary Order is required.', 'INVALID_PRIMARY_ORDER');
    const create = async (tx: DbExecutor) => {
      // Serialize references for a primary order without making the UUID an
      // operator-facing identifier.
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${orgId} || ':' || ${primaryOrderId || ''}))`);
      // Coordinate with method recovery: a Pickup Order cannot acquire a new
      // active DRAFT after recovery has inspected and voided existing drafts.
      const linkedOrders = await tx.select({ id: orders.id, shippingMethod: orders.shippingMethod, carrier: orders.carrier,
        state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
        .from(orders).where(and(eq(orders.organizationId, orgId), inArray(orders.id, payload.orderIds)))
        .orderBy(orders.id).for('no key update', { of: orders });
      if (linkedOrders.length !== payload.orderIds.length) throw new FulfillmentHttpError(404, 'Order not found.', 'ORDER_NOT_FOUND');
      if (linkedOrders.some(order => effectiveOrderFulfillmentMethod(order.shippingMethod) === 'pickup' || isCanceledOrder(order))) {
        throw new FulfillmentHttpError(409, 'A Pickup or canceled Order cannot start a DRAFT shipment. Reload Fulfillment.', 'ORDER_NOT_SHIP_ELIGIBLE');
      }      const safeCreatedByUserId = await resolveExistingActorUserId(tx, payload.createdByUserId);
      const [order] = primaryOrderId ? await tx.select({ orderNumber: orders.orderNumber })
        .from(orders).where(and(eq(orders.id, primaryOrderId), eq(orders.organizationId, orgId))).limit(1) : [];
      const [{ count }] = await tx.select({ count: sql<number>`COUNT(*)::int` }).from(shipments)
        .where(and(eq(shipments.organizationId, orgId), eq(shipments.primaryOrderId, primaryOrderId)));
      const reference = `SH-${order?.orderNumber || 'MULTI'}-${String(Number(count || 0) + 1).padStart(2, '0')}`;
      const carrierSelection = payload.carrier === undefined
        ? inheritedShipmentCarrier(linkedOrders.map(order => effectiveOrderFulfillmentMethod(order.shippingMethod) === 'ship' ? order.carrier : null), payload.defaultShipmentCarrier)
        : { carrier: payload.carrier, carrierSelectionRequired: false };
      const [shipment] = await tx.insert(shipments).values({
        organizationId: orgId, status: 'DRAFT', scope: payload.scope, orderId: primaryOrderId,
        primaryOrderId, shipmentReference: reference, createdByUserId: safeCreatedByUserId,
        carrier: carrierSelection.carrier,
        shippingContext: payload.shippingContext ?? await resolveShipmentShippingContext(orgId, payload.orderIds, tx),
      }).returning();
      if (payload.orderIds.length > 0) {
        await tx.insert(shipmentOrders).values(payload.orderIds.map((orderId) => ({
          organizationId: orgId, shipmentId: shipment.id, orderId,
        }))).onConflictDoNothing();
      }
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId, actorUserId: safeCreatedByUserId, entityType: 'SHIPMENT', entityId: shipment.id,
        eventType: 'SHIPMENT_CREATED', payloadJson: {
          orderIds: payload.orderIds, scope: payload.scope, shipmentReference: reference,
          ...(carrierSelection.carrierSelectionRequired ? { carrierSelectionRequired: true } : {}),
          ...(payload.autoInitializeAllocations ? { autoInitializeAllocations: true } : {}),
        },
      });
      return shipment;
    };
    return executor ? create(executor) : this.dbInstance.transaction(tx => create(tx as unknown as DbExecutor));
  }

  async addOrdersToShipment(orgId: string, shipmentId: string, orderIds: string[]) {
    if (orderIds.length === 0) return;
    await this.dbInstance
      .insert(shipmentOrders)
      .values(orderIds.map((orderId) => ({
        organizationId: orgId,
        shipmentId,
        orderId,
      })))
      .onConflictDoNothing();
  }

  async upsertShipmentItems(orgId: string, shipmentId: string, items: Array<{
    orderId: string;
    orderLineItemId: string;
    quantity: number;
    packageId?: string | null;
  }>) {
    await this.dbInstance
      .delete(shipmentItems)
      .where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId)));

    if (items.length === 0) return;

    await this.dbInstance
      .insert(shipmentItems)
      .values(items.map((item) => ({
        organizationId: orgId,
        shipmentId,
        orderId: item.orderId,
        orderLineItemId: item.orderLineItemId,
        quantity: item.quantity,
        packageId: item.packageId ?? null,
      })));
  }

  async patchDraftShipment(orgId: string, shipmentId: string, patch: {
    carrier?: string | null;
    serviceLevel?: string | null;
    trackingNumber?: string | null;
    shipDate?: Date | null;
    boxCount?: number | null;
    weightLbs?: number | null;
    dimLengthIn?: number | null;
    dimWidthIn?: number | null;
    dimHeightIn?: number | null;
    internalNotes?: string | null;
    shippingContext?: ShipmentShippingContext;
  }, executor: DbExecutor = this.dbInstance) {
    const setPayload: any = {
      updatedAt: new Date(),
    };

    if (patch.carrier !== undefined) setPayload.carrier = patch.carrier;
    if (patch.serviceLevel !== undefined) setPayload.serviceLevel = patch.serviceLevel;
    if (patch.trackingNumber !== undefined) setPayload.trackingNumber = patch.trackingNumber;
    if (patch.shipDate !== undefined) setPayload.shipDate = patch.shipDate;
    if (patch.boxCount !== undefined) setPayload.boxCount = patch.boxCount;
    if (patch.weightLbs !== undefined) setPayload.weightLbs = patch.weightLbs == null ? null : String(patch.weightLbs);
    if (patch.dimLengthIn !== undefined) setPayload.dimLengthIn = patch.dimLengthIn == null ? null : String(patch.dimLengthIn);
    if (patch.dimWidthIn !== undefined) setPayload.dimWidthIn = patch.dimWidthIn == null ? null : String(patch.dimWidthIn);
    if (patch.dimHeightIn !== undefined) setPayload.dimHeightIn = patch.dimHeightIn == null ? null : String(patch.dimHeightIn);
    if (patch.internalNotes !== undefined) setPayload.internalNotes = patch.internalNotes;
    if (patch.shippingContext !== undefined) setPayload.shippingContext = patch.shippingContext;

    const [updated] = await executor
      .update(shipments)
      .set(setPayload)
      .where(and(
        eq(shipments.id, shipmentId),
        eq(shipments.organizationId, orgId),
        eq(shipments.status, 'DRAFT'),
      ))
      .returning();

    return updated || null;
  }

  async lockDraftShipment(orgId: string, shipmentId: string, executor: Pick<DbExecutor, 'select'> = this.dbInstance, trackingOnly = false, lock = true) {
    const query = executor.select().from(shipments).where(and(
      eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId),
    ));
    const [shipment] = await (lock ? query.for('update') : query).limit(1);
    if (!shipment) throw new FulfillmentHttpError(404, 'Shipment not found', 'NOT_FOUND');
    if (shipment.status !== 'DRAFT') throw new FulfillmentHttpError(409, 'Only DRAFT shipments are editable. Completed shipment evidence is immutable.', 'INVALID_STATE');
    const [label] = await executor.select({ id: upsLabelPurchases.id }).from(upsLabelPurchases).where(and(
      eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
      inArray(upsLabelPurchases.status, ['REQUESTING', 'UNCERTAIN', 'MAPPING_REQUIRED', 'VOID_REQUESTING', 'VOID_UNCERTAIN', ...(trackingOnly ? [] : ['PURCHASED'])] as Array<typeof upsLabelPurchases.$inferSelect.status>),
    )).limit(1);
    if (label) throw new FulfillmentHttpError(409, 'A UPS label purchase exists or may have succeeded. Resolve or void it before editing this draft.', 'UPS_LABEL_LOCKED');
    return shipment;
  }

  async saveDraftShipment(orgId: string, shipmentId: string, input: {
    patch: Parameters<ShipmentRepo['patchDraftShipment']>[2];
    packages?: Parameters<ShipmentRepo['patchDraftShipmentPackages']>[2];
    items?: Parameters<ShipmentRepo['replaceDraftShipmentItems']>[2];
    initializeAllocations?: true;
    packageTracking?: ManualPackageTracking[];
    actorUserId?: string | null;
    expectedUpdatedAt?: string;
    clientRequestId?: string;
  }) {
    await this.dbInstance.transaction(async tx => {
      const shipment = await this.lockDraftShipment(orgId, shipmentId, tx, input.packageTracking !== undefined);
      const requestHash = input.clientRequestId ? createHash('sha256').update(JSON.stringify({
        patch: input.patch, packages: input.packages, items: input.items, packageTracking: input.packageTracking,
        expectedUpdatedAt: input.expectedUpdatedAt, initializeAllocations: input.initializeAllocations,
      })).digest('hex') : null;
      if (input.clientRequestId) {
        const [prior] = await tx.select({ payloadJson: fulfillmentEvents.payloadJson }).from(fulfillmentEvents).where(and(
          eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityType, 'SHIPMENT'),
          eq(fulfillmentEvents.entityId, shipmentId), eq(fulfillmentEvents.eventType, 'SHIPMENT_UPDATED'),
          sql`${fulfillmentEvents.payloadJson}->>'clientRequestId' = ${input.clientRequestId}`,
        )).limit(1);
        if (prior) {
          if ((prior.payloadJson as Record<string, unknown>)?.requestHash !== requestHash) throw new FulfillmentHttpError(409,
            'This draft save identity was already used for different details. Reload the shipment.', 'DRAFT_REQUEST_ID_REUSED');
          return;
        }
      }
      if (input.expectedUpdatedAt && shipment.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new FulfillmentHttpError(409,
        'This shipment changed after you opened it. Your edits are still on this page; reload before saving over newer work.', 'DRAFT_STALE');
      if (input.packageTracking) {
        await patchPackageTracking(tx, orgId, shipmentId, input.packageTracking, input.actorUserId ?? null);
      } else {
        const links = await tx.select({ orderId: shipmentOrders.orderId }).from(shipmentOrders).where(and(
        eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, shipmentId),
        ));
        const ids = links.map(link => link.orderId);
        const shippingContext = validateShipmentShippingContext(input.patch.shippingContext ?? shipment.shippingContext
          ?? await resolveShipmentShippingContext(orgId, ids, tx as any), ids);
        const carrier = input.patch.carrier === undefined ? undefined : normalizeShippingCarrier(input.patch.carrier);
        if (carrier !== undefined && carrier !== normalizeShippingCarrier(shipment.carrier)) {
          const now = new Date();
          await tx.update(upsShipmentRateQuotes).set({ expiresAt: now }).where(and(eq(upsShipmentRateQuotes.organizationId, orgId),
            eq(upsShipmentRateQuotes.shipmentId, shipmentId), gt(upsShipmentRateQuotes.expiresAt, now)));
        }
        await this.patchDraftShipment(orgId, shipmentId, { ...input.patch, carrier, shippingContext }, tx as any);
        if (input.packages) await this.patchDraftShipmentPackages(orgId, shipmentId, input.packages, tx as any);
        if (input.items) {
          const replacement = await this.replaceDraftShipmentItems(orgId, shipmentId, input.items, tx as any);
          if (!replacement.ok) throw new FulfillmentHttpError(409, replacement.message, replacement.code);
        }
        if (input.initializeAllocations) {
          const packageId = await this.getPendingInitialPackage(orgId, shipmentId, tx);
          if (!packageId) throw new FulfillmentHttpError(409,
            'This draft is no longer awaiting its initial allocations. Reload to review the saved quantities.', 'DRAFT_STALE');
          if (!await this.allocateRemainingToPackage(orgId, shipmentId, packageId, tx)) throw new FulfillmentHttpError(409,
            'No ready, unreserved units are available to allocate. Reload to check current availability.', 'QTY_NOT_READY');
        }
      }
      // Millisecond-monotonic revision for browser compare-and-save, including
      // rapid sequential edits that can otherwise share a Date.now() value.
      await tx.update(shipments).set({ updatedAt: new Date(Math.max(Date.now(), shipment.updatedAt.getTime() + 1)) }).where(and(
        eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId), eq(shipments.status, 'DRAFT'),
      ));
      await this.insertEvent(orgId, input.actorUserId ?? null, 'SHIPMENT', shipmentId, 'SHIPMENT_UPDATED', {
        hasItemsUpdate: input.items !== undefined || input.initializeAllocations === true,
        hasShippingContextUpdate: input.patch.shippingContext !== undefined,
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId, requestHash } : {}),
      }, tx);
    });
    return this.getShipmentById(orgId, shipmentId);
  }

  /** Replace draft allocations atomically, after proving every submitted line
   * belongs to the tenant, shipment order set, and (when provided) package. */
  async replaceDraftShipmentItems(orgId: string, shipmentId: string, items: Array<{
    orderId: string; orderLineItemId: string; quantity: number; packageId?: string | null;
  }>, executor?: DbExecutor, previewOnly = false) {
    const replace = async (tx: DbExecutor) => {
      await this.lockDraftShipment(orgId, shipmentId, tx);
      const [shipment] = await tx.select({ id: shipments.id, repackSourceId: repackSourceSql }).from(shipments).where(and(
        eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT'),
      )).for('update').limit(1);
      if (!shipment) return { ok: false as const, code: 'INVALID_STATE', message: 'Only DRAFT shipments are editable' };
      const orderLinks = await tx.select({ orderId: shipmentOrders.orderId }).from(shipmentOrders).where(and(
        eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, shipmentId),
      ));
      const allowedOrderIds = new Set(orderLinks.map((row) => row.orderId));
      const ids = Array.from(new Set(items.map((item) => item.orderLineItemId)));
      if (ids.length) await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${inArray(orderLineItems.id, ids)} ORDER BY ${orderLineItems.id} FOR UPDATE`);
      const lineRows = ids.length ? await tx.select({ id: orderLineItems.id, orderId: orderLineItems.orderId, quantity: orderLineItems.quantity })
        .from(orderLineItems).innerJoin(orders, eq(orders.id, orderLineItems.orderId))
        .where(and(eq(orders.organizationId, orgId), inArray(orderLineItems.id, ids))) : [];
      const lines = new Map(lineRows.map((line) => [line.id, line]));
      const packageIds = Array.from(new Set(items.map((item) => item.packageId).filter((id): id is string => !!id)));
      const packages = packageIds.length ? await tx.select({ id: shipmentPackages.id }).from(shipmentPackages).where(and(
        eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId), inArray(shipmentPackages.id, packageIds),
      )) : [];
      const validPackageIds = new Set(packages.map((entry) => entry.id));
      for (const item of items) {
        const line = lines.get(item.orderLineItemId);
        if (!line || line.orderId !== item.orderId || !allowedOrderIds.has(item.orderId)) {
          return { ok: false as const, code: 'INVALID_SHIPMENT_ITEM', message: 'A shipment item does not belong to this shipment order' };
        }
        if (item.packageId && !validPackageIds.has(item.packageId)) {
          return { ok: false as const, code: 'INVALID_PACKAGE', message: 'A shipment item references a package outside this shipment' };
        }
        if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
          return { ok: false as const, code: 'INVALID_QUANTITY', message: 'Shipment quantities must be positive whole numbers; remove an allocation to save zero.' };
        }
      }
      if (shipment.repackSourceId) await assertRepackAllocations(tx, orgId, shipment.repackSourceId, items, false);
      const eligible = ids.length ? await new FulfillmentDashboardRepo(tx as any).listLineEligibility(orgId, {
        lineItemIds: ids, excludeShipmentId: shipmentId, lockStock: true,
      }) : [];
      const stockByLine = new Map(eligible.map(line => [line.id, line.stock]));
      const heldStock = ids.length ? await tx.select({
        lineId: shipmentItems.orderLineItemId, materialId: shipmentItems.stockMaterialId,
      }).from(shipmentItems).where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId),
        inArray(shipmentItems.orderLineItemId, ids), sql`${shipmentItems.stockMaterialId} is not null`)) : [];
      if (heldStock.some(item => item.materialId != null && item.materialId !== stockByLine.get(item.lineId)?.materialId)) {
        return { ok: false as const, code: 'STOCK_CONFIGURATION_CHANGED', message: 'Stock configuration changed. Remove the existing allocation and reload before assigning this item.' };
      }
      // The line locks above serialize competing draft saves. A DRAFT owns a
      // reservation only while it remains DRAFT; shipped quantities are already
      // represented by the canonical eligibility projection.
      const reservedElsewhere = await this.listDraftReservationQuantities(orgId, ids, shipmentId, tx);
      const totals = new Map<string, number>();
      for (const item of items) totals.set(item.orderLineItemId, (totals.get(item.orderLineItemId) ?? 0) + item.quantity);
      for (const [id, quantity] of Array.from(totals.entries())) {
        const line = eligible.find(entry => entry.id === id);
        if (!line?.projection.requiresFulfillment) return { ok: false as const, code: 'LINE_NOT_FULFILLABLE', message: 'Shipment quantities require a physical fulfillment line item.' };
        const otherDrafts = reservedElsewhere.get(id) ?? 0;
        if (quantity + otherDrafts > line.projection.remainingQuantity) return { ok: false as const,
          code: otherDrafts > 0 ? 'QTY_RESERVED' : 'QTY_EXCEEDS_ORDER',
          message: otherDrafts > 0 ? 'Another DRAFT shipment reserves some of this line. Reload quantities and choose an available amount.'
            : 'Shipment quantity exceeds the remaining order quantity for this line.' };
        if (quantity + otherDrafts > line.projection.readyWaitingQuantity) return { ok: false as const,
          code: 'QTY_NOT_READY', message: 'Shipment quantity exceeds the ready, unreserved quantity for this line.' };
      }
      if (!stockAllocationFits(Array.from(totals, ([id, quantity]) => ({ stock: stockByLine.get(id), quantity })))) {
        return { ok: false as const, code: 'STOCK_UNAVAILABLE', message: 'The shipment allocations exceed the available stock shared by these lines.' };
      }
      if (previewOnly) return { ok: true as const };
      await tx.delete(shipmentItems).where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId)));
      if (items.length) await tx.insert(shipmentItems).values(items.map((item) => ({
        organizationId: orgId, shipmentId, orderId: item.orderId, orderLineItemId: item.orderLineItemId,
        quantity: item.quantity, packageId: item.packageId ?? null,
        stockMaterialId: stockByLine.get(item.orderLineItemId)?.materialId ?? null,
      })));
      return { ok: true as const };
    };
    return executor ? replace(executor) : this.dbInstance.transaction(tx => replace(tx as any));
  }

  async listDraftReservationQuantities(orgId: string, lineItemIds: string[], excludeShipmentId?: string,
    executor: Pick<DbExecutor, 'select'> = this.dbInstance): Promise<Map<string, number>> {
    if (!lineItemIds.length) return new Map();
    const rows = await executor.select({ lineItemId: shipmentItems.orderLineItemId,
      quantity: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int` })
      // A replacement reserves its original quantity while boxes are edited,
      // including any units temporarily removed from an individual box.
      .from(shipmentItems).innerJoin(shipments, sql`${shipmentItems.shipmentId} = coalesce(${repackSourceSql}, ${shipments.id})`)
      .where(and(eq(shipmentItems.organizationId, orgId), eq(shipments.organizationId, orgId),
        eq(shipments.status, 'DRAFT'), inArray(shipmentItems.orderLineItemId, lineItemIds),
        ...(excludeShipmentId ? [ne(shipments.id, excludeShipmentId)] : [])))
      .groupBy(shipmentItems.orderLineItemId);
    return new Map(rows.map(row => [row.lineItemId, Number(row.quantity)]));
  }

  async listShipmentPackages(orgId: string, shipmentId: string) {
    return this.dbInstance.select().from(shipmentPackages).where(and(
      eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId),
    )).orderBy(shipmentPackages.ordinal);
  }

  async createShipmentPackage(orgId: string, shipmentId: string, payload: {
    weightLbs?: number | null; dimLengthIn?: number | null; dimWidthIn?: number | null; dimHeightIn?: number | null;
    upsPackagingType?: '02' | '21'; notes?: string | null;
  }, executor?: DbExecutor) {
    const create = async (tx: DbExecutor) => {
      const shipment = await this.lockDraftShipment(orgId, shipmentId, tx);
      const [{ count, maxOrdinal }] = await tx.select({ count: sql<number>`COUNT(*)::int`, maxOrdinal: sql<number>`COALESCE(MAX(${shipmentPackages.ordinal}), 0)::int` }).from(shipmentPackages).where(and(
        eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId),
      ));
      const ordinal = Number(maxOrdinal || 0) + 1;
      const [created] = await tx.insert(shipmentPackages).values({
        organizationId: orgId, shipmentId, ordinal, packageReference: `${shipment.shipmentReference || `SH-${shipmentId.slice(0, 8)}`}-P${ordinal}`,
        weightLbs: payload.weightLbs == null ? null : String(payload.weightLbs), dimLengthIn: payload.dimLengthIn == null ? null : String(payload.dimLengthIn),
        dimWidthIn: payload.dimWidthIn == null ? null : String(payload.dimWidthIn), dimHeightIn: payload.dimHeightIn == null ? null : String(payload.dimHeightIn),
        upsPackagingType: payload.upsPackagingType ?? '02', notes: payload.notes ?? null,
      }).returning();
      const shipmentUpdatedAt = new Date(Math.max(Date.now(), shipment.updatedAt.getTime() + 1));
      await tx.update(shipments).set({ boxCount: Number(count || 0) + 1, updatedAt: shipmentUpdatedAt }).where(and(
        eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId), eq(shipments.status, 'DRAFT'),
      ));
      return { ...created, shipmentUpdatedAt };
    };
    return executor ? create(executor) : this.dbInstance.transaction(tx => create(tx as any));
  }

  async getPendingInitialPackage(orgId: string, shipmentId: string, tx: Pick<DbExecutor, 'select'> = this.dbInstance) {
    // An empty allocation is also how a saved zero is represented. Require
    // creation-time opt-in and rule out an allocation save before filling it.
    const events = and(eq(fulfillmentEvents.organizationId, orgId),
      eq(fulfillmentEvents.entityType, 'SHIPMENT'), eq(fulfillmentEvents.entityId, shipmentId));
    const packages = await tx.select({ id: shipmentPackages.id, ordinal: shipmentPackages.ordinal }).from(shipmentPackages).where(and(
      eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId),
      sql`exists (select 1 from ${fulfillmentEvents} where ${events}
        and ${fulfillmentEvents.eventType} = 'SHIPMENT_CREATED'
        and ${fulfillmentEvents.payloadJson}->>'autoInitializeAllocations' = 'true')`,
      sql`not exists (select 1 from ${fulfillmentEvents} where ${events}
        and ${fulfillmentEvents.eventType} = 'SHIPMENT_UPDATED'
        and ${fulfillmentEvents.payloadJson}->>'hasItemsUpdate' = 'true')`,
      sql`not exists (select 1 from ${shipmentItems} where ${shipmentItems.organizationId} = ${orgId}
        and ${shipmentItems.shipmentId} = ${shipmentId})`,
    )).limit(2);
    return packages.length === 1 && packages[0].ordinal === 1 ? packages[0].id : null;
  }

  async allocateRemainingToPackage(orgId: string, shipmentId: string, packageId: string, tx: Pick<DbExecutor, 'select' | 'insert'>,
    scope: 'initial' | 'packed_lines' = 'initial') {
    const shipment = await this.lockDraftShipment(orgId, shipmentId, tx);
    const [packageRow] = await tx.select({ id: shipmentPackages.id }).from(shipmentPackages).where(and(
      eq(shipmentPackages.id, packageId), eq(shipmentPackages.shipmentId, shipmentId), eq(shipmentPackages.organizationId, orgId),
    )).limit(1);
    if (!packageRow) throw new FulfillmentHttpError(409, 'The box does not belong to this shipment.', 'INVALID_PACKAGE');
    const [repack] = await tx.select({ sourceId: repackSourceSql }).from(shipments)
      .where(and(eq(shipments.id, shipment.id), eq(shipments.organizationId, orgId)));
    // Replacements must preserve their exact source evidence.
    if (repack?.sourceId) return 0;

    const additions = (await this.planRemainingPackageAllocations(orgId, shipmentId, scope, tx, true)).map(row => ({ ...row, organizationId: orgId, shipmentId, packageId }));
    if (additions.length) await tx.insert(shipmentItems).values(additions);
    return additions.length;
  }

  async planRemainingPackageAllocations(orgId: string, shipmentId: string, scope: 'initial'|'packed_lines', tx: Pick<DbExecutor,'select'> = this.dbInstance, lock = false) {
    const links = await tx.select({ orderId: shipmentOrders.orderId }).from(shipmentOrders).where(and(
        eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, shipmentId),
    ));
    const orderIds = links.map(link => link.orderId);
    if (lock) await this.lockAllocationLines(orgId, orderIds, tx);
    let lines = await new FulfillmentDashboardRepo(this.dbInstance).listLineEligibility(orgId, { orderIds, lockStock: lock }, tx);
    if (scope === 'packed_lines') {
      // Adding a box can split already packed lines. A line with no saved
      // units may have been deliberately omitted, including after a reload.
      const packed = await tx.select({ id: shipmentItems.orderLineItemId }).from(shipmentItems).where(and(
        eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId), gt(shipmentItems.quantity, 0),
      ));
      const packedIds = new Set(packed.map(line => line.id));
      lines = lines.filter(line => packedIds.has(line.id));
    }
    const reserved = await this.listDraftReservationQuantities(orgId, lines.map(line => line.id), undefined, tx);
    // All drafts, including this one, already own their saved quantities.
    return remainingPackageAllocations(lines, reserved);
  }

  private async lockAllocationLines(orgId: string, orderIds: string[], tx: Pick<DbExecutor, 'select'>) {
    if (!orderIds.length) return;
    await tx.select({ id: orderLineItems.id }).from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId)).where(and(
        eq(orders.organizationId, orgId), inArray(orderLineItems.orderId, orderIds),
      )).orderBy(orderLineItems.id).for('update', { of: orderLineItems });
  }

  async patchDraftShipmentPackages(orgId: string, shipmentId: string, packages: Array<{
    id: string; upsPackagingType?: '02' | '21'; weightLbs?: number | null; dimLengthIn?: number | null; dimWidthIn?: number | null; dimHeightIn?: number | null; notes?: string | null;
  }>, executor?: DbExecutor) {
    if (!packages.length) return;
    const patch = async (tx: DbExecutor) => {
      await this.lockDraftShipment(orgId, shipmentId, tx);
      const existing = await tx.select({ id: shipmentPackages.id }).from(shipmentPackages).where(and(
        eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId),
      ));
      const existingIds = new Set(existing.map((entry) => entry.id));
      if (packages.some((item) => !existingIds.has(item.id))) {
        throw new FulfillmentHttpError(400, 'A package does not belong to this draft shipment', 'INVALID_PACKAGE');
      }
      for (const item of packages) {
        const values: Record<string, unknown> = { updatedAt: new Date() };
        for (const key of ['weightLbs', 'dimLengthIn', 'dimWidthIn', 'dimHeightIn'] as const) {
          if (item[key] !== undefined) values[key] = item[key] == null ? null : String(item[key]);
        }
        if (item.notes !== undefined) values.notes = item.notes;
        if (item.upsPackagingType !== undefined) values.upsPackagingType = item.upsPackagingType;
        await tx.update(shipmentPackages).set(values).where(and(eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId), eq(shipmentPackages.id, item.id)));
      }
      await tx.update(shipments).set({ boxCount: existing.length, updatedAt: new Date() }).where(and(
        eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId), eq(shipments.status, 'DRAFT'),
      ));
    };
    if (executor) await patch(executor);
    else await this.dbInstance.transaction(tx => patch(tx as any));
  }

  async deleteShipmentPackage(orgId: string, shipmentId: string, packageId: string, executor?: DbExecutor) {
    const remove = async (tx: DbExecutor) => {
      await this.lockDraftShipment(orgId, shipmentId, tx);
      const [allocated] = await tx.select({ id: shipmentItems.id }).from(shipmentItems).where(and(
        eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId),
        eq(shipmentItems.packageId, packageId))).limit(1);
      if (allocated) throw new FulfillmentHttpError(409,
        'Move or remove the quantities assigned to this box before removing it.', 'PACKAGE_HAS_ALLOCATIONS');
      const [savedLabel] = await tx.select({ id: upsPackageLabels.id }).from(upsPackageLabels).where(and(
        eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.packageId, packageId))).limit(1);
      if (savedLabel) throw new FulfillmentHttpError(409,
        'This box has saved UPS label history. Keep it and create a separate shipment for replacement work.', 'PACKAGE_HAS_LABEL_HISTORY');
      const [deleted] = await tx.delete(shipmentPackages).where(and(eq(shipmentPackages.id, packageId), eq(shipmentPackages.shipmentId, shipmentId), eq(shipmentPackages.organizationId, orgId))).returning();
      if (!deleted) return null;
      const [{ count }] = await tx.select({ count: sql<number>`COUNT(*)::int` }).from(shipmentPackages).where(and(
        eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId),
      ));
      await tx.update(shipments).set({ boxCount: Number(count || 0), updatedAt: new Date() }).where(and(
        eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId), eq(shipments.status, 'DRAFT'),
      ));
      return deleted;
    };
    return executor ? remove(executor) : this.dbInstance.transaction(tx => remove(tx as any));
  }

  private async shippingPlan(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], orgId: string, shipmentId: string, lock: boolean, options: ShipmentConfirmationOptions, pendingUpsLabels?: PendingUpsLabels) {
      if (lock) await tx.execute(sql`
        SELECT ${shipments.id}
        FROM ${shipments}
        WHERE ${shipments.id} = ${shipmentId}
          AND ${shipments.organizationId} = ${orgId}
        FOR UPDATE
      `);

      const [shipment] = await tx
        .select({ ...getTableColumns(shipments), repackSourceId: repackSourceSql, carrierSelectionRequired: carrierSelectionRequiredSql })
        .from(shipments)
        .where(and(eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId)))
        .limit(1);

      if (!shipment) return { ok: false as const, code: 'NOT_FOUND', message: 'Shipment not found' };
      if (options.clientRequestId) {
        const [replay] = await tx.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.organizationId, orgId),
          eq(fulfillmentEvents.entityId, shipmentId), eq(fulfillmentEvents.eventType, 'SHIPMENT_SHIPPED'),
          sql`${fulfillmentEvents.payloadJson}->>'clientRequestId' = ${options.clientRequestId}`)).limit(1);
        if (replay) return { ok: true as const, shipment, replayed: true, repackSourceId: shipment.repackSourceId };
      }
      if (shipment.status !== 'DRAFT') return { ok: false as const, code: 'INVALID_STATE', message: 'Only DRAFT shipments can be marked SHIPPED' };
      if (shipment.carrierSelectionRequired) return {
        ok: false as const, code: 'SHIPMENT_CARRIER_REQUIRED', message: chooseShipmentCarrierMessage,
      };
      if (options.expectedUpdatedAt && new Date(shipment.updatedAt).toISOString() !== options.expectedUpdatedAt) return {
        ok: false as const, code: 'SHIPMENT_CHANGED', message: 'Shipment details or allocations changed after review. Preview the bulk action again.' };
      const [unresolvedUps] = await tx.select({ id: upsLabelPurchases.id }).from(upsLabelPurchases).where(and(
        eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
        inArray(upsLabelPurchases.status, ['REQUESTING', 'UNCERTAIN', 'MAPPING_REQUIRED', 'VOID_REQUESTING', 'VOID_UNCERTAIN']))).limit(1);
      if (unresolvedUps) return { ok: false as const, code: 'UPS_LABEL_UNRESOLVED',
        message: 'Resolve the UPS label purchase or void outcome before marking this shipment shipped.' };
      const [activeUpsLabel] = await tx.select({ id: upsLabelPurchases.id, environment: upsLabelPurchases.environment, providerShipmentId: upsLabelPurchases.providerShipmentId })
        .from(upsLabelPurchases).where(and(eq(upsLabelPurchases.organizationId, orgId),
          eq(upsLabelPurchases.shipmentId, shipmentId), eq(upsLabelPurchases.status, 'PURCHASED'))).limit(1);
      if (options.confirmingUpsPurchaseId && activeUpsLabel?.id !== options.confirmingUpsPurchaseId)
        throw new FulfillmentHttpError(409, 'The purchased label is no longer active for this shipment.', 'UPS_LABEL_NOT_DISPATCHABLE');
      if (activeUpsLabel && activeUpsLabel.environment !== 'live')
        return { ok: false as const, code: 'UPS_LABEL_NOT_DISPATCHABLE',
          message: 'A test or historically unverified UPS label cannot dispatch a real shipment. Obtain a verified live label.' };
      const draftItems = await tx
        .select()
        .from(shipmentItems)
        .where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId)));

      if (draftItems.length === 0) {
        return { ok: false as const, code: 'EMPTY_SHIPMENT', message: 'Shipment must include at least one item before shipping' };
      }

      const packages = await tx.select({ id: shipmentPackages.id, manualTrackingCarrier: shipmentPackages.manualTrackingCarrier,
        manualTrackingNumber: shipmentPackages.manualTrackingNumber }).from(shipmentPackages)
        .where(and(eq(shipmentPackages.organizationId, orgId), eq(shipmentPackages.shipmentId, shipmentId)));
      const packageIds = new Set(packages.map(pkg => pkg.id));
      if (draftItems.some(item => !Number.isInteger(item.quantity) || item.quantity <= 0 || !item.packageId || !packageIds.has(item.packageId))) {
        return { ok: false as const, code: 'INVALID_PACKAGE_ALLOCATION', message: 'Every shipped quantity must be allocated to a package in this shipment.' };
      }
      if (shipment.repackSourceId) {
        await assertRepackAllocations(tx, orgId, shipment.repackSourceId, draftItems, true);
      }
      const manual = packages.filter(pkg => pkg.manualTrackingCarrier && pkg.manualTrackingNumber);
      const covered = new Set(manual.map(pkg => pkg.id));
      const trackingEntries = manual.map(pkg => ({ carrier: pkg.manualTrackingCarrier!, number: pkg.manualTrackingNumber! }));
      if (activeUpsLabel) {
        const labels = await tx.select({ packageId: upsPackageLabels.packageId, trackingNumber: upsPackageLabels.trackingNumber })
          .from(upsPackageLabels).where(and(eq(upsPackageLabels.organizationId, orgId), eq(upsPackageLabels.purchaseId, activeUpsLabel.id)));
        const seen = new Set(manual.filter(pkg => pkg.manualTrackingCarrier === 'UPS').map(pkg => pkg.manualTrackingNumber));
        if (!labels.length || activeUpsLabel.providerShipmentId !== shipment.carrierShipmentId || labels.some(label => {
          const number = normalizeTrackingNumber(label.trackingNumber);
          if (!label.packageId || !packageIds.has(label.packageId) || covered.has(label.packageId) || seen.has(number) ||
            !isDispatchableUpsLabel(activeUpsLabel.environment, number)) return true;
          covered.add(label.packageId); seen.add(number); trackingEntries.push({ carrier: 'UPS', number }); return false;
        })) throw new FulfillmentHttpError(409, 'Resolve the UPS label and box mapping before marking this shipment shipped.', 'UPS_LABEL_NOT_DISPATCHABLE');
      }
      if (pendingUpsLabels) {
        for (const id of pendingUpsLabels.packageIds) {
          if (!packageIds.has(id) || covered.has(id)) throw new FulfillmentHttpError(409,
            'The boxes that need UPS labels changed. Review the shipment again.', 'UPS_RATE_STALE');
          covered.add(id);
        }
      }
      if (manual.length || activeUpsLabel || pendingUpsLabels || shipment.repackSourceId) {
        if (covered.size !== packages.length || new Set(draftItems.map(item => item.packageId)).size !== packages.length) {
          throw new FulfillmentHttpError(409, 'Allocate units to every box and save its external tracking or active purchased label before shipping.',
            shipment.repackSourceId ? 'REPACK_LABELS_REQUIRED' : 'PACKAGE_TRACKING_REQUIRED');
        }
      } else {
        const [recordedLabel] = shipment.carrierShipmentId ? await tx.select({ id: upsLabelPurchases.id }).from(upsLabelPurchases).where(and(
          eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, shipmentId),
          eq(upsLabelPurchases.providerShipmentId, shipment.carrierShipmentId),
        )).limit(1) : [];
        if (recordedLabel || (trackingCarrier(shipment.carrier) &&
          (!shipment.trackingNumber?.trim() || isUpsPlaceholderTracking(shipment.trackingNumber)))) {
          throw new FulfillmentHttpError(409, 'Save valid package tracking or obtain an active carrier label before shipping.', 'UPS_LABEL_NOT_DISPATCHABLE');
        }
      }

      const linksQuery = tx.select({ orderId: shipmentOrders.orderId, shippingMethod: orders.shippingMethod,
        state: orders.state, status: orders.status, canceledAt: orders.canceledAt }).from(shipmentOrders)
        .innerJoin(orders, eq(orders.id, shipmentOrders.orderId)).where(and(
          eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, shipmentId), eq(orders.organizationId, orgId),
        )).orderBy(orders.id);
      const links = await (lock ? linksQuery.for('no key update', { of: orders }) : linksQuery);
      const linkedOrderIds = links.map(link => link.orderId);
      if (links.some(link => isCanceledOrder(link))) throw new FulfillmentHttpError(409, 'Cancelled Orders cannot be marked shipped.', 'ORDER_CANCELLED');
      if (links.some(link => link.shippingMethod === 'pickup')) throw new FulfillmentHttpError(409, 'An Order is currently Pickup. Correct its fulfillment method before shipping.', 'FULFILLMENT_METHOD_MISMATCH');
      if (draftItems.some(item => !linkedOrderIds.includes(item.orderId))) throw new FulfillmentHttpError(409, 'A shipment allocation is not linked to this shipment.', 'INVALID_SHIPMENT_ITEM');
      if (!shipment.repackSourceId) await assertChangedOrderShippingBilled(tx, orgId, linkedOrderIds,
        activeUpsLabel && manual.length === 0 ? activeUpsLabel.id : undefined,
        pendingUpsLabels?.externalPayer === true && manual.length === 0);

      const draftByLineItem = new Map<string, number>();
      for (const item of draftItems) {
        const prev = draftByLineItem.get(item.orderLineItemId) || 0;
        draftByLineItem.set(item.orderLineItemId, prev + item.quantity);
      }

      const lineItemIds = Array.from(draftByLineItem.keys());
      if (lock && lineItemIds.length > 0) await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${inArray(orderLineItems.id, lineItemIds)} ORDER BY ${orderLineItems.id} FOR UPDATE`);
      // Re-read canonical net quantities under the same line locks used by
      // pickup and administrative corrections; draft data is not authority.
      const eligibleLines = await new FulfillmentDashboardRepo(tx as any).listLineEligibility(orgId, {
        lineItemIds, excludeShipmentId: shipmentId, lockStock: lock,
      });
      const byId = new Map(eligibleLines.map(line => [line.id, line]));
      const otherDrafts = eligibleLines.some(line => line.stock)
        ? await this.listDraftReservationQuantities(orgId, lineItemIds, shipmentId, tx as unknown as DbExecutor) : new Map<string, number>();
      for (const [lineItemId, draftQty] of Array.from(draftByLineItem.entries())) {
        const line = byId.get(lineItemId);
        if (!line || !line.projection.requiresFulfillment || draftItems.some(item => item.orderLineItemId === lineItemId && item.orderId !== line.orderId)) {
          return { ok: false as const, code: 'LINE_ITEM_NOT_FOUND', message: 'A shipment line does not belong to its Order.' };
        }
        if (draftQty > line.projection.remainingQuantity) {
          return { ok: false as const, code: 'QTY_EXCEEDS_ORDER', message: 'Shipment quantity exceeds the remaining order quantity.' };
        }
        if (draftItems.some(item => item.orderLineItemId === lineItemId && item.stockMaterialId && item.stockMaterialId !== line.stock?.materialId)) {
          return { ok: false as const, code: 'STOCK_CONFIGURATION_CHANGED', message: 'Stock configuration changed. Remove the existing allocation and reload before shipping.' };
        }
        if (draftQty + (line.stock ? otherDrafts.get(lineItemId) ?? 0 : 0) > line.projection.readyWaitingQuantity) {
          return { ok: false as const, code: 'QTY_NOT_READY', message: 'Shipment quantity exceeds the ready quantity for this line.' };
        }
        if ((options.requireProductionComplete || shipment.repackSourceId) && draftQty > line.projection.productionCompleteQuantity - line.projection.operationallyFulfilledQuantity) {
          return { ok: false as const, code: 'PRODUCTION_NOT_COMPLETE', message: 'Production completion changed. Resolve production before shipping.' };
        }
      }
      if (!stockAllocationFits(Array.from(draftByLineItem, ([id, quantity]) => ({ stock: byId.get(id)?.stock, quantity })))) {
        return { ok: false as const, code: 'STOCK_UNAVAILABLE', message: 'Available stock changed since packing. Review the shipment quantities.' };
      }

      const shippingContext = validateShipmentShippingContext(shipment.shippingContext
        ?? await resolveShipmentShippingContext(orgId, linkedOrderIds, tx as any), linkedOrderIds, true);
      const now = new Date();
      const finalShipDate = shipmentDateValue(shipment.shipDate ?? now);
      // The source reads the final date/context and exact saved allocations in
      // this transaction; failed capture rolls back every shipping write.
      const carriers = Array.from(new Set(trackingEntries.map(entry => entry.carrier)));
      const trackingProjection = trackingEntries.length ? {
        carrier: carriers.length === 1 ? carriers[0] : null,
        trackingNumber: trackingEntries.length === 1 ? trackingEntries[0].number : null,
      } : {};
      return { ok: true as const, plan: { shipment, draftItems, draftByLineItem, eligibleLines, byId, shippingContext, now, finalShipDate, trackingProjection, trackingEntries, packages, linkedOrderIds } };
  }

  async validateDispatchBeforeUpsPurchase(orgId: string, shipmentId: string, pendingLabels: PendingUpsLabels) {
    const result = await this.shippingPlan(this.dbInstance as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0],
      orgId, shipmentId, false, {}, pendingLabels);
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 409, result.message, result.code);
    if (!result.plan) throw new FulfillmentHttpError(409, 'Shipment already dispatched', 'INVALID_STATE');
    const dashboard = new FulfillmentDashboardRepo(this.dbInstance);
    for (const orderId of result.plan.linkedOrderIds) {
      await dashboard.previewOperationalCompletion(orgId, orderId, result.plan.draftByLineItem);
    }
    await getShippingDocumentSource(orgId, shipmentId, this.dbInstance as typeof db, { captureForShipping: true });
  }

  async previewDispatch(orgId: string, shipmentId: string) {
    const result = await this.shippingPlan(this.dbInstance as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0], orgId, shipmentId, false, {});
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 400, result.message, result.code);
    if (!result.plan) throw new FulfillmentHttpError(409, 'Shipment already dispatched', 'INVALID_STATE');
    const { shipment, shippingContext, finalShipDate, draftItems, eligibleLines, packages, linkedOrderIds } = result.plan;
    return { shipmentId, revision: shipment.updatedAt.toISOString(), shippingContext, shipDate: finalShipDate?.toISOString().slice(0,10),
      carrier: shipment.carrier, trackingNumber: shipment.trackingNumber, packages: [...packages].sort((a,b) => a.id.localeCompare(b.id)),
      tracking: [...result.plan.trackingEntries].sort((a,b) => a.number.localeCompare(b.number)),
      allocations: draftItems.map(i => ({ orderId: i.orderId, lineId: i.orderLineItemId, packageId: i.packageId, quantity: i.quantity })).sort((a,b) => `${a.lineId}:${a.packageId}`.localeCompare(`${b.lineId}:${b.packageId}`)),
      prerequisites: eligibleLines.map(line => ({ lineId: line.id, ready: line.projection.readyWaitingQuantity, remaining: line.projection.remainingQuantity, stock: line.stock ?? null })).sort((a,b) => a.lineId.localeCompare(b.lineId)),
      operationalCompletion: await Promise.all(linkedOrderIds.map(orderId => new FulfillmentDashboardRepo(this.dbInstance).previewOperationalCompletion(orgId, orderId, result.plan.draftByLineItem))),
      billingAndClosureOrderIds: shipment.repackSourceId ? [] : linkedOrderIds };
  }

  async markShipped(orgId: string, shipmentId: string, actorUserId?: string | null, options: ShipmentConfirmationOptions = {}) {
    const ship = () => withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const result = await this.shippingPlan(tx, orgId, shipmentId, true, options);
      if (!result.ok || !result.plan) return result;
      const { shipment, draftItems, draftByLineItem, eligibleLines, byId, shippingContext, now, finalShipDate, trackingProjection } = result.plan;
      await tx.update(shipments).set({ shippingContext, shipDate: finalShipDate, ...trackingProjection }).where(and(
        eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT'),
      ));
      const documentSnapshot = await getShippingDocumentSource(orgId, shipmentId, tx as any, { captureForShipping: true });
      const [updated] = await tx
        .update(shipments)
        .set({
          status: 'SHIPPED',
          shippedAt: now,
          shipDate: finalShipDate,
          shippingContext,
          documentSnapshot,
          updatedAt: now,
        })
        .where(and(eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT')))
        .returning();

      if (!updated) {
        throw new FulfillmentHttpError(409, 'Shipment state changed during update', 'CONFLICT');
      }

      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      const stockMovements = eligibleLines.flatMap(line => line.stock?.status === 'tracked' && line.stock.materialId
        ? [{ materialId: line.stock.materialId, orderId: line.orderId, quantity: -(draftByLineItem.get(line.id) ?? 0) }] : []);
      await moveFulfillmentStock(tx, orgId, safeActorUserId, stockMovements, `Shipment ${shipmentId}`);
      for (const line of eligibleLines) {
        if (line.stock?.status !== 'tracked') continue;
        await tx.update(shipmentItems).set({ stockMaterialId: line.stock.materialId }).where(and(
          eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, shipmentId), eq(shipmentItems.orderLineItemId, line.id),
        ));
      }
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'SHIPMENT',
        entityId: shipmentId,
        eventType: 'SHIPMENT_SHIPPED',
        payloadJson: {
          itemCount: draftItems.length,
          ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
          ...(options.confirmingUpsPurchaseId ? { confirmationSource: 'label_purchase', purchaseId: options.confirmingUpsPurchaseId } : {}),
        },
      });

      const affectedOrderIds = Array.from(new Set(draftItems.map((item) => item.orderId)));
      await consumePhysicalReadyQuantities(tx, orgId, draftByLineItem);
      for (const orderId of affectedOrderIds) {
        await this.syncShipOrderFulfillmentStatus(tx, orgId, orderId);
        await new FulfillmentDashboardRepo(tx as any).reconcileOperationalCompletion(orgId, orderId, tx as any, actorUserId);
        stageFulfillmentQueue(orgId, orderId, { kind: 'shipped', entityId: orderId,
          effectiveAt: updated.shippedAt ? new Date(updated.shippedAt).toISOString() : null });
      }

      return { ok: true as const, shipment: updated, repackSourceId: shipment.repackSourceId };
    }), { origin: 'staff' });
    // PostgreSQL rolls back a deadlock victim's entire transaction. Retry only
    // that confirmed failure, never validation or an ambiguous commit error.
    for (let attempt = 1; ; attempt += 1) {
      try { return await ship(); }
      catch (error) {
        let databaseError: any = error;
        const seen = new Set<unknown>();
        while (databaseError && typeof databaseError === 'object' && !seen.has(databaseError)) {
          if (databaseError instanceof FulfillmentHttpError || databaseError.code != null) break;
          seen.add(databaseError);
          databaseError = databaseError.cause;
        }
        if (databaseError instanceof FulfillmentHttpError || databaseError?.code !== '40P01' || attempt === 3) throw error;
      }
    }
  }

  async voidShipment(orgId: string, shipmentId: string, actorUserId?: string | null, executor?: DbExecutor) {
    const voidDraft = async (tx: DbExecutor) => {
      await this.lockDraftShipment(orgId, shipmentId, tx);
      const [shipment] = await tx
        .select({ ...getTableColumns(shipments), repackSourceId: repackSourceSql })
        .from(shipments)
        .where(and(eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId)))
        .limit(1);

      if (!shipment) return { ok: false as const, code: 'NOT_FOUND', message: 'Shipment not found' };
      if (shipment.status !== 'DRAFT') {
        return { ok: false as const, code: 'INVALID_STATE', message: 'Only DRAFT shipments can be voided in v1' };
      }
      if (shipment.repackSourceId) {
        throw new FulfillmentHttpError(409, 'This draft owns reopened shipping quantities. Correct its packages and allocations in this draft.', 'REPACK_DRAFT_REQUIRED');
      }

      const [updated] = await tx
        .update(shipments)
        .set({ status: 'VOIDED', updatedAt: new Date() })
        .where(and(eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT')))
        .returning();

      if (!updated) return { ok: false as const, code: 'INVALID_STATE', message: 'Draft shipment changed while voiding; reload and retry.' };
      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'SHIPMENT',
        entityId: shipmentId,
        eventType: 'SHIPMENT_VOIDED',
        payloadJson: {},
      });

      return { ok: true as const, shipment: updated };
    };
    return executor ? voidDraft(executor) : this.dbInstance.transaction(tx => voidDraft(tx as unknown as DbExecutor));
  }

  /** A full shipment reversal for repacking retires the source and reserves its
   * quantities in a new canonical draft in the same database transaction. */
  async reopenShipmentForShipping(orgId: string, shipmentId: string, actorUserId: string, reason: string,
    verification: Awaited<ReturnType<typeof verifyRepackCarrier>>) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async tx => {
      const runner = tx as unknown as DbExecutor;
      const [source] = await tx.select().from(shipments).where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId))).for('update');
      if (!source) throw new FulfillmentHttpError(404, 'Shipment not found.', 'NOT_FOUND');
      const prior = await readRepackLink(tx, orgId, shipmentId);
      if (prior?.originalShipmentId === shipmentId) return { replacementShipmentId: prior.replacementShipmentId, replayed: true };

      const candidate = await readRepackEvidence(tx, orgId, shipmentId);
      const orderIds = Array.from(new Set(candidate.items.map(item => item.orderId))).sort();
      const primaryOrderId = source.primaryOrderId ?? source.orderId ?? orderIds[0];
      if (!orderIds.includes(primaryOrderId)) throw new FulfillmentHttpError(409, 'The original shipment has no allocation for its primary order. Review the original allocations.', 'REPACK_ALLOCATION_MISMATCH');
      const replacement = await this.createDraftShipment(orgId, {
        orderIds, primaryOrderId, scope: orderIds.length > 1 ? 'MULTI_ORDER' : 'SINGLE_ORDER',
        createdByUserId: actorUserId, carrier: source.carrier, shippingContext: source.shippingContext,
      }, runner);
      const linkedOrders = await tx.select().from(orders).where(and(eq(orders.organizationId, orgId), inArray(orders.id, orderIds)));
      if (linkedOrders.some(order => !['open', 'production_complete', 'closed'].includes(String(order.state)))) {
        throw new FulfillmentHttpError(409, 'An order is in a state that cannot reopen for shipping. Review its lifecycle.', 'INVALID_STATE');
      }
      await tx.execute(sql`select ${orderLineItems.id} from ${orderLineItems} where ${inArray(orderLineItems.orderId, orderIds)} order by ${orderLineItems.id} for update`);
      // Order locks serialize staff delivery confirmation. The tracking row locks
      // serialize persisted carrier observations before the source is retired.
      const evidence = await readRepackEvidence(tx, orgId, shipmentId, true);
      if (verification.purchaseId !== evidence.purchaseId || verification.numbers.join(',') !== evidence.numbers.join(',') ||
        Date.now() - verification.verifiedAt.getTime() > 120_000) {
        throw new FulfillmentHttpError(409, 'Carrier verification expired or the labels changed. Retry to verify the current tracking numbers.', 'REPACK_EVIDENCE_CHANGED');
      }

      const dashboard = new FulfillmentDashboardRepo(runner);
      const quantities = sumRepackItems(evidence.items);
      const lines = await dashboard.listLineEligibility(orgId, { lineItemIds: Array.from(quantities.keys()), lockStock: true });
      if (lines.length !== quantities.size || lines.some(line => !line.projection.requiresFulfillment ||
        line.projection.productionCompleteQuantity < line.projection.operationallyFulfilledQuantity ||
        evidence.items.some(item => item.orderLineItemId === line.id && item.orderId !== line.orderId))) {
        throw new FulfillmentHttpError(409, 'The original allocation or production completion no longer reconciles. Review production and fulfillment before reopening.', 'PRODUCTION_NOT_COMPLETE');
      }

      const now = new Date();
      const stockByLine = new Map(lines.map(line => [line.id, line.stock]));
      const restocked = evidence.items.flatMap(item => {
        if (!item.stockMaterialId) return [];
        const stock = stockByLine.get(item.orderLineItemId);
        if (stock?.status !== 'tracked' || stock.materialId !== item.stockMaterialId) {
          throw new FulfillmentHttpError(409, 'The original stock assignment needs inventory reconciliation before repacking.', 'STOCK_CONFIGURATION_CHANGED');
        }
        return [{ materialId: item.stockMaterialId, orderId: item.orderId, quantity: item.quantity }];
      });
      await moveFulfillmentStock(tx, orgId, await resolveExistingActorUserId(tx, actorUserId), restocked,
        `Stock retained for repacking shipment ${shipmentId}`);
      await tx.update(shipments).set({ status: 'VOIDED', updatedAt: now }).where(and(eq(shipments.organizationId, orgId), eq(shipments.id, shipmentId)));
      // Clamp legacy pools to their pre-reversal projection before the canonical
      // readiness service restores the retained units confirmed by the operator.
      for (const line of lines.filter(line => !line.stock || line.stock.status === 'untracked')) {
        await tx.update(fulfillmentReadyQuantities).set({ readyWaitingQuantity: line.projection.readyWaitingQuantity, updatedAt: now })
          .where(and(eq(fulfillmentReadyQuantities.organizationId, orgId), eq(fulfillmentReadyQuantities.orderLineItemId, line.id)));
      }
      for (const order of linkedOrders) {
        const adjustments = lines.filter(line => line.orderId === order.id && (!line.stock || line.stock.status === 'untracked'))
          .map(line => ({ orderLineItemId: line.id, quantityDelta: quantities.get(line.id)! }));
        if (!adjustments.length) continue;
        const ready = await dashboard.adjustReadyQuantitiesInTransaction(tx, orgId, order.id, adjustments, actorUserId, reason,
          'shipment_repack_confirmation', { requireProductionComplete: true });
        if (!ready.ok) throw new FulfillmentHttpError(409, ready.message, ready.code);
      }

      const packageIds = new Map<string, string>();
      const measure = (value: string | null) => value === null ? null : Number(value);
      for (const box of evidence.packages) {
        const created = await this.createShipmentPackage(orgId, replacement.id, {
          weightLbs: measure(box.weightLbs), dimLengthIn: measure(box.dimLengthIn), dimWidthIn: measure(box.dimWidthIn),
          dimHeightIn: measure(box.dimHeightIn), upsPackagingType: box.upsPackagingType === '21' ? '21' : '02', notes: box.notes,
        }, runner);
        packageIds.set(box.id, created.id);
      }
      const reversalItems = Array.from(quantities, ([orderLineItemId, quantity]) => ({ orderLineItemId, quantity }));
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId, actorUserId, entityType: 'SHIPMENT', entityId: shipmentId, eventType: 'SHIPMENT_REVERSED',
        payloadJson: { sourceType: 'SHIPMENT', sourceId: shipmentId, sourceRetired: true, replacementShipmentId: replacement.id,
          orderIds, items: reversalItems, reason, confirmedNotHandedToCarrier: true,
          carrierVerification: { purchaseId: verification.purchaseId, trackingNumbers: verification.numbers, verifiedAt: verification.verifiedAt.toISOString() } },
      });
      const saved = await this.replaceDraftShipmentItems(orgId, replacement.id, evidence.items.map(item => ({
        orderId: item.orderId, orderLineItemId: item.orderLineItemId, quantity: item.quantity, packageId: packageIds.get(item.packageId!),
      })), runner);
      if (!saved.ok) throw new FulfillmentHttpError(409, saved.message, saved.code);

      for (const order of linkedOrders) {
        const projection = summarizeFulfillmentOrderQuantities((await dashboard.listLineEligibility(orgId, { orderIds: [order.id] })).map(line => line.projection));
        await tx.update(orders).set({
          fulfillmentStatus: projection.shippedQuantity > 0 ? 'packed' : 'pending',
          ...(order.state === 'closed' ? {} : { routingTarget: 'fulfillment' as const,
            ...(order.status === 'operationally_complete' ? { status: 'ready_for_shipment' as const, canonicalState: 'ready' as const } : {}) }),
          updatedAt: now.toISOString(),
        }).where(and(eq(orders.organizationId, orgId), eq(orders.id, order.id)));
        await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId, entityType: 'ORDER', entityId: order.id,
          eventType: 'FULFILLMENT_TERMINAL_REOPENED', payloadJson: { reason, sourceId: shipmentId, replacementShipmentId: replacement.id,
            remainingQuantity: projection.remainingQuantity, financialClosurePreserved: order.state === 'closed' } });
        stageFulfillmentQueue(orgId, order.id, { kind: 'shipped', entityId: order.id, effectiveAt: null });
      }
      return { replacementShipmentId: replacement.id, replayed: false };
    }), { origin: 'staff' });
  }

  /**
   * Appends terminal-fulfillment correction evidence. The source
   * shipment/handoff is deliberately never edited or removed; the canonical
   * projection reads these immutable reversal events to derive net quantity.
   */
  async reverseTerminalFulfillment(orgId: string, input: {
    sourceType: 'SHIPMENT' | 'PICKUP_HANDOFF';
    sourceId: string;
    items: Array<{ orderLineItemId: string; quantity: number }>;
    reason: string;
    actorUserId?: string | null;
    clientRequestId?: string | null;
  }, previewOnly = false) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const requestId = cleanText(input.clientRequestId);

      const requested = new Map<string, number>();
      for (const item of input.items) {
        requested.set(item.orderLineItemId, (requested.get(item.orderLineItemId) ?? 0) + Math.trunc(Number(item.quantity)));
      }
      if (!requested.size || Array.from(requested.values()).some((quantity) => !Number.isInteger(quantity) || quantity <= 0) || !cleanText(input.reason)) {
        return { ok: false as const, code: 'INVALID_REVERSAL', message: 'A non-empty reason and positive line quantities are required.' };
      }

      let sourceItems: Array<{ orderId: string; orderLineItemId: string; quantity: number }> = [];
      let eventEntityType: 'SHIPMENT' | 'PICKUP_TICKET' = 'SHIPMENT';
      let eventEntityId = input.sourceId;
      let pickupTicketId: string | null = null;

      if (input.sourceType === 'SHIPMENT') {
        await tx.execute(sql`SELECT ${shipments.id} FROM ${shipments} WHERE ${shipments.id} = ${input.sourceId} AND ${shipments.organizationId} = ${orgId} FOR UPDATE`);
        const [shipment] = await tx.select({ id: shipments.id, status: shipments.status })
          .from(shipments).where(and(eq(shipments.id, input.sourceId), eq(shipments.organizationId, orgId))).limit(1);
        if (!shipment) return { ok: false as const, code: 'NOT_FOUND', message: 'Shipment not found.' };
        if (shipment.status !== 'SHIPPED') return { ok: false as const, code: 'INVALID_STATE', message: 'Only SHIPPED shipments can be reversed.' };
        const [pendingVoid] = await tx.select({ id: upsLabelPurchases.id }).from(upsLabelPurchases).where(and(
          eq(upsLabelPurchases.organizationId, orgId), eq(upsLabelPurchases.shipmentId, input.sourceId),
          inArray(upsLabelPurchases.status, ['VOID_REQUESTING', 'VOID_UNCERTAIN']))).limit(1);
        if (pendingVoid) return { ok: false as const, code: 'UPS_VOID_UNRESOLVED',
          message: 'Verify the pending UPS cancellation before reversing fulfillment quantities.' };
        sourceItems = await tx.select({ orderId: shipmentItems.orderId, orderLineItemId: shipmentItems.orderLineItemId, quantity: shipmentItems.quantity })
          .from(shipmentItems).where(and(eq(shipmentItems.organizationId, orgId), eq(shipmentItems.shipmentId, input.sourceId)));
      } else {
        await tx.execute(sql`SELECT ${pickupHandoffs.id} FROM ${pickupHandoffs} WHERE ${pickupHandoffs.id} = ${input.sourceId} AND ${pickupHandoffs.organizationId} = ${orgId} FOR UPDATE`);
        const [handoff] = await tx.select({ id: pickupHandoffs.id, pickupTicketId: pickupHandoffs.pickupTicketId })
          .from(pickupHandoffs).where(and(eq(pickupHandoffs.id, input.sourceId), eq(pickupHandoffs.organizationId, orgId))).limit(1);
        if (!handoff) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup handoff not found.' };
        pickupTicketId = handoff.pickupTicketId;
        eventEntityType = 'PICKUP_TICKET';
        eventEntityId = handoff.pickupTicketId;
        sourceItems = await tx.select({ orderId: pickupHandoffItems.orderId, orderLineItemId: pickupHandoffItems.orderLineItemId, quantity: pickupHandoffItems.quantity })
          .from(pickupHandoffItems).where(and(eq(pickupHandoffItems.organizationId, orgId), eq(pickupHandoffItems.pickupHandoffId, input.sourceId)));
      }
      if (!sourceItems.length) return { ok: false as const, code: 'EMPTY_SOURCE', message: 'Terminal fulfillment has no line-item quantities to reverse.' };

      const sourceByLine = new Map<string, { orderId: string; quantity: number }>();
      for (const item of sourceItems) {
        const current = sourceByLine.get(item.orderLineItemId);
        sourceByLine.set(item.orderLineItemId, { orderId: item.orderId, quantity: (current?.quantity ?? 0) + Number(item.quantity || 0) });
      }
      if (Array.from(requested.keys()).some((lineItemId) => !sourceByLine.has(lineItemId))) {
        return { ok: false as const, code: 'LINE_ITEM_NOT_IN_SOURCE', message: 'Every reversal line must belong to the selected terminal fulfillment record.' };
      }
      const orderIds = Array.from(new Set(Array.from(requested.keys()).map((lineItemId) => sourceByLine.get(lineItemId)!.orderId)));
      if (orderIds.length !== 1) return { ok: false as const, code: 'MULTI_ORDER_REVERSAL_REQUIRED', message: 'Reverse one order allocation at a time for a combined shipment.' };
      const orderId = orderIds[0];
      await tx.execute(sql`SELECT ${orders.id} FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.organizationId} = ${orgId} FOR NO KEY UPDATE`);
      const lineIds = Array.from(requested.keys());
      await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${inArray(orderLineItems.id, lineIds)} FOR UPDATE`);
      const reversalEventType = input.sourceType === 'SHIPMENT' ? 'SHIPMENT_REVERSED' : 'PICKUP_HANDOFF_REVERSED';
      const priorEvents = await tx.select({ payloadJson: fulfillmentEvents.payloadJson, eventType: fulfillmentEvents.eventType })
        .from(fulfillmentEvents).where(and(
          eq(fulfillmentEvents.organizationId, orgId),
          eq(fulfillmentEvents.entityType, eventEntityType),
          eq(fulfillmentEvents.entityId, eventEntityId),
          eq(fulfillmentEvents.eventType, reversalEventType),
        ));
      const matchingEvents = priorEvents.filter((event) => String((event.payloadJson as any)?.sourceId || '') === input.sourceId);
      if (requestId && matchingEvents.some((event) => String((event.payloadJson as any)?.clientRequestId || '') === requestId)) {
        return { ok: true as const, replayed: true, orderId, pickupTicketId };
      }
      const reversalMaps = terminalReversalQuantitiesByLine(matchingEvents, lineIds);
      const reversedByLine = input.sourceType === 'SHIPMENT' ? reversalMaps.shipment : reversalMaps.pickup;
      for (const [lineItemId, quantity] of Array.from(requested)) {
        const source = sourceByLine.get(lineItemId)!;
        if (!canAppendTerminalFulfillmentReversal({ originalQuantity: source.quantity, alreadyReversedQuantity: reversedByLine.get(lineItemId) ?? 0, requestedQuantity: quantity })) {
          return { ok: false as const, code: 'QTY_EXCEEDS_TERMINAL_FULFILLMENT', message: 'Reversal quantity exceeds the unreversed terminal fulfillment quantity.' };
        }
      }

      // A reversal restores fulfillment availability, not physical readiness.
      // Keep only the ready units that were available before this reversal;
      // previously shipped units require a new operator confirmation.
      const readinessBeforeReversal = await new FulfillmentDashboardRepo(tx as unknown as DbExecutor)
        .listLineEligibility(orgId, { lineItemIds: lineIds });
      if (previewOnly) {
        const [order] = await tx.select({ state: orders.state, fulfillmentStatus: orders.fulfillmentStatus }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
        return { ok: true as const, orderId, pickupTicketId, replayed: false, details: { orderId, order, sourceType: input.sourceType, sourceId: input.sourceId, reason: input.reason,
          items: Array.from(requested, ([lineId, quantity]) => ({ lineId, quantity, original: sourceByLine.get(lineId)!.quantity, alreadyReversed: reversedByLine.get(lineId) ?? 0,
            currentReadiness: readinessBeforeReversal.find(line => line.id === lineId)?.projection.readyWaitingQuantity ?? 0 })).sort((a,b) => a.lineId.localeCompare(b.lineId)) } };
      }
      for (const line of readinessBeforeReversal.filter(line => !line.stock || line.stock.status === 'untracked')) {
        await tx.update(fulfillmentReadyQuantities).set({
          readyWaitingQuantity: line.projection.readyWaitingQuantity, updatedAt: new Date(),
        }).where(and(eq(fulfillmentReadyQuantities.organizationId, orgId),
          eq(fulfillmentReadyQuantities.orderId, orderId), eq(fulfillmentReadyQuantities.orderLineItemId, line.id)));
      }

      const safeActorUserId = await resolveExistingActorUserId(tx, input.actorUserId);
      const reversalItems = Array.from(requested, ([orderLineItemId, quantity]) => ({ orderLineItemId, quantity }));

      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: eventEntityType,
        entityId: eventEntityId,
        eventType: reversalEventType,
        payloadJson: { sourceType: input.sourceType, sourceId: input.sourceId, orderId, reason: cleanText(input.reason), clientRequestId: requestId || null, items: reversalItems,
          readinessAfterReversal: 'requires_new_confirmation', readinessBeforeReversal: readinessBeforeReversal.map(line => ({
            orderLineItemId: line.id, readyWaitingQuantity: line.projection.readyWaitingQuantity })) },
      });
      stageFulfillmentQueue(orgId, orderId, { kind: input.sourceType === 'SHIPMENT' ? 'shipped' : 'pickup',
        entityId: input.sourceType === 'SHIPMENT' ? orderId : pickupTicketId ?? input.sourceId, effectiveAt: null });
      return { ok: true as const, replayed: false, orderId, pickupTicketId };
    }), { origin: 'staff' });
  }

  async getShipmentById(orgId: string, shipmentId: string) {
    const [shipment] = await this.dbInstance
      .select({ ...getTableColumns(shipments), repackSourceId: repackSourceSql, carrierSelectionRequired: carrierSelectionRequiredSql })
      .from(shipments)
      .where(and(eq(shipments.id, shipmentId), eq(shipments.organizationId, orgId)))
      .limit(1);

    if (!shipment) return null;

    const [orderLinks, items, packages] = await Promise.all([
      this.dbInstance
        .select({
          shipmentOrderId: shipmentOrders.id,
          orderId: shipmentOrders.orderId,
          orderNumber: orders.orderNumber,
          orderState: orders.state,
          orderStatus: orders.status,
          orderCanceledAt: orders.canceledAt,
          customerName: customers.companyName,
        })
        .from(shipmentOrders)
        .innerJoin(orders, eq(orders.id, shipmentOrders.orderId))
        .leftJoin(customers, eq(customers.id, orders.customerId))
        .where(and(
          eq(shipmentOrders.organizationId, orgId),
          eq(shipmentOrders.shipmentId, shipmentId),
        )),
      this.dbInstance
        .select({
          id: shipmentItems.id,
          orderId: shipmentItems.orderId,
          orderLineItemId: shipmentItems.orderLineItemId,
          quantity: shipmentItems.quantity,
          packageId: shipmentItems.packageId,
        })
        .from(shipmentItems)
        .where(and(
          eq(shipmentItems.organizationId, orgId),
          eq(shipmentItems.shipmentId, shipmentId),
        )),
      this.listShipmentPackages(orgId, shipmentId),
    ]);

    return {
      ...shipment,
      orders: orderLinks,
      items,
      packages,
    };
  }

  async listShipments(orgId: string, filters: {
    status?: string;
    search?: string;
    page: number;
    pageSize: number;
    sortBy: 'orderNumber' | 'customer' | 'fulfillmentType' | 'status' | 'dueDate' | 'createdAt' | 'readyQuantity' | 'destination';
    sortDirection: 'asc' | 'desc';
  }) {
    const conditions = [eq(shipments.organizationId, orgId)] as any[];

    if (filters.status && filters.status !== 'all') {
      conditions.push(eq(shipments.status, filters.status.toUpperCase()));
    }

    if (filters.search) {
      const pattern = `%${filters.search.trim()}%`;
      conditions.push(or(
        ilike(shipments.trackingNumber, pattern),
        ilike(shipments.carrier, pattern),
      ));
    }

    const whereClause = and(...conditions);

    const [{ total }] = await this.dbInstance
      .select({ total: sql<number>`count(*)::int` })
      .from(shipments)
      .where(whereClause);

    const rows = await this.dbInstance
      .select()
      .from(shipments)
      .where(whereClause)
      .orderBy(desc(shipments.updatedAt), desc(shipments.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize);

    return { rows, total };
  }

  async insertEvent(
    orgId: string,
    actorUserId: string | null,
    entityType: 'SHIPMENT' | 'PICKUP_TICKET' | 'ORDER',
    entityId: string,
    eventType:
      | 'SHIPMENT_CREATED'
      | 'SHIPMENT_UPDATED'
      | 'SHIPMENT_SHIPPED'
      | 'SHIPMENT_VOIDED'
      | 'FULFILLMENT_READY'
      | 'FULFILLMENT_NOTE'
      | 'FULFILLMENT_AUTO_ARCHIVED'
      | 'FULFILLMENT_CHECKLIST_ITEM_UPDATED'
      | 'FULFILLMENT_CHECKLIST_VERIFIED'
      | 'FULFILLMENT_UNREADY'
      | 'PICKUP_READY'
      | 'PICKUP_PICKED_UP'
      | 'NOTIFICATION_SENT'
      | 'NOTIFICATION_FAILED',
    payloadJson: Record<string, any>,
    tx?: any,
  ) {
    const runner = tx || this.dbInstance;
    const safeActorUserId = await resolveExistingActorUserId(runner, actorUserId);
    await runner.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId: safeActorUserId,
      entityType,
      entityId,
      eventType,
      payloadJson,
    });
  }
}

export class PickupRepo {
  constructor(private readonly dbInstance: DbExecutor = db) {}

  async createOrGetDraftTicket(orgId: string, orderId: string, createdByUserId?: string | null) {
    const [existing] = await this.dbInstance
      .select()
      .from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId)))
      .limit(1);

    if (existing) return existing;

    const safeCreatedByUserId = await resolveExistingActorUserId(this.dbInstance, createdByUserId);
    const [created] = await this.dbInstance
      .insert(pickupTickets)
      .values({
        organizationId: orgId,
        orderId,
        status: 'DRAFT',
        createdByUserId: safeCreatedByUserId,
      })
      .returning();

    return created;
  }

  async markReady(
    orgId: string,
    ticketId: string,
    payload: {
      stagingLocation?: string | null;
      pickupNotes?: string | null;
      contactName?: string | null;
      contactEmail?: string | null;
      contactPhone?: string | null;
      overrideProductionCompleteUsed?: boolean;
      overrideActorRole?: string | null;
    },
    actorUserId?: string | null,
  ) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const [ticket] = await tx
        .select()
        .from(pickupTickets)
        .where(and(eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId)))
        .for('update')
        .limit(1);

      if (!ticket) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup ticket not found' };
      if (ticket.status !== 'DRAFT') {
        return { ok: false as const, code: 'INVALID_STATE', message: 'Only DRAFT tickets can be marked READY_FOR_PICKUP' };
      }

      const now = new Date();
      const [updated] = await tx
        .update(pickupTickets)
        .set({
          status: 'READY_FOR_PICKUP',
          readyAt: now,
          updatedAt: now,
          stagingLocation: payload.stagingLocation ?? ticket.stagingLocation,
          pickupNotes: payload.pickupNotes ?? ticket.pickupNotes,
          contactName: payload.contactName ?? ticket.contactName,
          contactEmail: payload.contactEmail ?? ticket.contactEmail,
          contactPhone: payload.contactPhone ?? ticket.contactPhone,
        })
        .where(and(
          eq(pickupTickets.id, ticketId),
          eq(pickupTickets.organizationId, orgId),
          eq(pickupTickets.status, 'DRAFT'),
        ))
        .returning();

      if (!updated) return { ok: false as const, code: 'CONFLICT', message: 'Pickup ticket state changed during update' };

      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'PICKUP_TICKET',
        entityId: ticketId,
        eventType: 'PICKUP_READY',
        payloadJson: {
          contactEmail: updated.contactEmail,
          overrideProductionCompleteUsed: payload.overrideProductionCompleteUsed === true,
          overrideActorRole: payload.overrideActorRole || null,
        },
      });

      const toAddress = updated.contactEmail || '';
      const [notification] = await tx
        .insert(outboundNotifications)
        .values({
          organizationId: orgId,
          relatedType: 'PICKUP_TICKET',
          relatedId: updated.id,
          channel: 'email',
          toAddress,
          status: 'PENDING',
        })
        .returning();

      return { ok: true as const, ticket: updated, notification };
    }), { origin: 'staff' });
  }

  async updateNotificationSent(orgId: string, notificationId: string, providerMessageId?: string | null) {
    const [updated] = await this.dbInstance
      .update(outboundNotifications)
      .set({
        status: 'SENT',
        providerMessageId: providerMessageId || null,
        sentAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(
        eq(outboundNotifications.id, notificationId),
        eq(outboundNotifications.organizationId, orgId),
      ))
      .returning();
    return updated || null;
  }

  async updateNotificationFailed(orgId: string, notificationId: string, errorMessage: string) {
    const [updated] = await this.dbInstance
      .update(outboundNotifications)
      .set({
        status: 'FAILED',
        errorMessage,
        updatedAt: new Date(),
      })
      .where(and(
        eq(outboundNotifications.id, notificationId),
        eq(outboundNotifications.organizationId, orgId),
      ))
      .returning();
    return updated || null;
  }

  /** Append, never overwrite, a pickup handoff. The affected order lines are
   * locked so pickup cannot race shipment or another pickup; immutable prior
   * fulfillment is the authority for the remaining-order ceiling. */
  async recordPartialPickup(orgId: string, ticketId: string, payload: {
    travelerJobIds?: string[];
    items: Array<{ orderLineItemId: string; quantity: number }>;
    notes?: string | null;
    effectivePickupDate?: string;
    clientRequestId?: string | null;
    requireProductionComplete?: boolean;
    expectedReadyByLine?: Record<string, number>;
  }, actorUserId?: string | null, previewOnly = false) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const [ticket] = await tx.select().from(pickupTickets).where(and(
        eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId),
      )).limit(1);
      if (!ticket) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup ticket not found' };

      const [order] = await tx.select({ shippingMethod: orders.shippingMethod, state: orders.state,
        status: orders.status, canceledAt: orders.canceledAt }).from(orders)
        .where(and(eq(orders.id, ticket.orderId), eq(orders.organizationId, orgId))).for('no key update').limit(1);
      await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${orderLineItems.orderId} = ${ticket.orderId} FOR UPDATE`);
      // The line lock serializes concurrent pickup/shipment operations. Check
      // the replay key after taking it so a retry cannot append a second
      // immutable handoff while the first request is committing.
      if (payload.clientRequestId) {
        const [existing] = await tx.select().from(pickupHandoffs).where(and(
          eq(pickupHandoffs.organizationId, orgId),
          eq(pickupHandoffs.pickupTicketId, ticketId),
          eq(pickupHandoffs.clientRequestId, payload.clientRequestId),
        )).limit(1);
        if (existing) {
          return { ok: true as const, ticket, handoff: existing, terminal: ticket.status === 'PICKED_UP', replayed: true };
        }
      }
      if (!order || effectiveOrderFulfillmentMethod(order.shippingMethod) !== 'pickup' || isCanceledOrder(order)) {
        return { ok: false as const, code: 'FULFILLMENT_METHOD_MISMATCH', message: 'The Order no longer allows pickup. Reload its Fulfillment workspace.' };
      }
      if (ticket.status !== 'DRAFT' && ticket.status !== 'READY_FOR_PICKUP') {
        return { ok: false as const, code: 'INVALID_STATE', message: 'Only active pickup tickets can record a handoff' };
      }
      if (payload.requireProductionComplete) {
        const lines = await new FulfillmentDashboardRepo(tx as unknown as typeof db).listLineEligibility(orgId, { orderIds: [ticket.orderId] });
        for (const item of payload.items) {
          const p = lines.find(line => line.id === item.orderLineItemId)?.projection;
          if (payload.expectedReadyByLine && p?.readyWaitingQuantity !== payload.expectedReadyByLine[item.orderLineItemId]) return {
            ok: false as const, code: 'READINESS_CHANGED', message: 'Ready quantities changed after review. Preview pickup again.' };
          if (!p?.requiresFulfillment || item.quantity > p.productionCompleteQuantity - p.operationallyFulfilledQuantity) return {
            ok: false as const, code: 'PRODUCTION_NOT_COMPLETE', message: 'Resolve production completion before recording pickup.' };
        }
      }

      const lines = await tx.select({
        id: orderLineItems.id, quantity: orderLineItems.quantity, workflowState: orderLineItems.workflowState,
        lifecycleStatus: orderLineItems.status, productionBypassed: orderLineItems.productionBypassed,
        lineItemRole: orderLineItems.lineItemRole, workflowIntent: products.workflowIntent, requiresProductionJob: products.requiresProductionJob,
      }).from(orderLineItems).innerJoin(products, eq(products.id, orderLineItems.productId)).where(and(
        eq(orderLineItems.orderId, ticket.orderId), eq(products.organizationId, orgId),
      ));
      const byId = new Map(lines.map((line) => [line.id, line]));
      const requested = new Map<string, number>();
      for (const item of payload.items) requested.set(item.orderLineItemId, (requested.get(item.orderLineItemId) ?? 0) + item.quantity);
      if (!requested.size || Array.from(requested.entries()).some(([id, qty]) => !byId.has(id) || !Number.isInteger(qty) || qty <= 0)) {
        return { ok: false as const, code: 'INVALID_HANDOFF_ITEMS', message: 'Pickup handoff items must be positive quantities from this order.' };
      }
      const ids = lines.map((line) => line.id);
      const [shippedRows, pickedRows, administrativeRows] = await Promise.all([
        tx.select({ id: shipmentItems.orderLineItemId, quantity: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int` })
          .from(shipmentItems).innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
          .where(and(eq(shipmentItems.organizationId, orgId), eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'), inArray(shipmentItems.orderLineItemId, ids))).groupBy(shipmentItems.orderLineItemId),
        tx.select({ id: pickupHandoffItems.orderLineItemId, quantity: sql<number>`COALESCE(SUM(${pickupHandoffItems.quantity}), 0)::int` })
          .from(pickupHandoffItems).innerJoin(pickupHandoffs, eq(pickupHandoffs.id, pickupHandoffItems.pickupHandoffId))
          .where(and(eq(pickupHandoffItems.organizationId, orgId), eq(pickupHandoffs.organizationId, orgId), inArray(pickupHandoffItems.orderLineItemId, ids))).groupBy(pickupHandoffItems.orderLineItemId),
        tx.select({ id: fulfillmentAdministrativeReconciliations.lineItemId, quantity: sql<number>`COALESCE(SUM(${fulfillmentAdministrativeReconciliations.reconciledQuantity}), 0)::int` })
          .from(fulfillmentAdministrativeReconciliations)
          .where(and(eq(fulfillmentAdministrativeReconciliations.organizationId, orgId), inArray(fulfillmentAdministrativeReconciliations.lineItemId, ids))).groupBy(fulfillmentAdministrativeReconciliations.lineItemId),
      ]);
      const reversalQuantities = await readTerminalReversalQuantities(tx, orgId, ids);
      const reversedShipment = reversalQuantities.shipment;
      const reversedPickup = reversalQuantities.pickup;
      const shipped = new Map(shippedRows.map((row) => [row.id, Math.max(0, Number(row.quantity || 0) - (reversedShipment.get(row.id) ?? 0))]));
      const picked = new Map(pickedRows.map((row) => [row.id, Math.max(0, Number(row.quantity || 0) - (reversedPickup.get(row.id) ?? 0))]));
      const administrativelyReconciled = new Map(administrativeRows.map((row) => [row.id, netTerminalFulfillmentQuantity(row.quantity, reversalQuantities.administrative.get(row.id) ?? 0)]));
      const projections = lines.map((line) => resolveFulfillmentLineQuantity({
        ...line, orderedQuantity: Number(line.quantity || 0),
        shippedQuantity: shipped.get(line.id) ?? 0, pickedUpQuantity: picked.get(line.id) ?? 0,
        administrativelyReconciledQuantity: administrativelyReconciled.get(line.id) ?? 0,
      }));
      for (const [lineItemId, handoffQuantity] of Array.from(requested.entries())) {
        const projection = projections[lines.findIndex((line) => line.id === lineItemId)];
        if (!projection?.requiresFulfillment || handoffQuantity > projection.remainingQuantity) {
          return { ok: false as const, code: 'QTY_EXCEEDS_ORDER', message: 'Pickup quantity exceeds the remaining order quantity for a line item.' };
        }
      }
      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      const travelerJobs = await lockPickupTravelers(tx, orgId, ticket.orderId, payload.travelerJobIds ?? [], payload.items);
      const pickupStock = await new FulfillmentDashboardRepo().listLineEligibility(orgId, {
        lineItemIds: Array.from(requested.keys()), lockStock: true,
      }, tx);
      if (pickupStock.some(line => line.stock?.status === 'reconcile') ||
          !stockAllocationFits(pickupStock.map(line => ({ stock: line.stock, quantity: requested.get(line.id) ?? 0 })))) {
        throw new FulfillmentHttpError(409, 'Available stock does not cover these pickup quantities. Review Inventory.', 'STOCK_UNAVAILABLE');
      }
      const stockByLine = new Map(pickupStock.map(line => [line.id, line.stock]));
      let travelerContext: PickupTravelerPrintContext | undefined;
      if (!travelerJobs.length) {
        const lineQuantities = Array.from(requested, ([orderLineItemId, quantity]) => ({ orderLineItemId, quantity }));
        travelerContext = { fulfillmentMode: "pickup", boxCount: 1, box: null, lineQuantities,
          progressSnapshot: buildPickupTravelerProgressSnapshot(lines.map((line, index) => ({ id: line.id, production: projections[index] })), lineQuantities, new Date().toISOString()) };
        const source = await getOrderTravelerSource(orgId, ticket.orderId, travelerContext, tx as unknown as typeof db);
        if (!source) throw new FulfillmentHttpError(409, "Could not save the Pickup Traveler.", "PICKUP_TRAVELER_SOURCE_MISSING");
        const { pickupPrintContext: ignoredContext, pickupStatus: ignoredStatus, ...documentSnapshot } = source;
        travelerContext.documentSnapshot = documentSnapshot;
      }
      const [orgSettings] = payload.effectivePickupDate === undefined
        ? await tx.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId)).limit(1)
        : [];
      const settings = orgSettings?.settings as Record<string, any> | null | undefined;
      const timezone = validOrganizationTimezone(settings?.timezone ?? settings?.preferences?.timezone);
      const effectivePickupDate = effectivePickupDateSchema.parse(payload.effectivePickupDate ?? organizationBusinessToday(new Date(), timezone));
      const allFulfilled = projections.every((projection, index) => !projection.requiresFulfillment || projection.remainingQuantity - (requested.get(lines[index].id) ?? 0) <= 0);
      if (previewOnly) return { ok: true as const, terminal: allFulfilled, ticket, details: { ticketId, orderId: ticket.orderId, terminal: allFulfilled, effectivePickupDate,
        operationalCompletion: allFulfilled ? await new FulfillmentDashboardRepo(tx as unknown as DbExecutor).previewOperationalCompletion(orgId,ticket.orderId,requested) : null,
        notes: payload.notes ?? null, travelerJobIds: (payload.travelerJobIds ?? []).slice().sort(), saveTravelerSnapshot: !travelerJobs.length,
        items: Array.from(requested, ([orderLineItemId, quantity]) => ({ orderLineItemId, quantity, stock: pickupStock.find(l => l.id === orderLineItemId)?.stock ?? null,
          remainingBefore: projections[lines.findIndex(l => l.id === orderLineItemId)].remainingQuantity })).sort((a,b) => a.orderLineItemId.localeCompare(b.orderLineItemId)) } };
      const [handoff] = await tx.insert(pickupHandoffs).values({ organizationId: orgId, pickupTicketId: ticketId, orderId: ticket.orderId, handedOffByUserId: safeActorUserId, notes: payload.notes ?? null, effectivePickupDate, clientRequestId: payload.clientRequestId ?? null }).returning();
      await moveFulfillmentStock(tx, orgId, safeActorUserId, pickupStock.flatMap(line => line.stock?.status === 'tracked' && line.stock.materialId
        ? [{ materialId: line.stock.materialId, orderId: line.orderId, quantity: -requested.get(line.id)! }] : []), `Pickup handoff ${handoff.id}`);
      await bindPickupTravelers(tx, orgId, travelerJobs, handoff.id);
      await tx.insert(pickupHandoffItems).values(Array.from(requested.entries()).map(([orderLineItemId, quantity]) => ({
        organizationId: orgId, pickupHandoffId: handoff.id, orderId: ticket.orderId, orderLineItemId, quantity,
        stockMaterialId: stockByLine.get(orderLineItemId)?.materialId ?? null,
      })));
      const now = new Date();
      const [updatedTicket] = await tx.update(pickupTickets).set({
        status: allFulfilled ? 'PICKED_UP' : ticket.status, pickedUpAt: allFulfilled ? now : null, updatedAt: now,
      }).where(and(eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId))).returning();
      await tx.update(orders).set({ fulfillmentStatus: allFulfilled ? 'delivered' : 'partially_picked_up', updatedAt: now.toISOString() })
        .where(and(eq(orders.id, ticket.orderId), eq(orders.organizationId, orgId)));
      await tx.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId: safeActorUserId, entityType: 'PICKUP_TICKET', entityId: ticketId,
        eventType: 'PICKUP_HANDOFF_RECORDED', payloadJson: { handoffId: handoff.id, itemCount: requested.size, terminal: allFulfilled, ...(travelerContext ? { travelerContext: { ...travelerContext, pickupHandoffId: handoff.id } } : {}) } });
      await consumePhysicalReadyQuantities(tx, orgId, requested);
      await new FulfillmentDashboardRepo(tx as any).reconcileOperationalCompletion(orgId, ticket.orderId, tx as any, actorUserId);
      stageFulfillmentQueue(orgId, ticket.orderId, allFulfilled
        ? { kind: 'pickup', entityId: ticket.id, effectiveAt: updatedTicket.pickedUpAt ? new Date(updatedTicket.pickedUpAt).toISOString() : null }
        : undefined);
      return { ok: true as const, ticket: updatedTicket, handoff, terminal: allFulfilled };
    }), { origin: 'staff' });
  }

  async markPickedUp(orgId: string, ticketId: string, actorUserId?: string | null) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const [ticket] = await tx
        .select()
        .from(pickupTickets)
        .where(and(eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId)))
        .limit(1);

      if (!ticket) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup ticket not found' };
      if (ticket.status !== 'READY_FOR_PICKUP') {
        return { ok: false as const, code: 'INVALID_STATE', message: 'Only READY_FOR_PICKUP tickets can be marked PICKED_UP' };
      }

      const [updated] = await tx
        .update(pickupTickets)
        .set({
          status: 'PICKED_UP',
          pickedUpAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(pickupTickets.id, ticketId),
          eq(pickupTickets.organizationId, orgId),
          eq(pickupTickets.status, 'READY_FOR_PICKUP'),
        ))
        .returning();

      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'PICKUP_TICKET',
        entityId: ticketId,
        eventType: 'PICKUP_PICKED_UP',
        payloadJson: {},
      });

      await tx
        .update(orders)
        .set({
          fulfillmentStatus: 'delivered',
          updatedAt: new Date().toISOString(),
        })
        .where(and(eq(orders.id, ticket.orderId), eq(orders.organizationId, orgId)));

      stageFulfillmentQueue(orgId, ticket.orderId, { kind: 'pickup', entityId: ticket.id,
        effectiveAt: updated?.pickedUpAt ? new Date(updated.pickedUpAt).toISOString() : null });

      return { ok: true as const, ticket: updated };
    }), { origin: 'staff' });
  }

  async getTicketByOrder(orgId: string, orderId: string) {
    const [ticket] = await this.dbInstance
      .select()
      .from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId)))
      .limit(1);
    return ticket || null;
  }

  async getTicketById(orgId: string, ticketId: string) {
    const [ticket] = await this.dbInstance
      .select()
      .from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.id, ticketId)))
      .limit(1);
    return ticket || null;
  }

  async listTickets(orgId: string, filters: {
    status?: string;
    search?: string;
    page: number;
    pageSize: number;
  }) {
    const conditions = [eq(pickupTickets.organizationId, orgId)] as any[];

    if (filters.status && filters.status !== 'all') {
      conditions.push(eq(pickupTickets.status, filters.status.toUpperCase()));
    }

    const whereClause = and(...conditions);

    const [{ total }] = await this.dbInstance
      .select({ total: sql<number>`count(*)::int` })
      .from(pickupTickets)
      .where(whereClause);

    const rows = await this.dbInstance
      .select()
      .from(pickupTickets)
      .where(whereClause)
      .orderBy(desc(pickupTickets.updatedAt), desc(pickupTickets.createdAt))
      .limit(filters.pageSize)
      .offset((filters.page - 1) * filters.pageSize);

    return { rows, total };
  }
}

export class FulfillmentDashboardRepo {
  async previewOperationalCompletion(orgId: string, orderId: string, quantities: Map<string, number>) {
    const physical = (await this.listLineEligibility(orgId,{orderIds:[orderId]})).filter(l => l.projection.requiresFulfillment);
    if (!physical.length || physical.some(l => l.projection.remainingQuantity > (quantities.get(l.id) ?? 0))) return null;
    if (physical.some(l => l.projection.productionCompleteQuantity < l.projection.orderedQuantity)) throw new FulfillmentHttpError(409,'Complete production before finishing fulfillment.','PRODUCTION_NOT_COMPLETE');
    await this.assertNoActiveProduction(orgId,orderId,this.dbInstance);
    const [order] = await this.dbInstance.select({state:orders.state,pill:orders.statusPillId}).from(orders).where(and(eq(orders.organizationId,orgId),eq(orders.id,orderId)));
    if (!order || !['open','production_complete','closed'].includes(order.state)) throw new FulfillmentHttpError(409,'Order cannot be operationally completed.','OPERATIONAL_COMPLETION_STATE_CONFLICT');
    const [current] = order.pill ? await this.dbInstance.select({key:orderStatusPills.key}).from(orderStatusPills).where(and(eq(orderStatusPills.organizationId,orgId),eq(orderStatusPills.id,order.pill))) : [];
    if (current && ['closed','complete'].includes(current.key)) return {orderId,statusPillId:order.pill};
    const [target] = await this.dbInstance.select({id:orderStatusPills.id}).from(orderStatusPills).where(and(eq(orderStatusPills.organizationId,orgId),eq(orderStatusPills.key,'complete'),eq(orderStatusPills.isActive,true))).limit(1);
    if (!target) throw new FulfillmentHttpError(409,'Active Complete status pill is unavailable.','COMPLETE_STATUS_PILL_UNAVAILABLE');
    return {orderId,statusPillId:target.id};
  }
  constructor(private readonly dbInstance: DbExecutor = db) {}

  async getAdministrativeCorrectionPreview(orgId: string, orderId: string) {
    const [order] = await this.dbInstance.select().from(orders)
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).limit(1);
    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
    const lines = await this.listLineEligibility(orgId, { orderIds: [orderId] });
    const resolutions = await this.dbInstance.select().from(fulfillmentAdministrativeReconciliations)
      .where(and(eq(fulfillmentAdministrativeReconciliations.organizationId, orgId), eq(fulfillmentAdministrativeReconciliations.orderId, orderId)))
      .orderBy(fulfillmentAdministrativeReconciliations.id);
    const corrections = await this.dbInstance.select({ id: fulfillmentEvents.id }).from(fulfillmentEvents)
      .where(and(eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityType, 'ORDER'), eq(fulfillmentEvents.entityId, orderId), eq(fulfillmentEvents.eventType, ADMINISTRATIVE_FULFILLMENT_REOPENED)))
      .orderBy(fulfillmentEvents.id);
    const preview = administrativeCorrectionPreview(order, lines.sort((a, b) => a.id.localeCompare(b.id)));
    const expectedState = createHash('sha256').update(JSON.stringify({ preview, state: order.state, status: order.status, updatedAt: order.updatedAt, resolutions, corrections })).digest('hex');
    return { ...preview, expectedState };
  }

  private deriveShipStatus(ordered: number, shipped: number): DerivedOrderFulfillmentStatus {
    if (shipped <= 0) return 'READY';
    if (shipped >= ordered) return 'SHIPPED';
    return 'PARTIAL';
  }

  private deriveShipQueueStatus(orderFulfillmentStatus: string | null | undefined, ordered: number, shipped: number): 'DRAFT' | 'READY' | 'PARTIAL' | 'SHIPPED' {
    const derived = this.deriveShipStatus(ordered, shipped);
    if (derived !== 'READY') return derived;
    return cleanText(orderFulfillmentStatus).toLowerCase() === 'packed' ? 'READY' : 'DRAFT';
  }

  private derivePickupQueueStatus(orderFulfillmentStatus: string | null | undefined, ticket?: { status?: string | null } | null): string {
    const ticketStatus = cleanText(ticket?.status).toUpperCase();
    if (ticketStatus === 'READY_FOR_PICKUP' || ticketStatus === 'PICKED_UP') return ticketStatus;
    return cleanText(orderFulfillmentStatus).toLowerCase() === 'packed' ? 'READY' : 'DRAFT';
  }

  private async getPickupRetentionDays(orgId: string): Promise<number> {
    const [org] = await this.dbInstance
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return getPickupRetentionDaysFromSettings(org?.settings);
  }

  private isPickedUpTicketArchived(ticket: any, retentionDays: number, nowMs = Date.now()): boolean {
    return isPickedUpArchivedForRetention(ticket, retentionDays, nowMs);
  }

  async pickupArchiveEvidence(orgId: string, ticketId: string, lock = false) {
    const query = this.dbInstance.select({ id: pickupTickets.id, status: pickupTickets.status, pickedUpAt: pickupTickets.pickedUpAt }).from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.id, ticketId))).limit(1);
    const [ticket] = await (lock ? query.for('update') : query);
    if (!ticket) throw new FulfillmentHttpError(404, 'Pickup ticket not found', 'NOT_FOUND');
    const retentionDays = await this.getPickupRetentionDays(orgId);
    if (!this.isPickedUpTicketArchived(ticket, retentionDays)) throw new FulfillmentHttpError(409, 'This pickup has not reached archive retention.', 'PICKUP_RETENTION_NOT_DUE');
    const [existing] = await this.dbInstance
      .select({ id: fulfillmentEvents.id })
      .from(fulfillmentEvents)
      .where(and(
        eq(fulfillmentEvents.organizationId, orgId),
        eq(fulfillmentEvents.entityType, 'PICKUP_TICKET'),
        eq(fulfillmentEvents.entityId, ticketId),
        eq(fulfillmentEvents.eventType, 'FULFILLMENT_AUTO_ARCHIVED'),
      ))
      .limit(1);

    return { ticketId, retentionDays, pickedUpAt: ticket.pickedUpAt?.toISOString(), recorded: !!existing };
  }

  async recordPickupArchive(orgId: string, ticketId: string, actorUserId: string) {
    const { retentionDays, recorded } = await this.pickupArchiveEvidence(orgId, ticketId, true);
    if (recorded) return { ticketId, replayed: true };

    await this.dbInstance.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId,
      entityType: 'PICKUP_TICKET',
      entityId: ticketId,
      eventType: 'FULFILLMENT_AUTO_ARCHIVED',
      payloadJson: {
        reason: `Auto-archived picked-up fulfillment after ${retentionDays} days`,
        retentionDays,
      },
    });
    return { ticketId, replayed: false };
  }

  async listLineEligibility(orgId: string, input: {
    orderIds?: string[]; lineItemIds?: string[]; excludeShipmentId?: string; lockStock?: boolean;
  }, executor: Pick<DbExecutor, 'select'> = this.dbInstance): Promise<FulfillmentLineEligibilityRecord[]> {
    const orderIds = Array.from(new Set(input.orderIds ?? [])).filter(Boolean);
    const lineItemIds = Array.from(new Set(input.lineItemIds ?? [])).filter(Boolean);
    if (orderIds.length === 0 && lineItemIds.length === 0) return [];

    const scope = orderIds.length > 0
      ? inArray(orderLineItems.orderId, orderIds)
      : inArray(orderLineItems.id, lineItemIds);
    const lines = await executor.select({
      id: orderLineItems.id,
      orderId: orderLineItems.orderId,
      productName: products.name,
      stockMaterialId: configuredStockMaterial,
      quantity: orderLineItems.quantity,
      standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
      workflowState: orderLineItems.workflowState,
      lifecycleStatus: orderLineItems.status,
      productionBypassed: orderLineItems.productionBypassed,
      lineItemRole: orderLineItems.lineItemRole,
      workflowIntent: products.workflowIntent,
      requiresProductionJob: products.requiresProductionJob,
    }).from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .innerJoin(products, eq(products.id, orderLineItems.productId))
      .where(and(eq(orders.organizationId, orgId), eq(products.organizationId, orgId), scope));
    if (lines.length === 0) return [];

    const ids = lines.map((line) => line.id);
    const [owners, producedRows, shippedRows, pickedUpRows, readyRows, administrativeRows] = await Promise.all([
      resolveActiveProductionOwners(executor, {
        organizationId: orgId,
        lineItemIds: ids,
        debugLabel: 'FulfillmentDashboardRepo.listLineEligibility',
      }),
      executor.select({
        lineItemId: productionRunMembers.orderLineItemId,
        quantity: sql<number>`COALESCE(SUM(${productionRunMembers.successfulQuantity}), 0)::int`,
      }).from(productionRunMembers)
        .innerJoin(productionRuns, eq(productionRuns.id, productionRunMembers.productionRunId))
        .where(and(
          eq(productionRunMembers.organizationId, orgId),
          eq(productionRuns.organizationId, orgId),
          inArray(productionRunMembers.orderLineItemId, ids),
          notInArray(productionRuns.status, ['cancelled', 'canceled'] as any),
        ))
        .groupBy(productionRunMembers.orderLineItemId),
      executor.select({
        lineItemId: shipmentItems.orderLineItemId,
        quantity: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int`,
      }).from(shipmentItems)
        .innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
        .where(and(
          eq(shipmentItems.organizationId, orgId),
          eq(shipments.organizationId, orgId),
          eq(shipments.status, 'SHIPPED'),
          inArray(shipmentItems.orderLineItemId, ids),
        ))
        .groupBy(shipmentItems.orderLineItemId),
      executor.select({
        lineItemId: pickupHandoffItems.orderLineItemId,
        quantity: sql<number>`COALESCE(SUM(${pickupHandoffItems.quantity}), 0)::int`,
      }).from(pickupHandoffItems)
        .innerJoin(pickupHandoffs, eq(pickupHandoffs.id, pickupHandoffItems.pickupHandoffId))
        .where(and(
          eq(pickupHandoffItems.organizationId, orgId),
          eq(pickupHandoffs.organizationId, orgId),
          inArray(pickupHandoffItems.orderLineItemId, ids),
        ))
        .groupBy(pickupHandoffItems.orderLineItemId),
      executor.select({
        lineItemId: fulfillmentReadyQuantities.orderLineItemId,
        quantity: fulfillmentReadyQuantities.readyWaitingQuantity,
      }).from(fulfillmentReadyQuantities).where(and(
        eq(fulfillmentReadyQuantities.organizationId, orgId),
        inArray(fulfillmentReadyQuantities.orderLineItemId, ids),
      )),
      executor.select({
        lineItemId: fulfillmentAdministrativeReconciliations.lineItemId,
        quantity: sql<number>`COALESCE(SUM(${fulfillmentAdministrativeReconciliations.reconciledQuantity}), 0)::int`,
      }).from(fulfillmentAdministrativeReconciliations).where(and(
        eq(fulfillmentAdministrativeReconciliations.organizationId, orgId),
        inArray(fulfillmentAdministrativeReconciliations.lineItemId, ids),
      )).groupBy(fulfillmentAdministrativeReconciliations.lineItemId),
    ]);
    const reversalQuantities = await readTerminalReversalQuantities(executor, orgId, ids);
    const producedByLine = new Map(producedRows.map((row) => [row.lineItemId, Number(row.quantity || 0)]));
    const reversedShipmentByLine = reversalQuantities.shipment;
    const reversedPickupByLine = reversalQuantities.pickup;
    const shippedByLine = new Map(shippedRows.map((row) => [row.lineItemId, netTerminalFulfillmentQuantity(row.quantity, reversedShipmentByLine.get(row.lineItemId) ?? 0)]));
    const pickedUpByLine = new Map(pickedUpRows.map((row) => [row.lineItemId, netTerminalFulfillmentQuantity(row.quantity, reversedPickupByLine.get(row.lineItemId) ?? 0)]));
    const readyByLine = new Map(readyRows.map((row) => [row.lineItemId, Number(row.quantity || 0)]));
    const administrativelyReconciledByLine = new Map(administrativeRows.map((row) => [row.lineItemId, netTerminalFulfillmentQuantity(row.quantity, reversalQuantities.administrative.get(row.lineItemId) ?? 0)]));

    const projected = lines.map((line) => {
      const owner = owners.get(line.id);
      const quantities = {
        workflowIntent: line.workflowIntent,
        requiresProductionJob: line.requiresProductionJob,
        lineItemRole: line.lineItemRole,
        productionBypassed: line.productionBypassed,
        workflowState: line.workflowState,
        lifecycleStatus: line.lifecycleStatus,
        activeOwnerStationKey: owner?.stationKey,
        activeOwnerStepKey: owner?.stepKey,
        activeOwnerStatus: owner?.status,
        orderedQuantity: Number(line.quantity || 0),
        productionCompleteQuantity: (producedByLine.get(line.id) ?? 0) + line.standaloneProductionCompletedQuantity,
        shippedQuantity: shippedByLine.get(line.id) ?? 0,
        pickedUpQuantity: pickedUpByLine.get(line.id) ?? 0,
        administrativelyReconciledQuantity: administrativelyReconciledByLine.get(line.id) ?? 0,
        readyWaitingQuantity: readyByLine.get(line.id) ?? 0,
      };
      return { line, quantities, projection: resolveFulfillmentLineQuantity(quantities) };
    });
    const candidates = projected.flatMap(({ line, projection }) => projection.requiresFulfillment && !projection.productionRequired
      ? [{ id: line.id, materialId: line.stockMaterialId }] : []);
    const stockByLine = await readStockAvailability(executor, orgId, candidates, input);
    return projected.map(({ line, quantities, projection }) => {
      const stock = stockByLine.get(line.id);
      return { id: line.id, orderId: line.orderId, productName: line.productName, stock,
        projection: stock?.readyCapacity == null ? projection
          : resolveFulfillmentLineQuantity({ ...quantities, readyWaitingQuantity: stock.readyCapacity }),
      };
    });
  }

  /** Physical completion and downstream financial closure share this narrow
   * operational transition. Call only from a mutation, inside its transaction.
   * Fulfillment station visibility already follows these net quantities; retain
   * its ownership/history so a supported reversal can make remaining work visible.
   */
  async reconcileOperationalCompletion(orgId: string, orderId: string, executor: DbExecutor, actorUserId?: string | null, previewOnly = false) {
    const [order] = await executor.select({ state: orders.state, status: orders.status, canonicalState: orders.canonicalState,
      fulfillmentStatus: orders.fulfillmentStatus, routingTarget: orders.routingTarget, canceledAt: orders.canceledAt,
    }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
      .for('no key update').limit(1);
    if (!order || isCanceledOrder(order)) return { complete: false as const, order };
    await executor.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems}
      WHERE ${orderLineItems.orderId} = ${orderId} ORDER BY ${orderLineItems.id} FOR UPDATE`);
    const lines = await this.listLineEligibility(orgId, { orderIds: [orderId] }, executor);
    const physical = lines.filter(line => line.projection.requiresFulfillment);
    // This milestone reconciles physical completion, not an empty/service-only
    // Order's lifecycle. Preserve its existing explicit production/close gates.
    if (order.state === 'open' && physical.length === 0) return { complete: false as const, order };
    const complete = lines.length > 0 && physical.every(line => line.projection.remainingQuantity === 0);
    if (!complete) return { complete: false as const, order };
    if (physical.some(line => line.projection.productionCompleteQuantity < line.projection.orderedQuantity)) {
      throw new FulfillmentHttpError(409, 'Fulfillment quantities are complete, but physical production remains unfinished. Complete or reconcile the production work before finishing this job.', 'PRODUCTION_NOT_COMPLETE');
    }
    await this.assertNoActiveProduction(orgId, orderId, executor);
    if (!['open', 'production_complete', 'closed'].includes(String(order.state))) {
      throw new FulfillmentHttpError(409, 'The Order lifecycle cannot be operationally completed from its current state.', 'OPERATIONAL_COMPLETION_STATE_CONFLICT');
    }
    const fulfillmentStatus = physical.length === 0 ? order.fulfillmentStatus
      : order.fulfillmentStatus === 'delivered' || physical.some(line => line.projection.pickedUpQuantity > 0 || line.projection.administrativelyReconciledQuantity > 0)
        ? 'delivered' : 'shipped';
    const patch = { ...operationalCompletionOrderPatch(order), fulfillmentStatus, routingTarget: null };
    if (previewOnly) return {complete:true as const,order:{...order,...patch}};
    if ((order.state !== 'closed' && (order.state !== 'production_complete' || order.status !== 'operationally_complete' || order.canonicalState !== 'completed')) ||
        order.routingTarget !== null || order.fulfillmentStatus !== fulfillmentStatus) {
      await executor.update(orders).set({ ...patch, updatedAt: new Date().toISOString() })
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
      const safeActorUserId = await resolveExistingActorUserId(executor, actorUserId);
      await executor.insert(fulfillmentEvents).values({ organizationId: orgId, actorUserId: safeActorUserId,
        entityType: 'ORDER', entityId: orderId, eventType: 'FULFILLMENT_OPERATIONALLY_COMPLETED',
        payloadJson: { previousState: order.state, previousStatus: order.status, fulfillmentStatus,
          source: 'canonical_fulfillment_quantities', financialStateChanged: false },
      });
      stageFulfillmentQueue(orgId, orderId);
    }
    await synchronizeCompletedProductionBulletInTransaction(executor, {
      organizationId: orgId, orderId, actorUserId, reason: 'Canonical fulfillment completed the Order', source: 'fulfillment_completion',
    });
    return { complete: true as const, order: { ...order, ...patch } };
  }

  /**
   * Atomically records the administrative part of a Close Job Override. The
   * row is a durable operational fact, not a substitute for a shipment or
   * pickup handoff. Passing the transaction from the service keeps the parent
   * status, evidence, event, and audit in one commit.
   */
  async reconcileAdministrativeFulfillment(orgId: string, input: {
    orderId: string;
    actorUserId?: string | null;
    reason: string;
    note?: string | null;
    sourceInvoiceId?: string | null;
  }, executor: DbExecutor) {
    await executor.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${orderLineItems.orderId} = ${input.orderId} FOR UPDATE`);
    if (await hasActiveRepackDraft(executor, orgId, input.orderId)) {
      return { ok: false as const, code: 'REPACK_DRAFT_REQUIRED', message: 'Finish the replacement shipment before reconciling historical fulfillment.' };
    }
    await this.assertNoActiveProduction(orgId, input.orderId, executor);
    const before = (await this.listLineEligibility(orgId, { orderIds: [input.orderId] }, executor))
      .filter((line) => line.projection.requiresFulfillment);
    const incompleteProduction = before.find((line) =>
      line.projection.productionCompleteQuantity < line.projection.orderedQuantity,
    );
    if (incompleteProduction) {
      return { ok: false as const, code: 'PRODUCTION_NOT_COMPLETE', message: 'Every physical line must be production-complete before administrative fulfillment can be reconciled.' };
    }

    const allocations = before
      .map((line) => ({ lineItemId: line.id, quantity: line.projection.remainingQuantity }))
      .filter((allocation) => allocation.quantity > 0);
    const safeActorUserId = await resolveExistingActorUserId(executor, input.actorUserId);
    if (allocations.length > 0) {
      const resolutions = await executor.insert(fulfillmentAdministrativeReconciliations).values(allocations.map((allocation) => ({
        organizationId: orgId,
        orderId: input.orderId,
        lineItemId: allocation.lineItemId,
        reconciledQuantity: allocation.quantity,
        source: 'close_job_override',
        reason: input.reason,
        note: input.note?.trim() || null,
        sourceInvoiceId: input.sourceInvoiceId ?? null,
        actorUserId: safeActorUserId,
      }))).returning();
      const [order] = await executor.select({ shippingMethod: orders.shippingMethod }).from(orders)
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, input.orderId))).limit(1);
      await executor.insert(fulfillmentEvents).values({
        organizationId: orgId, entityType: 'ORDER', entityId: input.orderId,
        actorUserId: safeActorUserId, eventType: 'FULFILLMENT_ADMINISTRATIVELY_RESOLVED',
        payloadJson: { source: 'close_job_override', reason: input.reason, note: input.note ?? null,
          intendedFulfillmentMethod: effectiveOrderFulfillmentMethod(order?.shippingMethod),
          items: resolutions.map(resolution => ({ resolutionId: resolution.id, orderLineItemId: resolution.lineItemId,
            quantity: resolution.reconciledQuantity,
            orderedQuantity: before.find(line => line.id === resolution.lineItemId)?.projection.orderedQuantity,
            physicallyFulfilledQuantity: before.find(line => line.id === resolution.lineItemId)?.projection.fulfilledQuantity })),
        },
      });
    }

    const after = (await this.listLineEligibility(orgId, { orderIds: [input.orderId] }, executor))
      .filter((line) => line.projection.requiresFulfillment);
    const remainingQuantity = after.reduce((total, line) => total + line.projection.remainingQuantity, 0);
    if (remainingQuantity !== 0) throw new FulfillmentHttpError(409, 'Administrative fulfillment is incomplete.', 'FULFILLMENT_RECONCILIATION_INCOMPLETE');
    // Close station ownership as administrative work, without a physical
    // shipment/pickup event. The service records this in its override audit.
    const completedFulfillmentJobs = await executor.update(productionJobs).set({ status: 'done', completedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(productionJobs.organizationId, orgId), eq(productionJobs.orderId, input.orderId),
        eq(productionJobs.stationKey, 'fulfillment'),
        sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
      )).returning({ id: productionJobs.id });
    return {
      ok: true as const,
      completedFulfillmentJobIds: completedFulfillmentJobs.map(row => row.id),
      allocations,
      remainingQuantity,
      physicallyFulfilledQuantity: after.reduce((total, line) => total + line.projection.fulfilledQuantity, 0),
      administrativelyReconciledQuantity: after.reduce((total, line) => total + line.projection.administrativelyReconciledQuantity, 0),
    };
  }

  /** Administrative fulfillment never completes a production owner or a run.
   * Those must pass the existing production completion/bootstrap operation. */
  async assertNoActiveProduction(orgId: string, orderId: string, executor: DbExecutor) {
    const active = await executor.select({ id: productionJobs.id }).from(productionJobs).where(and(
      eq(productionJobs.organizationId, orgId), eq(productionJobs.orderId, orderId),
      sql`lower(coalesce(${productionJobs.stationKey}, '')) <> 'fulfillment'`,
      sql`lower(coalesce(${productionJobs.status}, '')) not in ('done', 'void', 'canceled', 'cancelled')`,
    )).limit(1);
    if (active.length) throw new FulfillmentHttpError(409, 'Production work remains.', 'PRODUCTION_NOT_COMPLETE');
    const runs = await executor.select({ id: productionRuns.id }).from(productionRuns)
      .innerJoin(productionRunMembers, eq(productionRunMembers.productionRunId, productionRuns.id))
      .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
      .where(and(eq(productionRuns.organizationId, orgId), eq(orderLineItems.orderId, orderId),
        inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]),
      )).limit(1);
    if (runs.length) throw new FulfillmentHttpError(409, 'An active production run still owns this order.', 'ACTIVE_COMBINED_RUN_CONFLICT');
  }

  /** Explicit, idempotent repair for the narrow legacy workflow proven by both
   * the historical Fulfillment event and its paired Close Job Override audit.
   * This never runs from the queue or migration path; the operator-only script
   * must request apply mode. */
  async backfillProvenLegacyCloseJobOverride(orgId: string, orderId: string) {
    // Keep the older operator entry point on the same guarded repair path.
    const { applyHistoricalCloseJobOperationalRepair } = await import('../historicalCloseJobOperationalRepairService');
    try {
      return await applyHistoricalCloseJobOperationalRepair(this.dbInstance, { organizationId: orgId, orderId });
    } catch (error: any) {
      if (!error.preview) throw error;
      return { status: 'skipped' as const, reason: 'HISTORICAL_OPERATIONAL_REPAIR_BLOCKED', preview: error.preview };
    }
  }

  async getFulfillmentLifecycleDiagnostic(orgId: string, orderNumber: string) {
    const requestedOrderNumber = cleanText(orderNumber);
    if (!requestedOrderNumber) {
      return {
        found: false as const,
        requestedOrderNumber,
        reason: 'ORDER_NUMBER_REQUIRED',
      };
    }
    const [order] = await this.dbInstance.select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      displayNumber: orders.displayNumber,
      state: orders.state,
      status: orders.status,
      fulfillmentStatus: orders.fulfillmentStatus,
      shippingMethod: orders.shippingMethod,
      routingTarget: orders.routingTarget,
      canceledAt: orders.canceledAt,
    // This is deliberately the identity read. It must stay independent of
    // queue eligibility and every optional fulfillment child so an operator
    // can inspect a healthy, terminal, or incomplete legacy order by its
    // public order number.
    }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.orderNumber, requestedOrderNumber))).limit(1);
    if (!order) {
      return {
        found: false as const,
        requestedOrderNumber,
        reason: 'ORDER_NOT_FOUND_IN_SCOPE',
      };
    }
    const lines = await this.listLineEligibility(orgId, { orderIds: [order.id] });
    const [administrativeRows, events, audits, checklist] = await Promise.all([
      this.dbInstance.select().from(fulfillmentAdministrativeReconciliations).where(and(eq(fulfillmentAdministrativeReconciliations.organizationId, orgId), eq(fulfillmentAdministrativeReconciliations.orderId, order.id))),
      this.dbInstance.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityType, 'ORDER'), eq(fulfillmentEvents.entityId, order.id))),
      this.dbInstance.select().from(auditLogs).where(and(eq(auditLogs.organizationId, orgId), eq(auditLogs.entityType, 'order'), eq(auditLogs.entityId, order.id))),
      this.getChecklistItemsForOrder(orgId, order.id),
    ]);
    const quantities = summarizeFulfillmentOrderQuantities(lines.map((line) => line.projection));
    return {
      found: true as const,
      requestedOrderNumber,
      reason: 'ORDER_FOUND_IN_SCOPE',
      order,
      lines,
      quantities,
      administrativeRows,
      fulfillmentEvents: events,
      closeJobOverrideAudits: audits.filter((audit) => audit.actionType === 'ORDER_HISTORICAL_FULFILLMENT_RECONCILED'),
      checklist,
      activeFulfillment: isFulfillmentQueueEligibleOrder(order) && quantities.physicalLineCount > 0 && quantities.remainingQuantity > 0,
    };
  }

  /** Adjust Fulfillment's mutable ready pool. Handoffs and shipments are
   * deliberately not touched here: they are immutable evidence of fulfillment. */
  async adjustReadyQuantities(orgId: string, orderId: string, items: Array<{ orderLineItemId: string; quantityDelta: number }>, actorUserId: string, reason: string, options: ReadyAdjustmentOptions = {}) {
    return this.dbInstance.transaction((tx) => this.adjustReadyQuantitiesInTransaction(tx, orgId, orderId, items, actorUserId, reason,
      options.stockConfirmation ? 'operator_stock_confirmation' : 'operator_physical_confirmation', options));
  }

  async adjustReadyQuantitiesInTransaction(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], orgId: string, orderId: string, items: Array<{ orderLineItemId: string; quantityDelta: number }>, actorUserId: string, reason: string, source = 'operator_physical_confirmation', options: ReadyAdjustmentOptions = {}, previewOnly = false) {
      if (reason.trim().length < 10 || reason.trim().length > 500) return {
        ok: false as const, code: 'READY_REASON_REQUIRED', message: 'Explain the physical-readiness confirmation or correction.' };
      const [order] = await tx.select({
        id: orders.id,
        shippingMethod: orders.shippingMethod,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
      }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).limit(1);
      if (!order) return { ok: false as const, code: 'NOT_FOUND', message: 'Order not found' };
      if (isCanceledOrder(order)) return { ok: false as const, code: 'ORDER_CANCELLED', message: 'Cancelled orders cannot change fulfillment readiness' };

      const requested = new Map<string, number>();
      for (const item of items) requested.set(item.orderLineItemId, (requested.get(item.orderLineItemId) ?? 0) + Math.trunc(Number(item.quantityDelta)));
      if (!requested.size || Array.from(requested.values()).some((value) => !Number.isInteger(value) || value === 0)) {
        return { ok: false as const, code: 'INVALID_READY_ITEMS', message: 'Readiness adjustments require non-zero integer quantities.' };
      }

      if (!previewOnly) await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${orderLineItems.orderId} = ${orderId} ORDER BY ${orderLineItems.id} FOR UPDATE`);
      if (options.clientRequestId) {
        const [replay] = await tx.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityId, orderId),
          eq(fulfillmentEvents.eventType, 'FULFILLMENT_READY'), sql`${fulfillmentEvents.payloadJson}->>'clientRequestId' = ${options.clientRequestId}`)).limit(1);
        if (replay) return { ok: true as const, shippingMethod: order.shippingMethod, replayed: true };
      }
      const eligibility = await this.listLineEligibility(orgId, { orderIds: [orderId] }, tx);
      for (const [lineId, delta] of Array.from(requested)) {
        const line = eligibility.find(entry => entry.id === lineId);
        const projection = line?.projection;
        if (options.stockConfirmation && (line?.stock?.status !== 'untracked' || delta <= 0)) return {
          ok: false as const, code: 'STOCK_CONFIRMATION_UNAVAILABLE', message: 'Physical confirmation is only available for untracked stock. Use Inventory to reconcile tracked quantities.' };
        if (line?.stock && line.stock.status !== 'untracked') return {
          ok: false as const, code: 'STOCK_INVENTORY_MANAGED', message: 'Stock readiness comes from Inventory. Reconcile tracked quantities in Inventory.' };
        // A reviewed physical inspection opts into CAS independently of the
        // production-completion guard; ordinary DEV stock policy stays intact.
        if (options.expectedReadyByLine && projection?.readyWaitingQuantity !== options.expectedReadyByLine[lineId]) return {
          ok: false as const, code: 'READINESS_CHANGED', message: 'Ready quantities changed after review. Preview the bulk action again.' };
        if (options.requireProductionComplete && (!projection?.requiresFulfillment || delta > projection.productionCompleteQuantity - projection.operationallyFulfilledQuantity - projection.readyWaitingQuantity)) {
          return { ok: false as const, code: 'PRODUCTION_NOT_COMPLETE', message: 'Resolve production completion before marking these units ready.' };
        }
      }
      const lines = await tx.select({ id: orderLineItems.id, quantity: orderLineItems.quantity,
        workflowState: orderLineItems.workflowState, lifecycleStatus: orderLineItems.status })
        .from(orderLineItems).where(eq(orderLineItems.orderId, orderId));
      const lineById = new Map(lines.map((line) => [line.id, line]));
      if (Array.from(requested.keys()).some((lineItemId) => !lineById.has(lineItemId))) {
        return { ok: false as const, code: 'LINE_ITEM_NOT_FOUND', message: 'Readiness line item does not belong to this order.' };
      }

      const lineIds = lines.map((line) => line.id);
      const [readyRows, shippedRows, pickedRows, administrativeRows, reservedByLine, productionOwners] = await Promise.all([
        tx.select().from(fulfillmentReadyQuantities).where(and(eq(fulfillmentReadyQuantities.organizationId, orgId), eq(fulfillmentReadyQuantities.orderId, orderId))),
        tx.select({ lineItemId: shipmentItems.orderLineItemId, quantity: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int` })
          .from(shipmentItems).innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
          .where(and(eq(shipmentItems.organizationId, orgId), eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'), inArray(shipmentItems.orderLineItemId, lineIds))).groupBy(shipmentItems.orderLineItemId),
        tx.select({ lineItemId: pickupHandoffItems.orderLineItemId, quantity: sql<number>`COALESCE(SUM(${pickupHandoffItems.quantity}), 0)::int` })
          .from(pickupHandoffItems).innerJoin(pickupHandoffs, eq(pickupHandoffs.id, pickupHandoffItems.pickupHandoffId))
          .where(and(eq(pickupHandoffItems.organizationId, orgId), eq(pickupHandoffs.organizationId, orgId), inArray(pickupHandoffItems.orderLineItemId, lineIds))).groupBy(pickupHandoffItems.orderLineItemId),
        tx.select({ lineItemId: fulfillmentAdministrativeReconciliations.lineItemId, quantity: sql<number>`COALESCE(SUM(${fulfillmentAdministrativeReconciliations.reconciledQuantity}), 0)::int` })
          .from(fulfillmentAdministrativeReconciliations)
          .where(and(eq(fulfillmentAdministrativeReconciliations.organizationId, orgId), inArray(fulfillmentAdministrativeReconciliations.lineItemId, lineIds))).groupBy(fulfillmentAdministrativeReconciliations.lineItemId),
        new ShipmentRepo().listDraftReservationQuantities(orgId, lineIds, undefined, tx as unknown as DbExecutor),
        resolveActiveProductionOwners(tx, { organizationId: orgId, lineItemIds: lineIds,
          debugLabel: 'FulfillmentDashboardRepo.adjustReadyQuantities' }),
      ]);
      const readyByLine = new Map(readyRows.map((row) => [row.orderLineItemId, Number(row.readyWaitingQuantity || 0)]));
      const reversalQuantities = await readTerminalReversalQuantities(tx, orgId, lineIds);
      const reversedShipmentByLine = reversalQuantities.shipment;
      const reversedPickupByLine = reversalQuantities.pickup;
      const shippedByLine = new Map(shippedRows.map((row) => [row.lineItemId, Math.max(0, Number(row.quantity || 0) - (reversedShipmentByLine.get(row.lineItemId) ?? 0))]));
      const pickedByLine = new Map(pickedRows.map((row) => [row.lineItemId, Math.max(0, Number(row.quantity || 0) - (reversedPickupByLine.get(row.lineItemId) ?? 0))]));
      const administrativelyReconciledByLine = new Map(administrativeRows.map((row) => [row.lineItemId, netTerminalFulfillmentQuantity(row.quantity, reversalQuantities.administrative.get(row.lineItemId) ?? 0)]));
      const adjustments: Array<{ lineItemId: string; quantityDelta: number; next: number; previous: number; productionState: object }> = [];
      for (const [lineItemId, quantityDelta] of Array.from(requested)) {
        const line = lineById.get(lineItemId)!;
        const fulfilled = (shippedByLine.get(lineItemId) ?? 0) + (pickedByLine.get(lineItemId) ?? 0) + (administrativelyReconciledByLine.get(lineItemId) ?? 0);
        const plan = planPhysicalReadyAdjustment({ orderedQuantity: Number(line.quantity || 0), fulfilledQuantity: fulfilled,
          currentReadyQuantity: readyByLine.get(lineItemId) ?? 0, reservedQuantity: reservedByLine.get(lineItemId) ?? 0, quantityDelta });
        if ('code' in plan) return { ok: false as const, code: plan.code,
          message: plan.code === 'QTY_RESERVED' ? 'Ready quantity cannot be reduced below units reserved in DRAFT shipments. Correct those drafts first.'
            : plan.code === 'QTY_EXCEEDS_ORDER' ? 'Ready quantity exceeds the remaining order quantity.'
              : 'Cannot un-ready quantity that has already been picked up or shipped.' };
        const owner = productionOwners.get(lineItemId);
        adjustments.push({ lineItemId, quantityDelta, next: plan.next, previous: plan.previous,
          productionState: { workflowState: line.workflowState, lifecycleStatus: line.lifecycleStatus,
            ownerJobId: owner?.id ?? null, ownerStationKey: owner?.stationKey ?? null, ownerStatus: owner?.status ?? null } });
      }

      // Validate every requested line before touching the mutable pool. Returning a
      // normal error from a transaction commits prior writes, so a multi-line
      // operator action must be fully preflighted to remain all-or-nothing.
      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      if (options.stockConfirmation && !safeActorUserId) return {
        ok: false as const, code: 'STOCK_ACTOR_REQUIRED', message: 'An identified staff member is required to confirm physical stock.' };
      if (previewOnly) return { ok: true as const, adjustments };
      const now = new Date();
      for (const { lineItemId, next } of adjustments) {
        await tx.insert(fulfillmentReadyQuantities).values({
          organizationId: orgId, orderId, orderLineItemId: lineItemId, readyWaitingQuantity: next, updatedByUserId: safeActorUserId, updatedAt: now,
        }).onConflictDoUpdate({
          target: [fulfillmentReadyQuantities.organizationId, fulfillmentReadyQuantities.orderId, fulfillmentReadyQuantities.orderLineItemId],
          set: { readyWaitingQuantity: next, updatedByUserId: safeActorUserId, updatedAt: now },
        });
      }

      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'ORDER',
        entityId: orderId,
        eventType: 'FULFILLMENT_READY',
        payloadJson: { source, reason, ...(options.clientRequestId ? { clientRequestId: options.clientRequestId } : {}),
          operatorUserId: actorUserId ?? null, confirmedAt: now.toISOString(),
          adjustments: adjustments.map(({ lineItemId, quantityDelta, previous, next, productionState }) => ({
            orderLineItemId: lineItemId, quantityDelta, previousReadyQuantity: previous, nextReadyQuantity: next, productionState })) },
      });
      return { ok: true as const, shippingMethod: order.shippingMethod };
  }

  async listFulfillmentQueue(orgId: string, filters: {
    type: 'all' | 'ship' | 'pickup';
    status: string;
    showArchived: boolean;
    overdueOnly: boolean;
    search?: string;
    printer?: string;
    page: number;
    pageSize: number;
    sortBy: 'orderNumber' | 'customer' | 'fulfillmentType' | 'status' | 'dueDate' | 'createdAt' | 'readyQuantity' | 'destination';
    sortDirection: 'asc' | 'desc';
  }) {
    const baseOrderConditions = [
      eq(orders.organizationId, orgId),
      isNull(orders.canceledAt),
      sql`lower(coalesce(${orders.status}, '')) not in ('canceled', 'cancelled')`,
    ] as any[];

    if (filters.search?.trim()) {
      const pattern = `%${filters.search.trim()}%`;
      baseOrderConditions.push(or(
        ilike(orders.orderNumber, pattern),
        ilike(customers.companyName, pattern),
      ));
    }

    const orderRows = await this.dbInstance
      .select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        shippingMethod: orders.shippingMethod,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        routingTarget: orders.routingTarget,
        productionCompletedAt: orders.productionCompletedAt,
        fulfillmentStatus: orders.fulfillmentStatus,
        updatedAt: orders.updatedAt,
        createdAt: orders.createdAt,
        dueDate: orders.dueDate,
          deadlineJson: orders.deadlineJson,
        shipToCity: orders.shipToCity,
        shipToState: orders.shipToState,
        customerName: customers.companyName,
      })
      .from(orders)
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .where(and(...baseOrderConditions));

    const orderIds = orderRows.map((o) => o.id);
    const pickupRetentionDays = await this.getPickupRetentionDays(orgId);

    const eligibilityRows = orderIds.length > 0 ? await this.listLineEligibility(orgId, { orderIds }) : [];
    const eligibilityByOrder = new Map<string, FulfillmentLineQuantityProjection[]>();
    for (const line of eligibilityRows) {
      const rows = eligibilityByOrder.get(line.orderId) ?? [];
      rows.push(line.projection);
      eligibilityByOrder.set(line.orderId, rows);
    }
    const quantitySummaryByOrder = new Map(orderIds.map((orderId) => [
      orderId,
      summarizeFulfillmentOrderQuantities(eligibilityByOrder.get(orderId) ?? []),
    ]));

    const shippedAgg = orderIds.length > 0
      ? await this.dbInstance
        .select({
          orderId: shipmentItems.orderId,
          shippedQty: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int`,
          shippedAt: sql<string | null>`MAX(${shipments.shippedAt})`,
        })
        .from(shipmentItems)
        .innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
        .where(and(
          eq(shipments.organizationId, orgId),
          eq(shipments.status, 'SHIPPED'),
          inArray(shipmentItems.orderId, orderIds),
        ))
        .groupBy(shipmentItems.orderId)
      : [];

    const shipmentRows = orderIds.length > 0
      ? await this.dbInstance
        .select({
          id: shipments.id,
          orderId: shipmentOrders.orderId,
          status: shipments.status,
          repackSourceId: sql<string | null>`case when ${shipments.status} = 'DRAFT' then ${repackSourceSql} end`,
          shippedAt: shipments.shippedAt,
          updatedAt: shipments.updatedAt,
        })
        .from(shipmentOrders)
        .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
        .where(and(
          eq(shipmentOrders.organizationId, orgId),
          eq(shipments.organizationId, orgId),
          inArray(shipmentOrders.orderId, orderIds),
        ))
        .orderBy(desc(shipments.updatedAt), desc(shipments.createdAt))
      : [];

    const ticketRows = orderIds.length > 0
      ? await this.dbInstance
        .select({
          id: pickupTickets.id,
          orderId: pickupTickets.orderId,
          status: pickupTickets.status,
          readyAt: pickupTickets.readyAt,
          pickedUpAt: pickupTickets.pickedUpAt,
        })
        .from(pickupTickets)
        .where(and(
          eq(pickupTickets.organizationId, orgId),
          inArray(pickupTickets.orderId, orderIds),
        ))
      : [];

    const productionJobRows = orderIds.length > 0
      ? await this.dbInstance
        .select({
          id: productionJobs.id,
          orderId: productionJobs.orderId,
          lineItemId: productionJobs.lineItemId,
          quantity: orderLineItems.quantity,
        })
        .from(productionJobs)
        .leftJoin(orderLineItems, eq(orderLineItems.id, productionJobs.lineItemId))
        .where(and(
          eq(productionJobs.organizationId, orgId),
          inArray(productionJobs.orderId, orderIds),
          notInArray(productionJobs.status, [...TERMINAL_PRODUCTION_STATUSES]),
        ))
        .orderBy(desc(productionJobs.updatedAt))
      : [];

    // Printer filtering needs only assignment metadata. Defer line-item JSON
    // and display context until the final page is known.
    const printerFilterRows = orderIds.length > 0 && filters.printer && filters.printer !== 'all'
      ? await this.dbInstance
        .select({
          orderId: productionJobs.orderId,
          stationKey: productionJobs.stationKey,
          assignedPrinterName: productionJobs.assignedPrinterName,
          assignedPrinterAt: productionJobs.assignedPrinterAt,
          completedAt: productionJobs.completedAt,
          updatedAt: productionJobs.updatedAt,
        })
        .from(productionJobs)
        .where(and(
          eq(productionJobs.organizationId, orgId),
          inArray(productionJobs.orderId, orderIds),
          ne(productionJobs.status, 'cancelled' as any),
        ))
        .orderBy(desc(productionJobs.updatedAt))
      : [];

    const shippedAtMap = new Map(shippedAgg.map((row) => [row.orderId, row.shippedAt]));
    const ticketMap = new Map(ticketRows.map((row) => [row.orderId, row]));
    const shipmentMap = new Map<string, (typeof shipmentRows)[number]>();
    const repackDraftByOrder = new Map<string, string>();
    for (const shipment of shipmentRows) {
      if (!shipmentMap.has(shipment.orderId)) shipmentMap.set(shipment.orderId, shipment);
      if (shipment.repackSourceId && !repackDraftByOrder.has(shipment.orderId)) repackDraftByOrder.set(shipment.orderId, shipment.id);
    }
    const productionJobsByOrder = new Map<string, QueueRowDto['productionJobs']>();
    for (const job of productionJobRows) {
      const list = productionJobsByOrder.get(job.orderId) ?? [];
      list.push({
        id: job.id,
        lineItemId: job.lineItemId,
        quantity: job.quantity == null ? null : Number(job.quantity),
      });
      productionJobsByOrder.set(job.orderId, list);
    }

    const printerRowsByOrder = new Map<string, typeof printerFilterRows>();
    for (const row of printerFilterRows) {
      const list = printerRowsByOrder.get(row.orderId) ?? [];
      list.push(row);
      printerRowsByOrder.set(row.orderId, list);
    }
    const printerSummaryByOrder = new Map<string, { primaryPrinterName: string | null; printerNames: string[] }>();
    for (const [orderId, contextRows] of Array.from(printerRowsByOrder.entries())) {
      const printRows = contextRows.filter((row) => {
        const station = cleanText(row.stationKey).toLowerCase();
        return !PRINT_CONTEXT_EXCLUDED_STATIONS.has(station);
      });
      const sourceRows = printRows.length > 0 ? printRows : contextRows;
      const printerRows = sourceRows
        .filter((row) => cleanText(row.assignedPrinterName))
        .sort((a, b) => {
          const left = new Date((a.assignedPrinterAt ?? a.completedAt ?? a.updatedAt) as any).getTime();
          const right = new Date((b.assignedPrinterAt ?? b.completedAt ?? b.updatedAt) as any).getTime();
          return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
        });
      printerSummaryByOrder.set(orderId, {
        primaryPrinterName: cleanText(printerRows[0]?.assignedPrinterName) || null,
        printerNames: uniqueNonEmpty(sourceRows.map((row) => row.assignedPrinterName)),
      });
    }

    const delivery = await readFulfillmentDelivery(orgId, orderRows.filter(order => order.shippingMethod !== 'pickup'
      && (quantitySummaryByOrder.get(order.id)?.shippedQuantity ?? 0) > 0).map(order => order.id), this.dbInstance);
    const nowMs = Date.now();
    const rows: QueueRowDto[] = [];

    for (const order of orderRows) {
      const quantitySummary = quantitySummaryByOrder.get(order.id) ?? summarizeFulfillmentOrderQuantities([]);
      const awaitingDelivery = order.fulfillmentStatus !== 'delivered' && delivery.some(item => item.orderId === order.id && item.pendingDeliveryQuantity > 0);
      const repackDraftId = repackDraftByOrder.get(order.id);
      const visibility = repackDraftId && quantitySummary.remainingQuantity > 0 ? 'active'
        : fulfillmentQueueVisibility(order, quantitySummary, filters.showArchived, awaitingDelivery);
      if (!visibility) continue;
      const isHistorical = visibility === 'historical';
      const isLegacyCompletion = isHistorical && quantitySummary.administrativelyReconciledQuantity === 0 && quantitySummary.remainingQuantity > 0;
      if (isHistorical && filters.overdueOnly) continue;
      const remaining = quantitySummary.remainingQuantity;

      const isPickup = effectiveOrderFulfillmentMethod(order.shippingMethod) === 'pickup';
      if (filters.type === 'ship' && isPickup) continue;
      if (filters.type === 'pickup' && !isPickup) continue;
      if (filters.printer && filters.printer !== 'all') {
        const summary = printerSummaryByOrder.get(order.id);
        const names = summary?.printerNames ?? [];
        if (filters.printer === 'unassigned' ? Boolean(summary?.primaryPrinterName) : !names.includes(filters.printer)) continue;
      }

      if (isPickup) {
        const ticket = ticketMap.get(order.id);
        // The ticket is a notification envelope, not the physical readiness
        // authority. Its READY_FOR_PICKUP state can exist after a partial
        // adjustment, so derive the operator-facing status from quantities.
        const status = isLegacyCompletion ? "LEGACY_COMPLETION" : isHistorical && quantitySummary.administrativelyReconciledQuantity > 0
          ? 'ADMINISTRATIVELY_RESOLVED'
          : quantitySummary.remainingQuantity === 0
          ? 'PICKED_UP'
          : quantitySummary.pickedUpQuantity > 0
            ? 'PARTIALLY_PICKED_UP'
            : quantitySummary.status;
        const isArchivedPickup = ticket ? this.isPickedUpTicketArchived(ticket, pickupRetentionDays, nowMs) : false;
        if (!filters.showArchived && isArchivedPickup) continue;
        const readySince = (ticket?.readyAt as Date | null)?.toISOString?.() || null;
        const row: QueueRowDto = {
          orderId: order.id,
          orderNumber: order.orderNumber,
          dueDate: order.dueDate,
          deadlineJson: order.deadlineJson,
          customerName: order.customerName || 'Unknown Customer',
          fulfillmentType: 'PICKUP',
          ...quantitySummary,
          status,
          itemsRemaining: `${remaining} item(s)`,
          readySince,
          shipTo: 'In-Store',
          overdue: false,
          pickupTicketId: ticket?.id ?? null,
          shipmentId: null,
          isArchived: isArchivedPickup,
          isHistorical,
          archivedReason: isArchivedPickup ? `Picked up more than ${pickupRetentionDays} day(s) ago` : null,
          productionJobs: productionJobsByOrder.get(order.id) ?? [],
        };

        if (filters.status !== 'all' && filters.status.toLowerCase() !== status.toLowerCase()) continue;
        rows.push(row);
        continue;
      }

      const shipStatus = isLegacyCompletion ? "LEGACY_COMPLETION" : isHistorical && quantitySummary.administrativelyReconciledQuantity > 0
        ? 'ADMINISTRATIVELY_RESOLVED'
        : isHistorical && quantitySummary.shippedQuantity > 0 && order.fulfillmentStatus === 'delivered'
          ? 'DELIVERED'
          : quantitySummary.status;
      const shippedAtMs = Date.parse(String(shippedAtMap.get(order.id) || ''));
      const isArchivedShip = shipStatus === 'SHIPPED' &&
        Number.isFinite(shippedAtMs) &&
        nowMs - shippedAtMs >= pickupRetentionDays * 24 * 60 * 60 * 1000;
      if (!filters.showArchived && isArchivedShip && !awaitingDelivery) continue;
      const readySinceIso = order.productionCompletedAt
        ? new Date(order.productionCompletedAt).toISOString()
        : new Date(order.updatedAt).toISOString();

      const readySinceMs = Date.parse(readySinceIso);
      const overdue = !isHistorical && Number.isFinite(readySinceMs)
        ? (nowMs - readySinceMs) > (SHIP_READY_OVERDUE_HOURS * 60 * 60 * 1000)
        : false;

      const shipStatusForFilter = shipStatus.toLowerCase();

      if (filters.status !== 'all' && filters.status.toLowerCase() !== shipStatusForFilter) continue;
      if (filters.overdueOnly && !overdue) continue;

      rows.push({
        orderId: order.id,
        orderNumber: order.orderNumber,
          dueDate: order.dueDate,
          deadlineJson: order.deadlineJson,
        customerName: order.customerName || 'Unknown Customer',
        fulfillmentType: 'SHIP',
        ...quantitySummary,
        status: shipStatus,
        itemsRemaining: `${remaining} item(s)`,
        readySince: readySinceIso,
        shipTo: [order.shipToCity, order.shipToState].filter(Boolean).join(', ') || 'Unknown',
        overdue,
        pickupTicketId: null,
        shipmentId: repackDraftId ?? shipmentMap.get(order.id)?.id ?? null,
        deliveredQuantity: delivery.filter(item => item.orderId === order.id).reduce((sum, item) => sum + item.deliveredQuantity, 0),
        pendingDeliveryQuantity: delivery.filter(item => item.orderId === order.id).reduce((sum, item) => sum + item.pendingDeliveryQuantity, 0),
        isArchived: isArchivedShip && !awaitingDelivery,
        isHistorical,
        archivedReason: isArchivedShip && !awaitingDelivery ? `Shipped more than ${pickupRetentionDays} day(s) ago` : null,
        productionJobs: productionJobsByOrder.get(order.id) ?? [],
      });
    }

    const compareText = (left: unknown, right: unknown) => String(left ?? '').localeCompare(String(right ?? ''), undefined, { numeric: true, sensitivity: 'base' });
    const statusRank = (status: string) => ({ WAITING_ON_PRODUCTION: 0, PARTIALLY_READY: 1, READY: 2, PARTIALLY_SHIPPED: 3, READY_FOR_PICKUP: 3, PARTIALLY_PICKED_UP: 4, SHIPPED: 5, PICKED_UP: 5 }[status] ?? 99);
    rows.sort((left, right) => {
      let result = 0;
      switch (filters.sortBy) {
        case 'orderNumber': result = compareText(left.orderNumber, right.orderNumber); break;
        case 'customer': result = compareText(left.customerName, right.customerName); break;
        case 'fulfillmentType': result = compareText(left.fulfillmentType, right.fulfillmentType); break;
        case 'status': result = statusRank(left.status) - statusRank(right.status); break;
        case 'readyQuantity': result = left.eligibleQuantity - right.eligibleQuantity; break;
        case 'destination': result = compareText(left.shipTo, right.shipTo); break;
        case 'dueDate': result = compareText((orderRows.find((order) => order.id === left.orderId)?.dueDate) || '', (orderRows.find((order) => order.id === right.orderId)?.dueDate) || ''); break;
        case 'createdAt': result = compareText((orderRows.find((order) => order.id === left.orderId)?.createdAt) || '', (orderRows.find((order) => order.id === right.orderId)?.createdAt) || ''); break;
      }
      if (result === 0) result = compareText(left.orderId, right.orderId);
      return filters.sortDirection === 'desc' ? -result : result;
    });
    const total = rows.length;
    const start = (filters.page - 1) * filters.pageSize;
    const paged = rows.slice(start, start + filters.pageSize);

    if (paged.length) {
      const pageOrderIds = paged.map((row) => row.orderId);
      const contextRows = await this.dbInstance.select({
        orderId: productionJobs.orderId,
        stationKey: productionJobs.stationKey,
        assignedPrinterName: productionJobs.assignedPrinterName,
        assignedPrinterAt: productionJobs.assignedPrinterAt,
        completedAt: productionJobs.completedAt,
        updatedAt: productionJobs.updatedAt,
        description: orderLineItems.description,
        productionNotes: orderLineItems.productionNotes,
        optionSelectionsJson: orderLineItems.optionSelectionsJson,
        pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
        specsJson: orderLineItems.specsJson,
        selectedOptions: orderLineItems.selectedOptions,
      }).from(productionJobs)
        .leftJoin(orderLineItems, eq(orderLineItems.id, productionJobs.lineItemId))
        .where(and(eq(productionJobs.organizationId, orgId),
          inArray(productionJobs.orderId, pageOrderIds), ne(productionJobs.status, 'cancelled' as any)))
        .orderBy(desc(productionJobs.updatedAt));
      const contextsByOrder = new Map<string, typeof contextRows>();
      for (const row of contextRows) {
        const bucket = contextsByOrder.get(row.orderId) ?? [];
        bucket.push(row);
        contextsByOrder.set(row.orderId, bucket);
      }
      for (const row of paged) {
        const all = contextsByOrder.get(row.orderId);
        if (!all?.length) continue;
        const printRows = all.filter((job) => !PRINT_CONTEXT_EXCLUDED_STATIONS.has(cleanText(job.stationKey).toLowerCase()));
        const sourceRows = printRows.length ? printRows : all;
        const assigned = sourceRows.filter((job) => cleanText(job.assignedPrinterName)).sort((a, b) => {
          const left = new Date((a.assignedPrinterAt ?? a.completedAt ?? a.updatedAt) as any).getTime();
          const right = new Date((b.assignedPrinterAt ?? b.completedAt ?? b.updatedAt) as any).getTime();
          return (Number.isFinite(right) ? right : 0) - (Number.isFinite(left) ? left : 0);
        });
        const lineContexts = sourceRows.map((job) => buildLineItemProductionContext(job));
        row.productionContext = {
          primaryPrinterName: cleanText(assigned[0]?.assignedPrinterName) || null,
          printerNames: uniqueNonEmpty(sourceRows.map((job) => job.assignedPrinterName)),
          finishingRequirements: uniqueNonEmpty(lineContexts.flatMap((ctx) => ctx.finishingRequirements)),
          lamination: uniqueNonEmpty(lineContexts.map((ctx) => ctx.lamination))[0] ?? null,
          registrationMarks: uniqueNonEmpty(lineContexts.flatMap((ctx) => ctx.registrationMarks)),
          productionNotes: uniqueNonEmpty(lineContexts.flatMap((ctx) => ctx.productionNotes)),
          completedAt: latestIso(sourceRows.map((job) => job.completedAt)),
        };
      }
    }

    return { rows: paged, total };
  }

  async countFulfillmentQueue(orgId: string, filters?: Partial<{
    type: 'all' | 'ship' | 'pickup';
    status: string;
    showArchived: boolean;
    overdueOnly: boolean;
  }>) {
    const type = filters?.type ?? 'all';
    const statusFilter = (filters?.status ?? 'all').toLowerCase();
    const showArchived = filters?.showArchived ?? false;
    const overdueOnly = filters?.overdueOnly ?? false;
    const orderRows = await this.dbInstance.select({
      id: orders.id,
      shippingMethod: orders.shippingMethod,
      state: orders.state,
      status: orders.status,
      canceledAt: orders.canceledAt,
      fulfillmentStatus: orders.fulfillmentStatus,
      productionCompletedAt: orders.productionCompletedAt,
      updatedAt: orders.updatedAt,
    }).from(orders).where(and(
      eq(orders.organizationId, orgId),
      isNull(orders.canceledAt),
      sql`lower(coalesce(${orders.status}, '')) not in ('canceled', 'cancelled')`,
    ));
    const orderIds = orderRows.map((order) => order.id);
    if (!orderIds.length) return 0;

    // Use the same canonical quantity projection and visibility predicate as
    // the queue. A count does not need printer context, full records or JSON.
    const eligibilityRows = await this.listLineEligibility(orgId, { orderIds });
    const byOrder = new Map<string, FulfillmentLineQuantityProjection[]>();
    for (const line of eligibilityRows) {
      const lines = byOrder.get(line.orderId) ?? [];
      lines.push(line.projection);
      byOrder.set(line.orderId, lines);
    }
    const quantityByOrder = new Map(orderIds.map((orderId) => [
      orderId,
      summarizeFulfillmentOrderQuantities(byOrder.get(orderId) ?? []),
    ]));
    const retentionDays = await this.getPickupRetentionDays(orgId);
    const [shippedRows, draftRows, ticketRows] = await Promise.all([
      this.dbInstance.select({
        orderId: shipmentItems.orderId,
        shippedAt: sql<string | null>`MAX(${shipments.shippedAt})`,
      }).from(shipmentItems).innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
        .where(and(eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'), inArray(shipmentItems.orderId, orderIds)))
        .groupBy(shipmentItems.orderId),
      this.dbInstance.select({
        orderId: shipmentOrders.orderId,
        repackSourceId: sql<string | null>`case when ${shipments.status} = 'DRAFT' then ${repackSourceSql} end`,
      }).from(shipmentOrders).innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
        .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipments.organizationId, orgId), inArray(shipmentOrders.orderId, orderIds)))
        .orderBy(desc(shipments.updatedAt), desc(shipments.createdAt)),
      this.dbInstance.select({
        id: pickupTickets.id,
        orderId: pickupTickets.orderId,
        status: pickupTickets.status,
        pickedUpAt: pickupTickets.pickedUpAt,
      }).from(pickupTickets).where(and(eq(pickupTickets.organizationId, orgId), inArray(pickupTickets.orderId, orderIds))),
    ]);
    const shippedAtByOrder = new Map(shippedRows.map((row) => [row.orderId, row.shippedAt]));
    const repackDrafts = new Set(draftRows.filter((row) => row.repackSourceId).map((row) => row.orderId));
    const ticketByOrder = new Map(ticketRows.map((row) => [row.orderId, row]));
    const delivery = await readFulfillmentDelivery(orgId, orderRows.filter((order) =>
      order.shippingMethod !== 'pickup' && (quantityByOrder.get(order.id)?.shippedQuantity ?? 0) > 0,
    ).map((order) => order.id), this.dbInstance);
    const pendingDeliveryOrders = new Set(delivery.filter((item) => item.pendingDeliveryQuantity > 0).map((item) => item.orderId));
    const nowMs = Date.now();
    let total = 0;
    for (const order of orderRows) {
      const quantities = quantityByOrder.get(order.id)!;
      const awaitingDelivery = order.fulfillmentStatus !== 'delivered' && pendingDeliveryOrders.has(order.id);
      const visibility = repackDrafts.has(order.id) && quantities.remainingQuantity > 0
        ? 'active' : fulfillmentQueueVisibility(order, quantities, showArchived, awaitingDelivery);
      if (!visibility) continue;
      const historical = visibility === 'historical';
      const legacy = historical && quantities.administrativelyReconciledQuantity === 0 && quantities.remainingQuantity > 0;
      if (historical && overdueOnly) continue;
      const pickup = effectiveOrderFulfillmentMethod(order.shippingMethod) === 'pickup';
      if (type === 'ship' && pickup || type === 'pickup' && !pickup) continue;
      if (pickup) {
        const state = legacy ? 'LEGACY_COMPLETION' : historical && quantities.administrativelyReconciledQuantity > 0
          ? 'ADMINISTRATIVELY_RESOLVED' : quantities.remainingQuantity === 0
            ? 'PICKED_UP' : quantities.pickedUpQuantity > 0 ? 'PARTIALLY_PICKED_UP' : quantities.status;
        const ticket = ticketByOrder.get(order.id);
        if (!showArchived && ticket && this.isPickedUpTicketArchived(ticket, retentionDays, nowMs)) continue;
        if (statusFilter === 'all' || statusFilter === state.toLowerCase()) total++;
        continue;
      }
      const state = legacy ? 'LEGACY_COMPLETION' : historical && quantities.administrativelyReconciledQuantity > 0
        ? 'ADMINISTRATIVELY_RESOLVED' : historical && quantities.shippedQuantity > 0 && order.fulfillmentStatus === 'delivered'
          ? 'DELIVERED' : quantities.status;
      const shippedAtMs = Date.parse(String(shippedAtByOrder.get(order.id) || ''));
      const archived = state === 'SHIPPED' && Number.isFinite(shippedAtMs)
        && nowMs - shippedAtMs >= retentionDays * 24 * 60 * 60 * 1000;
      if (!showArchived && archived && !awaitingDelivery) continue;
      const readySinceMs = new Date((order.productionCompletedAt ?? order.updatedAt) as any).getTime();
      const overdue = !historical && Number.isFinite(readySinceMs)
        && nowMs - readySinceMs > SHIP_READY_OVERDUE_HOURS * 60 * 60 * 1000;
      if (overdueOnly && !overdue) continue;
      if (statusFilter === 'all' || statusFilter === state.toLowerCase()) total++;
    }
    return total;
  }

  /** Distinct Orders with physical work confirmed ready and still remaining.
   * The general queue also retains shipped history, which is not ready work. */
  async countReadyForFulfillment(orgId: string) {
    const result = await this.listFulfillmentQueue(orgId, {
      type: 'all', status: 'all', showArchived: false, overdueOnly: false,
      page: 1, pageSize: 10_000, sortBy: 'createdAt', sortDirection: 'asc',
    });
    return result.rows.filter((row) => row.remainingQuantity > 0 && row.readyWaitingQuantity > 0).length;
  }

  /** Read-only integrity audit. It intentionally shares the quantity
   * projection used by the active queue so it can detect legacy parent/child
   * contradictions without changing historical data. */
  async auditFulfillmentLifecycleIntegrity(orgId: string) {
    const orderRows = await this.dbInstance.select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      state: orders.state,
      status: orders.status,
      canceledAt: orders.canceledAt,
      fulfillmentStatus: orders.fulfillmentStatus,
    }).from(orders).where(eq(orders.organizationId, orgId));
    const orderIds = orderRows.map((order) => order.id);
    const eligibilityRows = orderIds.length > 0 ? await this.listLineEligibility(orgId, { orderIds }) : [];
    const projectionsByOrder = new Map<string, FulfillmentLineQuantityProjection[]>();
    for (const line of eligibilityRows) {
      const lines = projectionsByOrder.get(line.orderId) ?? [];
      lines.push(line.projection);
      projectionsByOrder.set(line.orderId, lines);
    }
    const orderIdsWithLines = orderRows.map((order) => order.id);
    const [historicalEvents, historicalAudits] = orderIdsWithLines.length > 0 ? await Promise.all([
      this.dbInstance.select({
        id: fulfillmentEvents.id,
        orderId: fulfillmentEvents.entityId,
        actorUserId: fulfillmentEvents.actorUserId,
        eventType: fulfillmentEvents.eventType,
        payloadJson: fulfillmentEvents.payloadJson,
        createdAt: fulfillmentEvents.createdAt,
      }).from(fulfillmentEvents).where(and(
        eq(fulfillmentEvents.organizationId, orgId),
        eq(fulfillmentEvents.entityType, 'ORDER'),
        eq(fulfillmentEvents.eventType, 'FULFILLMENT_HISTORICAL_RECONCILED' as any),
        inArray(fulfillmentEvents.entityId, orderIdsWithLines),
      )),
      this.dbInstance.select({
        id: auditLogs.id,
        orderId: auditLogs.entityId,
        userId: auditLogs.userId,
        actionType: auditLogs.actionType,
        entityType: auditLogs.entityType,
        createdAt: auditLogs.createdAt,
      }).from(auditLogs).where(and(
        eq(auditLogs.organizationId, orgId),
        eq(auditLogs.actionType, 'ORDER_HISTORICAL_FULFILLMENT_RECONCILED'),
        eq(auditLogs.entityType, 'order'),
        inArray(auditLogs.entityId, orderIdsWithLines),
      )),
    ]) : [[], []] as const;
    const auditByOrder = new Map(historicalAudits.map((audit) => [audit.orderId, audit]));
    const provenLegacyEvidenceByOrder = new Map(
      historicalEvents
        .map((event) => ({ event, audit: auditByOrder.get(event.orderId) ?? null }))
        .filter(({ event, audit }) => isProvenLegacyCloseJobOverrideEvidence({ event, audit }))
        .map(({ event, audit }) => [event.orderId, { event, audit: audit! }]),
    );
    const summaries = orderRows.map((order) => ({
      order,
      quantities: summarizeFulfillmentOrderQuantities(projectionsByOrder.get(order.id) ?? []),
    }));
    const activeOrders = summaries.filter(({ order, quantities }) =>
      isFulfillmentQueueEligibleOrder(order) && quantities.physicalLineCount > 0 && quantities.remainingQuantity > 0,
    );
    const terminalWithRemaining = summaries.filter(({ order, quantities }) => {
      const terminalParent = ['closed', 'canceled', 'cancelled'].includes(cleanText(order.state).toLowerCase())
        || ['shipped', 'delivered'].includes(cleanText(order.fulfillmentStatus).toLowerCase());
      return terminalParent && quantities.remainingQuantity > 0;
    });
    const administrativeButOpen = summaries.filter(({ quantities }) =>
      quantities.administrativelyReconciledQuantity > 0 && quantities.remainingQuantity > 0,
    );
    const legacyCloseJobOverrideCandidates = summaries
      .filter(({ order, quantities }) => {
        const evidence = provenLegacyEvidenceByOrder.get(order.id);
        return !!evidence
          && ['shipped', 'delivered'].includes(cleanText(order.fulfillmentStatus).toLowerCase())
          && quantities.remainingQuantity > 0
          && quantities.administrativelyReconciledQuantity === 0;
      })
      .map(({ order, quantities }) => ({
        order,
        quantities,
        evidence: provenLegacyEvidenceByOrder.get(order.id),
      }));
    const legacyCandidateIds = new Set(legacyCloseJobOverrideCandidates.map((candidate) => candidate.order.id));
    const manualReviewCandidates = terminalWithRemaining
      .filter(({ order }) => !legacyCandidateIds.has(order.id))
      .map(({ order, quantities }) => ({
        order,
        quantities,
        reason: 'Terminal order has positive canonical remaining fulfillment without proven paired legacy Close Job Override evidence.',
      }));
    const activeOrderIds = new Set(activeOrders.map(({ order }) => order.id));
    const activeProjectionRows = eligibilityRows.filter((line) =>
      activeOrderIds.has(line.orderId)
      && line.projection.requiresFulfillment
      && line.projection.remainingQuantity > 0,
    );
    const duplicateActiveOrderIds = activeOrders
      .map(({ order }) => order.id)
      .filter((orderId, index, ids) => ids.indexOf(orderId) !== index);
    return {
      baseOrderCount: orderRows.length,
      distinctActiveFulfillmentOrders: activeOrders.length,
      underlyingActiveRows: activeProjectionRows.length,
      terminalWithRemaining,
      terminalReturnedByActiveFulfillment: activeOrders.filter(({ order }) =>
        ['closed', 'canceled', 'cancelled'].includes(cleanText(order.state).toLowerCase())
        || ['shipped', 'delivered'].includes(cleanText(order.fulfillmentStatus).toLowerCase()),
      ),
      administrativeClosureWithRemaining: administrativeButOpen,
      legacyCloseJobOverrideCandidates,
      manualReviewCandidates,
      duplicateActiveOrderIds,
      activeOrders,
    };
  }

  async ensureChecklistItemsForOrder(orgId: string, orderId: string) {
    const lineRows = await this.dbInstance
      .select({
        id: orderLineItems.id,
      })
      .from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .where(and(eq(orders.organizationId, orgId), eq(orderLineItems.orderId, orderId)));

    if (lineRows.length === 0) {
      return [];
    }

    const existingRows = await this.dbInstance
      .select({
        lineItemId: fulfillmentChecklistItems.lineItemId,
      })
      .from(fulfillmentChecklistItems)
      .where(and(eq(fulfillmentChecklistItems.organizationId, orgId), eq(fulfillmentChecklistItems.orderId, orderId)));

    const existingLineItemIds = new Set(existingRows.map((row) => row.lineItemId));
    const missingRows = lineRows
      .filter((line) => !existingLineItemIds.has(line.id))
      .map((line) => ({
        organizationId: orgId,
        orderId,
        lineItemId: line.id,
        checked: false,
      }));

    if (missingRows.length > 0) {
      await this.dbInstance
        .insert(fulfillmentChecklistItems)
        .values(missingRows)
        .onConflictDoNothing();
    }

    return this.dbInstance
      .select()
      .from(fulfillmentChecklistItems)
      .where(and(eq(fulfillmentChecklistItems.organizationId, orgId), eq(fulfillmentChecklistItems.orderId, orderId)));
  }

  /** Read-only checklist lookup for workspace loading. Missing rows remain
   * unverified in the response and are materialized only by a workflow write. */
  async getChecklistItemsForOrder(orgId: string, orderId: string) {
    return this.dbInstance
      .select()
      .from(fulfillmentChecklistItems)
      .where(and(eq(fulfillmentChecklistItems.organizationId, orgId), eq(fulfillmentChecklistItems.orderId, orderId)));
  }

  async getChecklistCompletion(orgId: string, orderId: string) {
    const rows = await this.ensureChecklistItemsForOrder(orgId, orderId);
    return summarizeFulfillmentChecklist(rows);
  }

  async assertOrderChecklistComplete(orgId: string, orderId: string) {
    const checklistRows = await this.ensureChecklistItemsForOrder(orgId, orderId);
    const lines = (await this.listLineEligibility(orgId, { orderIds: [orderId] }))
      .filter((line) => line.projection.requiresFulfillment);
    const physicalLineIds = new Set(lines.map((line) => line.id));
    const summary = summarizeFulfillmentChecklist(checklistRows.filter((row) => physicalLineIds.has(row.lineItemId)));
    if (lines.length === 0 || lines.some((line) => line.projection.productionCompleteQuantity < line.projection.orderedQuantity)) {
      return {
        ok: false as const,
        code: 'PRODUCTION_NOT_COMPLETE',
        message: 'Every line item must be production-complete before terminal fulfillment.',
        summary,
      };
    }
    if (!summary.complete) {
      return {
        ok: false as const,
        code: 'FULFILLMENT_CHECKLIST_INCOMPLETE',
        message: 'Verify all fulfillment checklist items before marking ready.',
        summary,
      };
    }
    return { ok: true as const, summary };
  }

  async logChecklistVerified(orgId: string, orderId: string, actorUserId?: string | null, payload?: Record<string, any>) {
    const summary = await this.getChecklistCompletion(orgId, orderId);
    const safeActorUserId = await resolveExistingActorUserId(this.dbInstance, actorUserId);
    await this.dbInstance.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId: safeActorUserId,
      entityType: 'ORDER',
      entityId: orderId,
      eventType: 'FULFILLMENT_CHECKLIST_VERIFIED',
      payloadJson: {
        total: summary.total,
        checked: summary.checked,
        ...(payload ?? {}),
      },
    });
  }

  async planChecklistItem(orgId: string, orderId: string, lineItemId: string, input: {
    checked: boolean;
    fulfilledQuantity?: number;
    notes?: string | null;
    /**
     * Administrative historical reconciliation may verify a line which has
     * completed Production but predates the Fulfillment ready-pool record.
     * It remains bounded by the canonical production-complete quantity and is
     * used only after service-level physical-line preflight.
     */
    administrativeReconciliation?: boolean;
  }) {
    const [lineItem] = await this.dbInstance
      .select({ id: orderLineItems.id, quantity: orderLineItems.quantity, workflowState: orderLineItems.workflowState, lifecycleStatus: orderLineItems.status })
      .from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .where(and(
        eq(orders.organizationId, orgId),
        eq(orderLineItems.orderId, orderId),
        eq(orderLineItems.id, lineItemId),
      ))
      .limit(1);

    if (!lineItem) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Fulfillment checklist item not found' };
    }

    const [eligibility] = await this.listLineEligibility(orgId, { lineItemIds: [lineItemId] });
    if (!eligibility?.projection.requiresFulfillment) {
      return { ok: false as const, code: 'LINE_NOT_FULFILLABLE', message: 'This line item has no physical fulfillment responsibility.' };
    }
    const maxVerifiable = eligibility.projection.productionCompleteQuantity;
    const minimumVerified = eligibility.projection.fulfilledQuantity;
    const fulfilledQuantity = input.fulfilledQuantity ?? (input.checked ? maxVerifiable : minimumVerified);
    if (fulfilledQuantity > maxVerifiable) {
      return { ok: false as const, code: 'QTY_EXCEEDS_READY', message: 'Verified quantity exceeds the production-ready quantity for this line item.' };
    }
    if (fulfilledQuantity < minimumVerified) {
      return { ok: false as const, code: 'QTY_BELOW_SHIPPED', message: 'Verified quantity cannot be lower than the quantity already shipped.' };
    }
    if ((input.checked || fulfilledQuantity > minimumVerified)
      && eligibility.projection.eligibleQuantity <= 0
      && input.administrativeReconciliation !== true) {
      return { ok: false as const, code: 'PRODUCTION_NOT_COMPLETE', message: 'This line item has no production-ready quantity available for verification.' };
    }

    return { ok: true as const, lineItem, fulfilledQuantity, maxVerifiable, minimumVerified };
  }

  async updateChecklistItem(orgId: string, orderId: string, lineItemId: string, input: Parameters<FulfillmentDashboardRepo['planChecklistItem']>[3], actorUserId?: string | null) {
    const plan = await this.planChecklistItem(orgId, orderId, lineItemId, input);
    if (!plan.ok) return plan;
    const { lineItem, fulfilledQuantity } = plan;
    await this.ensureChecklistItemsForOrder(orgId, orderId);
    const now = new Date();
    const safeActorUserId = await resolveExistingActorUserId(this.dbInstance, actorUserId);
    const [updated] = await this.dbInstance
      .update(fulfillmentChecklistItems)
      .set({
        checked: fulfilledQuantity >= Number(lineItem.quantity || 0) && fulfilledQuantity > 0,
        fulfilledQuantity,
        checkedByUserId: fulfilledQuantity > 0 ? safeActorUserId : null,
        checkedAt: fulfilledQuantity > 0 ? now : null,
        notes: input.notes ?? null,
        updatedAt: now,
      })
      .where(and(
        eq(fulfillmentChecklistItems.organizationId, orgId),
        eq(fulfillmentChecklistItems.orderId, orderId),
        eq(fulfillmentChecklistItems.lineItemId, lineItemId),
      ))
      .returning();

    if (!updated) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Fulfillment checklist item not found' };
    }

    await this.dbInstance.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId: safeActorUserId,
      entityType: 'ORDER',
      entityId: orderId,
      eventType: 'FULFILLMENT_CHECKLIST_ITEM_UPDATED',
      payloadJson: {
        lineItemId,
        checklistItemId: updated.id,
        checked: updated.checked,
        hasNotes: !!cleanText(updated.notes),
      },
    });

    return { ok: true as const, item: updated };
  }

  async markOrderReady(orgId: string, orderId: string, actorUserId?: string | null) {
    const [order] = await this.dbInstance
      .select({
        id: orders.id,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        routingTarget: orders.routingTarget,
        shippingMethod: orders.shippingMethod,
        fulfillmentStatus: orders.fulfillmentStatus,
      })
      .from(orders)
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
      .limit(1);

    if (!order) return { ok: false as const, code: 'NOT_FOUND', message: 'Fulfillment row not found' };
    if (!isFulfillmentQueueEligibleOrder(order as any)) {
      return { ok: false as const, code: 'INVALID_STATE', message: 'Order is not ready for fulfillment' };
    }

    await withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx
        .update(orders)
        .set({ fulfillmentStatus: 'packed', updatedAt: new Date().toISOString() })
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));

      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'ORDER',
        entityId: orderId,
        eventType: 'FULFILLMENT_READY',
        payloadJson: { fulfillmentStatus: 'packed' },
      });
    }), { origin: 'staff' });

    return { ok: true as const };
  }

  async unreadyOrder(orgId: string, orderId: string, reason: string, actorUserId?: string | null) {
    const trimmedReason = cleanText(reason);
    if (!trimmedReason) {
      return { ok: false as const, code: 'REASON_REQUIRED', message: 'Reason is required to revert fulfillment status' };
    }

    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const [order] = await tx
        .select({
          id: orders.id,
          shippingMethod: orders.shippingMethod,
          fulfillmentStatus: orders.fulfillmentStatus,
          state: orders.state,
          status: orders.status,
          canceledAt: orders.canceledAt,
        })
        .from(orders)
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
        .limit(1);

      if (!order) return { ok: false as const, code: 'NOT_FOUND', message: 'Fulfillment row not found' };
      if (!isFulfillmentQueueEligibleOrder(order as any)) {
        return { ok: false as const, code: 'INVALID_STATE', message: 'Order is not in active fulfillment' };
      }

      const [ticket] = await tx
        .select()
        .from(pickupTickets)
        .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId)))
        .limit(1);

      const shippedRows = await tx
        .select({ id: shipments.id })
        .from(shipmentOrders)
        .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
        .where(and(
          eq(shipmentOrders.organizationId, orgId),
          eq(shipmentOrders.orderId, orderId),
          eq(shipments.organizationId, orgId),
          eq(shipments.status, 'SHIPPED'),
        ))
        .limit(1);

      if (shippedRows.length > 0) {
        return { ok: false as const, code: 'TERMINAL_STATUS_REVERT_BLOCKED', message: 'Shipped fulfillment cannot be reverted from this action' };
      }
      if (ticket?.status === 'PICKED_UP') {
        return { ok: false as const, code: 'TERMINAL_STATUS_REVERT_BLOCKED', message: 'Picked-up fulfillment cannot be reverted from this action' };
      }

      const previousStatus = effectiveOrderFulfillmentMethod(order.shippingMethod) === 'pickup'
        ? this.derivePickupQueueStatus(order.fulfillmentStatus, ticket)
        : (cleanText(order.fulfillmentStatus).toLowerCase() === 'packed' ? 'READY' : 'DRAFT');

      const transition = resolveFulfillmentUnreadyTransition(previousStatus);
      if (!transition.ok) {
        const message = transition.code === 'TERMINAL_STATUS_REVERT_BLOCKED'
          ? 'Terminal fulfillment cannot be reverted from this action'
          : 'Only ready or ready-for-pickup fulfillment can be reverted';
        return { ok: false as const, code: transition.code, message };
      }

      const now = new Date();

      if (transition.previousStatus === 'READY_FOR_PICKUP') {
        if (ticket?.id) {
          await tx
            .update(pickupTickets)
            .set({
              status: 'DRAFT',
              readyAt: null,
              updatedAt: now,
            })
            .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.id, ticket.id)));
        }
        await tx
          .update(orders)
          .set({ fulfillmentStatus: 'packed', updatedAt: now.toISOString() })
          .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
      } else {
        await tx
          .update(orders)
          .set({ fulfillmentStatus: 'pending', updatedAt: now.toISOString() })
          .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
      }

      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'ORDER',
        entityId: orderId,
        eventType: 'FULFILLMENT_UNREADY',
        payloadJson: {
          previousStatus: transition.previousStatus,
          newStatus: transition.newStatus,
          reason: trimmedReason,
          permission: 'fulfillment.revert_status',
        },
      });

      return { ok: true as const, previousStatus: transition.previousStatus, newStatus: transition.newStatus };
    }), { origin: 'staff' });
  }

  async updatePickupHistoryNote(orgId: string, orderId: string, handoffId: string, note: string, actorUserId?: string | null) {
    const parsed = fulfillmentHistoryNoteSchema.parse({ note });
    const [handoff] = await this.dbInstance
      .select({ id: pickupHandoffs.id, pickupTicketId: pickupHandoffs.pickupTicketId })
      .from(pickupHandoffs)
      .innerJoin(orders, and(eq(orders.id, pickupHandoffs.orderId), eq(orders.organizationId, orgId)))
      .where(and(eq(pickupHandoffs.organizationId, orgId), eq(pickupHandoffs.orderId, orderId), eq(pickupHandoffs.id, handoffId)))
      .limit(1);
    if (!handoff) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup history record not found' };

    const safeActorUserId = await resolveExistingActorUserId(this.dbInstance, actorUserId);
    // Annotation only: preserve immutable pickup/Traveler evidence and every prior note version.
    await this.dbInstance.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId: safeActorUserId,
      entityType: 'PICKUP_TICKET',
      entityId: handoff.pickupTicketId,
      eventType: PICKUP_HISTORY_NOTE_UPDATED,
      payloadJson: { orderId, pickupHandoffId: handoff.id, note: parsed.note },
    });
    return { ok: true as const };
  }

  async updatePickupDetails(orgId: string, orderId: string, handoffId: string, payload: { effectivePickupDate?: string; note?: string }, actorUserId?: string | null, previewOnly = false) {
    return this.dbInstance.transaction(async (tx) => {
      await tx.execute(sql`SELECT ${pickupHandoffs.id} FROM ${pickupHandoffs} WHERE ${pickupHandoffs.id} = ${handoffId} AND ${pickupHandoffs.organizationId} = ${orgId} AND ${pickupHandoffs.orderId} = ${orderId} FOR UPDATE`);
      const [handoff] = await tx.select({
        id: pickupHandoffs.id, pickupTicketId: pickupHandoffs.pickupTicketId,
        notes: pickupHandoffs.notes, effectivePickupDate: pickupHandoffs.effectivePickupDate,
        handedOffAt: pickupHandoffs.handedOffAt,
      }).from(pickupHandoffs).innerJoin(orders, and(eq(orders.id, pickupHandoffs.orderId), eq(orders.organizationId, orgId)))
        .where(and(eq(pickupHandoffs.organizationId, orgId), eq(pickupHandoffs.orderId, orderId), eq(pickupHandoffs.id, handoffId))).limit(1);
      if (!handoff) return { ok: false as const, code: 'NOT_FOUND', message: 'Pickup history record not found' };
      const [orgSettings] = await tx.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
      const settings = orgSettings?.settings as Record<string, any> | null | undefined;
      const timezone = validOrganizationTimezone(settings?.timezone ?? settings?.preferences?.timezone);
      const previousDate = handoff.effectivePickupDate ?? organizationBusinessToday(handoff.handedOffAt, timezone);
      const nextDate = payload.effectivePickupDate === undefined ? previousDate : effectivePickupDateSchema.parse(payload.effectivePickupDate);
      const priorNoteEvents = await tx.select({ payloadJson: fulfillmentEvents.payloadJson }).from(fulfillmentEvents)
        .where(and(eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityType, 'PICKUP_TICKET'),
          eq(fulfillmentEvents.entityId, handoff.pickupTicketId), eq(fulfillmentEvents.eventType, PICKUP_HISTORY_NOTE_UPDATED)))
        .orderBy(desc(fulfillmentEvents.createdAt), desc(fulfillmentEvents.id));
      const priorNoteEvent = priorNoteEvents.find(event => event.payloadJson?.orderId === orderId
        && event.payloadJson?.pickupHandoffId === handoffId && typeof event.payloadJson?.note === 'string');
      const previousNote = priorNoteEvent ? String(priorNoteEvent.payloadJson.note) : handoff.notes ?? '';
      const nextNote = payload.note === undefined ? previousNote : fulfillmentHistoryNoteSchema.parse({ note: payload.note }).note;
      if (previewOnly) return {ok:true as const,details:{orderId,handoffId,previousDate,nextDate,previousNote,nextNote}};
      if (nextDate === previousDate && nextNote === previousNote) return { ok: true as const };
      const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
      await tx.update(pickupHandoffs).set({
        ...(nextDate !== previousDate ? { effectivePickupDate: nextDate } : {}),
        ...(nextNote !== previousNote ? { notes: nextNote || null } : {}),
      }).where(and(eq(pickupHandoffs.organizationId, orgId), eq(pickupHandoffs.orderId, orderId), eq(pickupHandoffs.id, handoffId)));
      if (nextDate !== previousDate) await tx.insert(fulfillmentEvents).values({
        organizationId: orgId, actorUserId: safeActorUserId, entityType: 'PICKUP_TICKET', entityId: handoff.pickupTicketId,
        eventType: 'PICKUP_EFFECTIVE_DATE_UPDATED',
        payloadJson: { orderId, pickupHandoffId: handoffId, previousEffectiveDate: previousDate, newEffectiveDate: nextDate },
      });
      if (nextNote !== previousNote) await tx.insert(fulfillmentEvents).values({
        organizationId: orgId, actorUserId: safeActorUserId, entityType: 'PICKUP_TICKET', entityId: handoff.pickupTicketId,
        eventType: PICKUP_HISTORY_NOTE_UPDATED,
        payloadJson: { orderId, pickupHandoffId: handoffId, previousNote, note: nextNote },
      });
      return { ok: true as const };
    });
  }

  async addOrderNote(orgId: string, orderId: string, note: string, actorUserId?: string | null) {
    const [order] = await this.dbInstance
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
      .limit(1);

    if (!order) return { ok: false as const, code: 'NOT_FOUND', message: 'Fulfillment row not found' };

    const safeActorUserId = await resolveExistingActorUserId(this.dbInstance, actorUserId);
    await this.dbInstance.insert(fulfillmentEvents).values({
      organizationId: orgId,
      actorUserId: safeActorUserId,
      entityType: 'ORDER',
      entityId: orderId,
      eventType: 'FULFILLMENT_NOTE',
      payloadJson: { note },
    });

    return { ok: true as const };
  }

  async getFulfillmentDetail(orgId: string, orderId: string): Promise<FulfillmentDetailDto | null> {
    const [orderRow] = await this.dbInstance
      .select({
        id: orders.id,
        dueDate: orders.dueDate,
        deadlineJson: orders.deadlineJson,
        orderNumber: orders.orderNumber,
        shippingMethod: orders.shippingMethod,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        routingTarget: orders.routingTarget,
        productionCompletedAt: orders.productionCompletedAt,
        fulfillmentStatus: orders.fulfillmentStatus,
        updatedAt: orders.updatedAt,
        shipToCity: orders.shipToCity,
        shipToState: orders.shipToState,
        customerName: customers.companyName,
        customerEmail: customers.email,
        customerPhone: customers.phone,
      })
      .from(orders)
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
      .limit(1);
    if (!orderRow) return null;
    const [orgSettings] = await this.dbInstance.select({ settings: organizations.settings }).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    const settings = orgSettings?.settings as Record<string, any> | null | undefined;
    const timezone = validOrganizationTimezone(settings?.timezone ?? settings?.preferences?.timezone);

    const lineItems = await this.dbInstance
      .select({
        id: orderLineItems.id,
        productName: products.name,
        description: orderLineItems.description,
        productType: orderLineItems.productType,
        quantity: orderLineItems.quantity,
        width: orderLineItems.width,
        height: orderLineItems.height,
        materialName: materials.name,
        productionNotes: orderLineItems.productionNotes,
        optionSelectionsJson: orderLineItems.optionSelectionsJson,
        selectedOptions: orderLineItems.selectedOptions,
        specsJson: orderLineItems.specsJson,
        pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
        workflowState: orderLineItems.workflowState,
        lifecycleStatus: orderLineItems.status,
      })
      .from(orderLineItems)
      .innerJoin(products, eq(products.id, orderLineItems.productId))
      .leftJoin(materials, eq(materials.id, orderLineItems.materialId))
      .where(eq(orderLineItems.orderId, orderId));

    const lineItemIds = lineItems.map((item) => item.id);
    const lineEligibilityRows = await this.listLineEligibility(orgId, { lineItemIds });
    const draftReservations = await new ShipmentRepo(this.dbInstance).listDraftReservationQuantities(orgId, lineItemIds);
    const eligibilityByLineItemId = new Map(lineEligibilityRows.map((line) => [line.id, line.projection]));
    const stockByLineItemId = new Map(lineEligibilityRows.map(line => [line.id, line.stock]));
    const quantitySummary = summarizeFulfillmentOrderQuantities(lineEligibilityRows.map((line) => line.projection));
    const checklistRows = await this.getChecklistItemsForOrder(orgId, orderId);
    const checklistByLineItemId = new Map(checklistRows.map((item) => [item.lineItemId, item]));
    const artworkResolutions = lineItemIds.length > 0
      ? await lineItemArtworkReadResolver.resolveForLineItems({
        organizationId: orgId,
        lineItemIds,
        purpose: 'print_ticket',
      }, this.dbInstance)
      : new Map();

    const activeOwners = lineItemIds.length > 0
      ? await resolveActiveProductionOwners(this.dbInstance, { organizationId: orgId, lineItemIds, debugLabel: 'FulfillmentDashboardRepo.getFulfillmentDetail' })
      : new Map<string, any>();

    const productionSummary = await this.dbInstance
      .select({
        id: productionJobs.id,
        lineItemId: productionJobs.lineItemId,
        stationKey: productionJobs.stationKey,
        stepKey: productionJobs.stepKey,
        status: productionJobs.status,
        completedAt: productionJobs.completedAt,
        assignedPrinterName: productionJobs.assignedPrinterName,
      })
      .from(productionJobs)
      .where(and(eq(productionJobs.organizationId, orgId), eq(productionJobs.orderId, orderId)))
      .orderBy(desc(productionJobs.updatedAt));

    const productionByLineItemId = new Map<string, typeof productionSummary[number]>();
    for (const job of productionSummary) {
      if (!job.lineItemId || productionByLineItemId.has(job.lineItemId)) continue;
      productionByLineItemId.set(job.lineItemId, job);
    }

    const artworkByLineItemId = new Map<string, FulfillmentArtworkDto[]>();
    const artworkSeen = new Set<string>();
    const projectedArtwork = await buildFulfillmentArtworkProjection(orgId,
      Array.from(artworkResolutions.values()).flatMap(resolveProductionArtworkReferences), this.dbInstance);
    const projectedArtworkById = new Map(projectedArtwork.map(artwork => [artwork.id, artwork]));
    for (const [lineItemId, resolution] of Array.from(artworkResolutions.entries())) {
      for (const artwork of resolveProductionArtworkReferences(resolution)) {
        const projected = projectedArtworkById.get(artwork.id);
        if (projected) {
          const canonical = resolution.artwork.find((record: {relationshipId:string;supersedesArtworkId:string|null}) => record.relationshipId === (artwork.relationshipId ?? artwork.id));
          pushArtwork(artworkByLineItemId, lineItemId, {...projected, supersedesArtworkId: canonical?.supersedesArtworkId ?? null}, artworkSeen);
        }
      }
    }

    const [pickupTicket] = await this.dbInstance
      .select()
      .from(pickupTickets)
      .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId)))
      .limit(1);

    const handoffRows = pickupTicket
      ? await this.dbInstance.select({
        id: pickupHandoffs.id,
        handedOffAt: pickupHandoffs.handedOffAt,
        createdAt: pickupHandoffs.createdAt,
        effectivePickupDate: pickupHandoffs.effectivePickupDate,
        handedOffByUserId: pickupHandoffs.handedOffByUserId,
        notes: pickupHandoffs.notes,
        actorFirstName: users.firstName,
        actorLastName: users.lastName,
      }).from(pickupHandoffs)
        .leftJoin(users, eq(users.id, pickupHandoffs.handedOffByUserId))
        .where(and(eq(pickupHandoffs.organizationId, orgId), eq(pickupHandoffs.pickupTicketId, pickupTicket.id), eq(pickupHandoffs.orderId, orderId)))
        .orderBy(desc(pickupHandoffs.handedOffAt))
      : [];
    const handoffIds = handoffRows.map((handoff) => handoff.id);
    const handoffItems = handoffIds.length
      ? await this.dbInstance.select({
        pickupHandoffId: pickupHandoffItems.pickupHandoffId,
        orderLineItemId: pickupHandoffItems.orderLineItemId,
        quantity: pickupHandoffItems.quantity,
        productName: products.name,
        description: orderLineItems.description,
      }).from(pickupHandoffItems)
        .innerJoin(orderLineItems, eq(orderLineItems.id, pickupHandoffItems.orderLineItemId))
        .leftJoin(products, eq(products.id, orderLineItems.productId))
        .where(and(eq(pickupHandoffItems.organizationId, orgId), eq(pickupHandoffItems.orderId, orderId), inArray(pickupHandoffItems.pickupHandoffId, handoffIds)))
      : [];
    const handoffItemsByHandoffId = new Map<string, typeof handoffItems>();
    for (const item of handoffItems) {
      const rows = handoffItemsByHandoffId.get(item.pickupHandoffId) ?? [];
      rows.push(item);
      handoffItemsByHandoffId.set(item.pickupHandoffId, rows);
    }

    const shipmentRows = await this.dbInstance
      .select({
        id: shipments.id,
        status: shipments.status,
        scope: shipments.scope,
        carrier: shipments.carrier,
        serviceLevel: shipments.serviceLevel,
        trackingNumber: shipments.trackingNumber,
        shippedAt: shipments.shippedAt,
        updatedAt: shipments.updatedAt,
      })
      .from(shipmentOrders)
      .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
      .where(and(
        eq(shipmentOrders.organizationId, orgId),
        eq(shipments.organizationId, orgId),
        eq(shipmentOrders.orderId, orderId),
      ))
      .orderBy(desc(shipments.updatedAt));

    const uniqueShipmentRows = Array.from(new Map(shipmentRows.map((shipment) => [shipment.id, shipment])).values());
    const shipmentDetails = await Promise.all(uniqueShipmentRows.map((shipment) => new ShipmentRepo(this.dbInstance).getShipmentById(orgId, shipment.id)));

    const baseRow = buildFulfillmentWorkspaceQueueRow({
      order: orderRow,
      orderedQty: quantitySummary.orderedQuantity,
      shippedQty: quantitySummary.shippedQuantity,
      fulfilledQty: quantitySummary.fulfilledQuantity,
      pickedUpQty: quantitySummary.pickedUpQuantity,
      productionCompleteQty: quantitySummary.productionCompleteQuantity,
      eligibleQty: quantitySummary.eligibleQuantity,
      blockedQty: quantitySummary.blockedQuantity,
      readyWaitingQty: quantitySummary.readyWaitingQuantity,
      notReadyQty: quantitySummary.notReadyQuantity,
      physicalLineCount: quantitySummary.physicalLineCount,
      pickupTicket: pickupTicket ? { id: pickupTicket.id, status: pickupTicket.status } : null,
      shipmentId: uniqueShipmentRows[0]?.id ?? null,
      deriveShipStatus: (fulfillmentStatus, ordered, shipped) => this.deriveShipQueueStatus(fulfillmentStatus, ordered, shipped),
    });
    const detailIsPickup = effectiveOrderFulfillmentMethod(orderRow.shippingMethod) === 'pickup';
    const row: QueueRowDto = {
      ...baseRow,
      dueDate: orderRow.dueDate,
      deadlineJson: orderRow.deadlineJson,
      ...quantitySummary,
      status: detailIsPickup
        ? quantitySummary.remainingQuantity === 0
          ? 'PICKED_UP'
          : quantitySummary.pickedUpQuantity > 0
            ? 'PARTIALLY_PICKED_UP'
            : quantitySummary.status
        : quantitySummary.status,
      itemsRemaining: `${quantitySummary.remainingQuantity} item(s)`,
      readySince: quantitySummary.readyWaitingQuantity > 0 ? toIso(orderRow.updatedAt) : null,
    };

    const eventConditions = [
      and(eq(fulfillmentEvents.entityType, 'ORDER'), eq(fulfillmentEvents.entityId, orderId)),
    ] as any[];
    if (pickupTicket?.id) {
      eventConditions.push(and(eq(fulfillmentEvents.entityType, 'PICKUP_TICKET'), eq(fulfillmentEvents.entityId, pickupTicket.id)));
    }
    if (uniqueShipmentRows.length > 0) {
      eventConditions.push(and(eq(fulfillmentEvents.entityType, 'SHIPMENT'), inArray(fulfillmentEvents.entityId, uniqueShipmentRows.map((s) => s.id))));
    }

    const events = await this.dbInstance
      .select({
        id: fulfillmentEvents.id,
        entityType: fulfillmentEvents.entityType,
        entityId: fulfillmentEvents.entityId,
        eventType: fulfillmentEvents.eventType,
        actorUserId: fulfillmentEvents.actorUserId,
        actorFirstName: users.firstName,
        actorLastName: users.lastName,
        payloadJson: fulfillmentEvents.payloadJson,
        createdAt: fulfillmentEvents.createdAt,
      })
      .from(fulfillmentEvents)
      .leftJoin(users, eq(users.id, fulfillmentEvents.actorUserId))
      .where(and(eq(fulfillmentEvents.organizationId, orgId), or(...eventConditions)))
      .orderBy(desc(fulfillmentEvents.createdAt), desc(fulfillmentEvents.id));

    // A line cannot count toward fulfillment verification merely because an
    // old production job completed. The same active-owner resolver powers
    // both this read model and the write gates.
    const eligibleChecklistSummary = summarizeFulfillmentChecklist(lineItems
      .filter((item) => (eligibilityByLineItemId.get(item.id)?.eligibleQuantity ?? 0) > 0)
      .map((item) => {
        const projection = eligibilityByLineItemId.get(item.id)!;
        return { checked: Number(checklistByLineItemId.get(item.id)?.fulfilledQuantity || 0) >= projection.productionCompleteQuantity };
      }));

    const administrativeCorrection = await this.getAdministrativeCorrectionPreview(orgId, orderId);
    return {
      ...row,
      status: administrativeCorrection.mode === "administrative" ? "ADMINISTRATIVELY_RESOLVED" : administrativeCorrection.mode === "legacy" ? "LEGACY_COMPLETION" : row.status,
      fulfillmentMethod: effectiveOrderFulfillmentMethod(orderRow.shippingMethod),
      administrativeCorrection,
      customer: {
        name: orderRow?.customerName || row.customerName,
        email: orderRow?.customerEmail ?? null,
        phone: orderRow?.customerPhone ?? null,
      },
      lineItems: lineItems.filter((item) => eligibilityByLineItemId.get(item.id)?.requiresFulfillment).map((item) => {
        const activeOwner = activeOwners.get(item.id);
        const readiness = eligibilityByLineItemId.get(item.id)!;
        const stock = stockByLineItemId.get(item.id);
        const checklist = checklistByLineItemId.get(item.id);
        return ({
        id: item.id,
        stock: stock && { status: stock.status, availableQuantity: stock.availableQuantity },
        productName: item.productName ?? null,
        description: item.description ?? null,
        productType: item.productType ?? null,
        quantity: item.quantity == null ? null : Number(item.quantity),
        size: formatLineItemSize(item.width, item.height),
        materialName: item.materialName ?? null,
        optionSummary: buildPrepressOptionRows(item)
          .map((option) => `${option.optionLabel}: ${option.selectedLabel}`)
          .filter((value) => !!cleanText(value)),
        finishing: {
          requirements: extractFinishingBullets(item),
          lamination: buildLineItemProductionContext(item).lamination,
        },
        production: {
          jobId: readiness.productionRequired ? activeOwner?.id ?? productionByLineItemId.get(item.id)?.id ?? null : null,
          activeOwnerJobId: activeOwner?.id ?? null,
          activeOwnerStatus: activeOwner?.status ?? null,
          stationKey: activeOwner?.stationKey ?? productionByLineItemId.get(item.id)?.stationKey ?? null,
          stationLabel: stationLabel(activeOwner?.stationKey ?? productionByLineItemId.get(item.id)?.stationKey),
          status: readiness.status,
          completedAt: readiness.productionRequired && readiness.productionCompleteQuantity >= readiness.orderedQuantity ? toIso(orderRow.productionCompletedAt) : null,
          eligible: readiness.eligibleQuantity > 0,
          label: readiness.label,
          productionRequired: readiness.productionRequired,
          administrativelyReconciledQuantity: readiness.administrativelyReconciledQuantity,
          orderedQuantity: readiness.orderedQuantity,
          productionCompleteQuantity: readiness.productionRequired ? readiness.productionCompleteQuantity : 0,
          fulfilledQuantity: readiness.fulfilledQuantity,
          eligibleQuantity: readiness.eligibleQuantity,
          blockedQuantity: readiness.blockedQuantity,
          shippedQuantity: readiness.shippedQuantity,
          pickedUpQuantity: readiness.pickedUpQuantity,
          readyWaitingQuantity: readiness.readyWaitingQuantity,
          availableForAllocationQuantity: Math.max(0, readiness.readyWaitingQuantity - (draftReservations.get(item.id) ?? 0)),
          notReadyQuantity: readiness.notReadyQuantity,
          remainingQuantity: readiness.remainingQuantity,
        },
        artwork: artworkByLineItemId.get(item.id) ?? [],
        checklist: {
          id: checklist?.id ?? '',
          checked: Number(checklist?.fulfilledQuantity || 0) >= readiness.productionCompleteQuantity && readiness.eligibleQuantity > 0,
          fulfilledQuantity: Number(checklist?.fulfilledQuantity || 0),
          checkedByUserId: checklist?.checkedByUserId ?? null,
          checkedAt: toIso(checklist?.checkedAt),
          notes: checklist?.notes ?? null,
        },
      }); }),
      checklistComplete: eligibleChecklistSummary.complete,
      checklistSummary: {
        total: eligibleChecklistSummary.total,
        checked: eligibleChecklistSummary.checked,
        unchecked: eligibleChecklistSummary.unchecked,
      },
      productionSummary: productionSummary.filter(job => !job.lineItemId || eligibilityByLineItemId.get(job.lineItemId)?.productionRequired).map((job) => ({
        id: job.id,
        lineItemId: job.lineItemId ?? null,
        stationKey: job.stationKey,
        stepKey: job.stepKey,
        status: job.status,
        completedAt: toIso(job.completedAt),
        assignedPrinterName: job.assignedPrinterName ?? null,
      })),
      pickupTicket: pickupTicket ? {
        id: pickupTicket.id,
        status: pickupTicket.status,
        readyAt: toIso(pickupTicket.readyAt),
        pickedUpAt: toIso(pickupTicket.pickedUpAt),
        stagingLocation: pickupTicket.stagingLocation ?? null,
        pickupNotes: pickupTicket.pickupNotes ?? null,
        contactName: pickupTicket.contactName ?? null,
        contactEmail: pickupTicket.contactEmail ?? null,
        contactPhone: pickupTicket.contactPhone ?? null,
      } : null,
      pickupTravelers: await listPickupTravelers(this.dbInstance, orgId, orderId),
      operationalPickupDate: organizationBusinessToday(new Date(), timezone),
      pickupHandoffs: handoffRows.map((handoff) => ({
        ...pickupReversalHistory(handoff.id, handoffItemsByHandoffId.get(handoff.id) ?? [], events),
        id: handoff.id,
        handedOffAt: toIso(handoff.handedOffAt) || new Date().toISOString(),
        recordedAt: toIso(handoff.createdAt) || toIso(handoff.handedOffAt) || new Date().toISOString(),
        recordedDate: organizationBusinessToday(handoff.createdAt, timezone),
        effectivePickupDate: handoff.effectivePickupDate ?? organizationBusinessToday(handoff.handedOffAt, timezone),
        dateAdjustments: events.filter(event => event.eventType === 'PICKUP_EFFECTIVE_DATE_UPDATED'
          && event.payloadJson?.orderId === orderId && event.payloadJson?.pickupHandoffId === handoff.id)
          .map(event => ({ previousEffectiveDate: String(event.payloadJson.previousEffectiveDate),
            newEffectiveDate: String(event.payloadJson.newEffectiveDate), editedAt: toIso(event.createdAt)!,
            actorName: [event.actorFirstName, event.actorLastName].filter(Boolean).join(' ') || null })),
        handedOffByUserId: handoff.handedOffByUserId ?? null,
        handedOffByName: [handoff.actorFirstName, handoff.actorLastName].filter(Boolean).join(' ') || null,
        notes: (() => {
          const latest = events.find(event => event.eventType === PICKUP_HISTORY_NOTE_UPDATED
            && event.payloadJson?.orderId === orderId && event.payloadJson?.pickupHandoffId === handoff.id
            && typeof event.payloadJson?.note === 'string');
          return latest ? String(latest.payloadJson.note) || null : handoff.notes ?? null;
        })(),
        historyNote: currentPickupHistoryNote(orderId, handoff.id, events),
        items: (handoffItemsByHandoffId.get(handoff.id) ?? []).map((item) => ({
          orderLineItemId: item.orderLineItemId,
          quantity: Number(item.quantity),
          productName: item.productName ?? null,
          description: item.description ?? null,
        })),
      })),
      shipments: uniqueShipmentRows.map((shipment, index) => ({
        id: shipment.id,
        shipmentReference: shipmentDetails[index]?.shipmentReference ?? null,
        status: shipment.status,
        scope: shipment.scope as 'SINGLE_ORDER' | 'MULTI_ORDER',
        orderCount: shipmentDetails[index]?.orders.length ?? 1,
        carrier: shipment.carrier ?? null,
        serviceLevel: shipment.serviceLevel ?? null,
        trackingNumber: shipment.trackingNumber ?? null,
        shippedAt: toIso(shipment.shippedAt),
        updatedAt: toIso(shipment.updatedAt),
        packages: (shipmentDetails[index]?.packages ?? []).map((pkg) => ({
          id: pkg.id,
          ordinal: pkg.ordinal,
          packageReference: pkg.packageReference,
        })),
        allocations: (shipmentDetails[index]?.items ?? [])
          .filter((item) => item.orderId === orderId)
          .map((item) => ({ id: item.id, orderLineItemId: item.orderLineItemId, quantity: Number(item.quantity), packageId: item.packageId ?? null })),
      })),
      events: events.map((event) => ({
        id: event.id,
        entityType: event.entityType,
        entityId: event.entityId,
        eventType: event.eventType,
        actorUserId: event.actorUserId ?? null,
        actorName: [event.actorFirstName, event.actorLastName].filter(Boolean).join(' ') || null,
        payloadJson: event.payloadJson ?? {},
        createdAt: toIso(event.createdAt) || new Date().toISOString(),
      })),
    };
  }

  async getOrdersForCombinedShipmentValidation(orgId: string, orderIds: string[]) {
    if (orderIds.length === 0) return [];
    return this.dbInstance
      .select({
        id: orders.id,
        carrier: orders.carrier,
        orderNumber: orders.orderNumber,
        shippingMethod: orders.shippingMethod,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        routingTarget: orders.routingTarget,
        shipToName: orders.shipToName,
        shipToCompany: orders.shipToCompany,
        shipToAddress1: orders.shipToAddress1,
        shipToAddress2: orders.shipToAddress2,
        shipToCity: orders.shipToCity,
        shipToState: orders.shipToState,
        shipToPostalCode: orders.shipToPostalCode,
        shipToCountry: orders.shipToCountry,
      })
      .from(orders)
      .where(and(
        eq(orders.organizationId, orgId),
        inArray(orders.id, orderIds),
      ));
  }

  async getLineItemCountsForOrders(orderIds: string[]) {
    if (orderIds.length === 0) return [];
    return this.dbInstance
      .select({
        orderId: orderLineItems.orderId,
        count: sql<number>`count(*)::int`,
      })
      .from(orderLineItems)
      .where(inArray(orderLineItems.orderId, orderIds))
      .groupBy(orderLineItems.orderId);
  }

  getAddressKey = toShipAddressKey;
}
