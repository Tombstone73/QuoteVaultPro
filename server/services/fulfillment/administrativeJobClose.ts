import { and, asc, eq, inArray, or } from 'drizzle-orm';
import { isCanceledOrder, isTerminalProductionStatus } from '@shared/operationalState';
import { ACTIVE_PRODUCTION_RUN_STATUSES } from '@shared/productionRunLifecycle';
import {
  auditLogs, fulfillmentEvents, inventoryReservations, orderAuditLog, orderLineItems, orders, pickupTickets,
  productionJobs, productionRunMembers, productionRuns, shipmentOrders, shipments,
} from '@shared/schema';
import type { StaffOperationTransaction } from '../../operations';
import type { db } from '../../db';
import { lockOrderProductionOverrideLines } from '../orderProductionOverrideBoundary';
import { updateProductionJobStatusWorkflow } from '../productionJobStatusWorkflow';
import { stageProductionRunReservation } from '../productionOperationalDependencies';
import { synchronizeCompletedProductionBulletInTransaction } from '../productionBulletReconciliationService';
import { hasActiveRepackDraft } from './shipmentRepackEvidence';
import { FulfillmentDashboardRepo, ShipmentRepo, stageFulfillmentQueue } from './repository';
import { FulfillmentHttpError } from './types';

type CloseScope = { organizationId: string; orderId: string };
type CloseInput = CloseScope & {
  userId: string; actorName?: string | null; expectedPreviewToken: string;
  reason: string; note?: string; sourceInvoiceId?: string;
};

/** Shared runs and packing drafts cannot be modified as a side effect of closing one Order. */
export async function readAdministrativeCloseDependencies(tx: StaffOperationTransaction, { organizationId, orderId }: CloseScope, lock = false) {
  const runIds = tx.select({ id: productionRunMembers.productionRunId }).from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .where(and(eq(productionRunMembers.organizationId, organizationId), eq(orderLineItems.orderId, orderId)));
  const runQuery = tx.select().from(productionRuns).where(and(eq(productionRuns.organizationId, organizationId),
    inArray(productionRuns.status, [...ACTIVE_PRODUCTION_RUN_STATUSES]), inArray(productionRuns.id, runIds))).orderBy(asc(productionRuns.id));
  const runs = await (lock ? runQuery.for('update') : runQuery);
  const memberQuery = tx.select({ member: productionRunMembers, orderId: orderLineItems.orderId }).from(productionRunMembers)
    .innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId))
    .where(and(eq(productionRunMembers.organizationId, organizationId), inArray(productionRunMembers.productionRunId, runs.map(run => run.id))))
    .orderBy(asc(productionRunMembers.id));
  const members = runs.length ? await (lock ? memberQuery.for('update', { of: productionRunMembers }) : memberQuery) : [];

  const shipmentIds = tx.select({ id: shipmentOrders.shipmentId }).from(shipmentOrders)
    .where(and(eq(shipmentOrders.organizationId, organizationId), eq(shipmentOrders.orderId, orderId)));
  const draftQuery = tx.select({ id: shipments.id, orderId: shipments.orderId, updatedAt: shipments.updatedAt }).from(shipments)
    .where(and(eq(shipments.organizationId, organizationId), eq(shipments.status, 'DRAFT'),
      or(eq(shipments.orderId, orderId), inArray(shipments.id, shipmentIds)))).orderBy(asc(shipments.id));
  const drafts = await (lock ? draftQuery.for('update') : draftQuery);
  const links = drafts.length ? await tx.select({ shipmentId: shipmentOrders.shipmentId, orderId: shipmentOrders.orderId })
    .from(shipmentOrders).where(and(eq(shipmentOrders.organizationId, organizationId), inArray(shipmentOrders.shipmentId, drafts.map(draft => draft.id))))
    .orderBy(asc(shipmentOrders.shipmentId), asc(shipmentOrders.orderId)) : [];
  let blocker: { code: string; message: string } | null = null;
  if (members.some(member => member.orderId !== orderId) || runs.some(run => run.orderId && run.orderId !== orderId)) {
    blocker = { code: 'CLOSE_JOB_SHARED_RUN', message: 'An active Combined Run includes another Order. Closing this Order cannot retire that shared production work safely.' };
  } else if (links.some(link => link.orderId !== orderId) || drafts.some(draft => draft.orderId && draft.orderId !== orderId)) {
    blocker = { code: 'CLOSE_JOB_SHARED_SHIPMENT', message: 'A shipment draft includes another Order. Closing this Order cannot void that shared shipment safely.' };
  } else if (drafts.length && await hasActiveRepackDraft(tx, organizationId, orderId)) {
    blocker = { code: 'REPACK_DRAFT_REQUIRED', message: 'A replacement shipment owns quantities reopened by a carrier reversal.' };
  } else {
    try {
      const executor = tx as unknown as typeof db;
      const shipmentRepo = new ShipmentRepo(executor);
      for (const draft of drafts) await shipmentRepo.lockDraftShipment(organizationId, draft.id, executor, false, lock);
    } catch (error) {
      if (!(error instanceof FulfillmentHttpError) || error.code !== 'UPS_LABEL_LOCKED') throw error;
      blocker = { code: error.code, message: error.message };
    }
  }
  return { runs, members, drafts, links, blocker };
}

/**
 * Owner/Admin closeout relieves obligations administratively. Physical completion,
 * inventory consumption, shipment and pickup operations are intentionally absent.
 */
export async function closeJobAdministratively(tx: StaffOperationTransaction, input: CloseInput,
  inspect: () => Promise<{ previewToken: string; canCloseJobOverride: boolean }>,
) {
  const { organizationId, orderId, userId, reason, note } = input;
  await lockOrderProductionOverrideLines(tx, organizationId, orderId);
  const [order] = await tx.select().from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).for('update');
  if (!order) throw new FulfillmentHttpError(404, 'Order not found.', 'NOT_FOUND');
  if (isCanceledOrder(order)) throw new FulfillmentHttpError(409, 'A canceled Order cannot be closed again.', 'ORDER_CANCELLED');

  const dependencies = await readAdministrativeCloseDependencies(tx, input, true);
  if (dependencies.blocker) throw new FulfillmentHttpError(409, dependencies.blocker.message, dependencies.blocker.code);
  const current = await inspect();
  if (order.state === 'closed' && !current.canCloseJobOverride) return { alreadyCompleted: true, remainingFulfillmentQuantity: 0 };
  if (current.previewToken !== input.expectedPreviewToken) {
    throw new FulfillmentHttpError(409, 'Work changed after review. Refresh the live preview before closing.', 'PRODUCTION_OVERRIDE_PREVIEW_STALE');
  }
  const executor = tx as unknown as typeof db;
  const repo = new FulfillmentDashboardRepo(executor);
  const lines = await tx.select().from(orderLineItems).where(eq(orderLineItems.orderId, orderId));
  const now = new Date();

  const jobs = (await tx.select().from(productionJobs).where(and(eq(productionJobs.organizationId, organizationId),
    eq(productionJobs.orderId, orderId))).orderBy(asc(productionJobs.id)).for('update'));
  const activeJobs = jobs.filter(job => !isTerminalProductionStatus(job.status));

  for (const run of dependencies.runs) {
    const members = dependencies.members.filter(row => row.member.productionRunId === run.id).map(row => row.member);
    const hasHistory = run.startedAt || run.sheetProgressSnapshot ||
      members.some(member => member.completedQuantity || member.successfulQuantity || member.damagedQuantity);
    for (const member of members) {
      if (member.outcomeStatus === 'completed' || (member.remainingQuantity === 0 && member.outcomeStatus !== 'pending')
        || member.recoveryDisposition === 'cancel_remaining') continue;
      await tx.update(productionRunMembers).set({
        remainingQuantity: 0,
        recoveryDisposition: 'cancel_remaining',
        outcomeStatus: member.successfulQuantity || member.completedQuantity ? 'partially_completed' : 'cancelled',
        updatedAt: now,
      }).where(and(eq(productionRunMembers.organizationId, organizationId), eq(productionRunMembers.id, member.id)));
    }
    await tx.update(productionRuns).set({
      status: hasHistory ? 'completed_with_exceptions' : 'canceled',
      ...(hasHistory ? { completedAt: run.completedAt ?? now } : { canceledAt: now, canceledByUserId: userId, cancelReason: reason }),
      updatedAt: now,
    }).where(and(eq(productionRuns.organizationId, organizationId), eq(productionRuns.id, run.id)));
    stageProductionRunReservation({ organizationId, runId: run.id, stationKey: run.stationKey, changed: true, origin: 'staff' });
  }

  for (const job of activeJobs) {
    await updateProductionJobStatusWorkflow(tx, { organizationId, jobId: job.id, userId,
      auditUserName: input.actorName, status: 'canceled', reason: `Close Job Override: ${reason}`, administrativeClose: true });
  }
  const projected = new Map((await repo.listLineEligibility(organizationId, { orderIds: [orderId] }, executor))
    .map(line => [line.id, line.projection]));
  if (lines.length !== projected.size) throw new FulfillmentHttpError(409, 'The fulfillment projection could not verify every Order line.', 'CLOSE_JOB_LINE_LINK_CONFLICT');
  const lineChanges = lines.flatMap(line => {
    const projection = projected.get(line.id)!;
    const completed = line.workflowState === 'completed' || ['complete', 'completed'].includes(String(line.status));
    const bypass = projection.productionRequired && !completed;
    const staleWorkflow = !projection.productionRequired && projection.exclusionReason !== 'cancelled'
      && line.lineItemRole !== 'parent' && line.workflowState === 'in_production';
    return bypass || staleWorkflow ? [{ line, bypass }] : [];
  });
  for (const { line, bypass } of lineChanges) {
    await tx.update(orderLineItems).set({
      workflowState: 'no_production_required',
      ...(bypass && !line.productionBypassed ? { productionBypassed: true, productionBypassReason: `Close Job Override: ${reason}`,
        productionBypassedAt: now, productionBypassedByUserId: userId } : {}),
      updatedAt: now,
    }).where(and(eq(orderLineItems.orderId, orderId), eq(orderLineItems.id, line.id)));
  }

  const shipmentRepo = new ShipmentRepo(executor);
  for (const draft of dependencies.drafts) {
    const result = await shipmentRepo.voidShipment(organizationId, draft.id, userId, executor);
    if (!result.ok) throw new FulfillmentHttpError(409, result.message, result.code);
  }
  const pickup = await tx.update(pickupTickets).set({ status: 'VOIDED', updatedAt: now })
    .where(and(eq(pickupTickets.organizationId, organizationId), eq(pickupTickets.orderId, orderId),
      inArray(pickupTickets.status, ['DRAFT', 'READY_FOR_PICKUP']))).returning({ id: pickupTickets.id });
  if (pickup.length) await tx.insert(fulfillmentEvents).values(pickup.map(ticket => ({
    organizationId, actorUserId: userId, entityType: 'PICKUP_TICKET', entityId: ticket.id,
    eventType: 'PICKUP_VOIDED', payloadJson: { source: 'close_job_override', reason },
  })));
  const released = await tx.update(inventoryReservations).set({ status: 'RELEASED', updatedAt: now })
    .where(and(eq(inventoryReservations.organizationId, organizationId), eq(inventoryReservations.orderId, orderId),
      eq(inventoryReservations.status, 'RESERVED'))).returning({ id: inventoryReservations.id });

  const result = await repo.reconcileAdministrativeFulfillment(organizationId, { orderId, actorUserId: userId,
    reason, note, sourceInvoiceId: input.sourceInvoiceId }, executor);
  if (!result.ok) throw new FulfillmentHttpError(409, result.message, result.code);
  const timestamp = now.toISOString();
  await tx.update(orders).set({ state: 'closed', status: 'completed', canonicalState: 'completed',
    routingTarget: null, closedAt: order.closedAt ?? timestamp, updatedAt: timestamp })
    .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)));
  await tx.insert(auditLogs).values({
    organizationId, userId, userName: input.actorName, actionType: 'ORDER_CLOSE_JOB_OVERRIDE',
    entityType: 'order', entityId: orderId, entityName: String(order.orderNumber),
    description: 'Order closed by administrative resolution of its remaining work.',
    oldValues: { state: order.state, status: order.status, fulfillmentStatus: order.fulfillmentStatus, routingTarget: order.routingTarget },
    newValues: {
      state: 'closed', reason, note: note ?? null, sourceInvoiceId: input.sourceInvoiceId ?? null,
      retiredJobs: activeJobs.map(job => ({ id: job.id, status: job.status, stationKey: job.stationKey })),
      retiredRuns: dependencies.runs.map(run => ({ id: run.id, status: run.status })),
      resolvedLines: lineChanges.map(({ line, bypass }) => ({ id: line.id, workflowState: line.workflowState,
        productionBypassed: line.productionBypassed, relinquishedProduction: bypass })),
      voidedDraftIds: dependencies.drafts.map(draft => draft.id), voidedPickupIds: pickup.map(ticket => ticket.id),
      releasedInventoryReservationIds: released.map(reservation => reservation.id), allocations: result.allocations,
    },
  });
  await tx.insert(orderAuditLog).values({
    orderId, userId, userName: input.actorName ?? null, actionType: 'order_close_job_override',
    fromStatus: order.state, toStatus: 'closed', note: note || reason,
    metadata: { administrative: true, source: 'close_job_override', retiredJobIds: activeJobs.map(job => job.id), allocations: result.allocations },
  });
  await synchronizeCompletedProductionBulletInTransaction(tx, { organizationId, orderId, actorUserId: userId,
    actorUserName: input.actorName, reason: 'Close Job Override completed the Order', source: 'close_job_override',
    suppressNotifications: true });
  stageFulfillmentQueue(organizationId, orderId);
  return { ...result, alreadyCompleted: false, remainingFulfillmentQuantity: result.remainingQuantity };
}
