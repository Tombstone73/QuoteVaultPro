import { afterOperationalCommit, recordOperationalDependency, withOperationalEventScope } from '../operationalDependencyEvents';
import { hasAdminOrOwnerOperationalRole } from "@shared/roleAccess";
import { canEditFulfillmentHistoryNotes, fulfillmentHistoryNoteSchema } from "@shared/fulfillmentHistoryNote";
import { administrativeCorrectionPreview, administrativeReopenSchema, validateAdministrativeReopen, ADMINISTRATIVE_FULFILLMENT_REOPENED } from '@shared/administrativeFulfillment';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import { emailService } from '../../emailService';
import { auditLogs, customers, fulfillmentChecklistItems, fulfillmentEvents, orderLineItems, organizations, orders, pickupTickets, productionJobs, products, shipmentItems, shipmentOrders, shipments } from '@shared/schema';
import { FulfillmentDashboardRepo, PickupRepo, ShipmentRepo, remainingPackageAllocations, resolveExistingActorUserId, stageFulfillmentQueue } from './repository';
import { inheritedShipmentCarrier } from '@shared/shippingCarrier';
import { planPackageTracking } from './packageTracking';
import { FulfillmentHttpError } from './types';
import { isCanceledOrder } from '@shared/operationalState';
import { isFulfillmentQueueEligibleOrder } from './eligibility';
import { BillingInvoiceAutomationService, billingInvoiceAutomationService, type BillingInvoiceAutomationResult } from '../billingInvoiceAutomation';
import { reconcileOrderAutoCloseFailSoft } from '../orderAutoCloseService';
import { fulfillmentPackingModeFromSettings, fulfillmentVerificationPolicyFromSettings, shipmentDateValue, type FulfillmentPackingMode, type FulfillmentVerificationPolicy } from '@shared/fulfillmentVerification';
import { effectiveOrderFulfillmentMethod, type CanonicalOrderFulfillmentMethod } from '@shared/orderFulfillmentMethod';
import { planFulfillmentMethodChange } from './methodChangePolicy';
import { canonicalOrderOperations } from '../orders/canonicalOrderOperations';
import { projectCanonicalProductionObligations } from '../orderProductionCompletionPolicy';
import { listProductionExecutionConflicts } from '../productionBypassConflictService';
import { canCloseJobOverrideFromCanonicalObligations } from './closeJobOverrideEligibility';
import { operationalCompletionOrderPatch, OPERATIONALLY_COMPLETE_STATUS } from '@shared/orderOperationalStatus';
import { lockOrderProductionOverrideLines } from '../orderProductionOverrideBoundary';
import { createHash } from 'node:crypto';
import { requiresParentProductionRecovery } from '../orderHistoricalProductionOverrideService';
import type { ShipmentShippingContext, ShippingDocumentType } from '@shared/shippingDocuments';
import { resolveOrderingCustomerSender, resolveShipmentShippingContext, validateShipmentShippingContext } from './shippingContext';
import { getShippingDocumentSource } from '../shippingDocumentService';
import { completeProductionFromFulfillment, completeSelectedProductionFromFulfillment,
  previewFulfillmentProductionOverride, type FulfillmentProductionCompletionInput } from './productionCompletion';
import { synchronizeCompletedProductionBulletInTransaction } from '../productionBulletReconciliationService';
import { getShipmentCustomerAddressTarget, saveShipmentDestinationToCustomer } from './customerAddress';
import type { SaveShipmentCustomerAddressInput } from '@shared/fulfillmentCustomerAddress';
import { recordFulfillmentCompletion } from './completion';
import { readFulfillmentDelivery } from './deliveryReadModel';
import { loadShipmentTrackingSources } from '../shipmentTrackingService';
import type { ManualPackageTracking } from '@shared/shipmentTracking';
import { hasActiveRepackDraft, readRepackEvidence, readRepackLink, verifyRepackCarrier } from './shipmentRepackEvidence';

export const FULFILLMENT_REVERT_STATUS_PERMISSION = 'fulfillment.revert_status';

export function canRevertFulfillmentStatus(actorOrgRole?: string | null): boolean {
  const normalizedRole = String(actorOrgRole || '').trim().toLowerCase();
  // TODO: Replace this role fallback with the org permission key
  // `fulfillment.revert_status` once configurable RBAC is available.
  return normalizedRole === 'owner' || normalizedRole === 'admin' || normalizedRole === 'manager';
}

export class FulfillmentService {
  pickupArchiveEvidence(orgId: string, ticketId: string) { return this.dashboardRepo.pickupArchiveEvidence(orgId, ticketId); }
  recordPickupArchive(orgId: string, ticketId: string, actor: string) { return this.dashboardRepo.recordPickupArchive(orgId, ticketId, actor); }
  async getBulkOrderContext(orgId: string, orderId: string, actorOrgRole: string) {
    const detail = await this.getOrderDetail(orgId, orderId, actorOrgRole);
    const physical = (await this.dashboardRepo.listLineEligibility(orgId, { orderIds: [orderId] })).filter(line => line.projection.requiresFulfillment);
    return { detail, physical, delivery: await this.getDeliveryProgress(orgId, [orderId]) };
  }
  getDeliveryProgress(orgId: string, orderIds: string[]) { return readFulfillmentDelivery(orgId, orderIds, this.dbInstance); }
  recordDelivery(input: Parameters<typeof recordFulfillmentCompletion>[0]) { return recordFulfillmentCompletion(input, 'delivered', this.dbInstance); }
  archiveCompleted(input: Parameters<typeof recordFulfillmentCompletion>[0]) { return recordFulfillmentCompletion(input, 'archive', this.dbInstance); }
  getShipmentCustomerAddressTarget(orgId: string, shipmentId: string, actorUserId: string) {
    return getShipmentCustomerAddressTarget(orgId,shipmentId,actorUserId,this.dbInstance);
  }
  saveShipmentDestinationToCustomer(orgId: string, shipmentId: string, actorUserId: string, input: SaveShipmentCustomerAddressInput) {
    return saveShipmentDestinationToCustomer(orgId,shipmentId,actorUserId,input,this.dbInstance);
  }
  completeProductionFromFulfillment(input: FulfillmentProductionCompletionInput) {
    return completeProductionFromFulfillment(input);
  }
  previewProductionOverride(input: Parameters<typeof previewFulfillmentProductionOverride>[0]) {
    return previewFulfillmentProductionOverride(input);
  }
  completeSelectedProduction(input: Parameters<typeof completeSelectedProductionFromFulfillment>[0]) {
    return completeSelectedProductionFromFulfillment(input);
  }
  private readonly shipmentRepo: ShipmentRepo;
  private readonly pickupRepo: PickupRepo;
  private readonly dashboardRepo: FulfillmentDashboardRepo;
  private readonly dbInstance: typeof db;
  private readonly billingAutomationService: typeof billingInvoiceAutomationService;
  private readonly autoCloseReconciler: typeof reconcileOrderAutoCloseFailSoft;
  private readonly postCommitOwner?: FulfillmentService;

  constructor(deps?: {
    shipmentRepo?: ShipmentRepo;
    pickupRepo?: PickupRepo;
    dashboardRepo?: FulfillmentDashboardRepo;
    dbInstance?: typeof db;
    billingAutomationService?: typeof billingInvoiceAutomationService;
    autoCloseReconciler?: typeof reconcileOrderAutoCloseFailSoft;
    postCommitOwner?: FulfillmentService;
  }) {
    this.dbInstance = deps?.dbInstance ?? db;
    this.postCommitOwner = deps?.postCommitOwner;
    this.shipmentRepo = deps?.shipmentRepo ?? new ShipmentRepo(this.dbInstance);
    this.pickupRepo = deps?.pickupRepo ?? new PickupRepo(this.dbInstance);
    this.dashboardRepo = deps?.dashboardRepo ?? new FulfillmentDashboardRepo(this.dbInstance);
    this.billingAutomationService = deps?.billingAutomationService ?? (this.postCommitOwner ? new BillingInvoiceAutomationService(this.dbInstance) : billingInvoiceAutomationService);
    this.autoCloseReconciler = deps?.autoCloseReconciler ?? reconcileOrderAutoCloseFailSoft;
  }

  private canOverridePickupReady(actorRole?: string | null): boolean {
    const normalizedRole = String(actorRole || '').trim().toLowerCase();
    return normalizedRole === 'owner' || normalizedRole === 'admin';
  }

  /** Billing runs after the irreversible physical transaction.  A failed run is
   * recorded durably so an operator can replay the canonical, idempotent
   * invoice operation without recreating fulfillment. */
  private async ensureTerminalBilling(input: Parameters<typeof billingInvoiceAutomationService.ensureOrderBackedInvoiceForOrderTrigger>[0]) {
    const result = await this.billingAutomationService.ensureOrderBackedInvoiceForOrderTrigger(input);
    if (result.status === 'failed_controlled_error') {
      await this.dbInstance.insert(auditLogs).values({
        organizationId: input.organizationId,
        userId: input.actorUserId ?? null,
        actionType: 'FULFILLMENT_BILLING_RECONCILIATION_REQUIRED',
        entityType: 'order',
        entityId: input.orderId,
        entityName: null,
        description: 'Terminal fulfillment completed; billing reconciliation is required.',
        newValues: { trigger: input.trigger, sourceEvent: input.sourceEvent, code: result.code ?? null, message: result.message },
      } as any);
    }
    return result;
  }

  private async reconcileOrderAutoCloseAfterFulfillment(orgId: string, orderId: string, actorUserId: string | null | undefined, source: string, metadata?: Record<string, unknown>) {
    return this.autoCloseReconciler({
      organizationId: orgId,
      orderId,
      actorUserId: actorUserId ?? null,
      actorUserName: 'System',
      source,
      metadata,
    });
  }

  async reconcileTerminalBilling(orgId: string, orderId: string, actorUserId?: string | null) {
    const [order] = await this.dbInstance.select({ id: orders.id, fulfillmentStatus: orders.fulfillmentStatus })
      .from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).limit(1);
    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
    if (!['shipped', 'delivered'].includes(String(order.fulfillmentStatus || '').toLowerCase())) {
      throw new FulfillmentHttpError(409, 'Billing reconciliation is available after terminal fulfillment only.', 'FULFILLMENT_NOT_TERMINAL');
    }
    const billing = await this.ensureTerminalBilling({ organizationId: orgId, orderId, trigger: 'picked_up_or_shipped', sourceEvent: 'FULFILLMENT_BILLING_RECONCILILED', actorUserId });
    const close = (owner:FulfillmentService)=>owner.reconcileOrderAutoCloseAfterFulfillment(orgId,orderId,actorUserId,'terminal_fulfillment_billing_reconciliation');
    if(this.postCommitOwner) afterOperationalCommit(async()=>{await close(this.postCommitOwner!);}); else await close(this);
    return billing;
  }

  /** Read-only preview used by the Close Job Override confirmation. */
  async getHistoricalFulfillmentReconciliationPreview(orgId: string, orderId: string) {
    const [order] = await this.dbInstance
      .select({
        id: orders.id,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        fulfillmentStatus: orders.fulfillmentStatus,
      })
      .from(orders)
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)))
      .limit(1);
    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');

    const physicalLines = (await this.dashboardRepo.listLineEligibility(orgId, { orderIds: [orderId] }))
      .filter((line) => line.projection.requiresFulfillment);
    const remainingProductionQuantity = physicalLines.reduce(
      (total, line) => total + (line.projection.productionRequired
        ? Math.max(0, line.projection.orderedQuantity - line.projection.productionCompleteQuantity) : 0),
      0,
    );
    const remainingFulfillmentQuantity = physicalLines.reduce(
      (total, line) => total + line.projection.remainingQuantity,
      0,
    );
    const [productionLines, productionJobRows] = await Promise.all([
      this.dbInstance.select({
        id: orderLineItems.id,
        quantity: orderLineItems.quantity,
        sortOrder: orderLineItems.sortOrder,
        productId: orderLineItems.productId,
        requiresDesign: orderLineItems.requiresDesign,
        requiresPrepress: orderLineItems.requiresPrepress,
        requiresProofApproval: orderLineItems.requiresProofApproval,
        approvedProofVersionId: orderLineItems.approvedProofVersionId,
        description: orderLineItems.description,
        lineItemRole: orderLineItems.lineItemRole,
        productionBypassed: orderLineItems.productionBypassed,
        requiresProductionJob: products.requiresProductionJob,
        workflowIntent: products.workflowIntent,
        workflowState: orderLineItems.workflowState,
        lifecycleStatus: orderLineItems.status,
      }).from(orderLineItems).innerJoin(products, eq(products.id, orderLineItems.productId)).where(and(
        eq(orderLineItems.orderId, orderId),
        eq(products.organizationId, orgId),
      )).orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.id)),
      this.dbInstance.select({ id: productionJobs.id, lineItemId: productionJobs.lineItemId, stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey, status: productionJobs.status, updatedAt: productionJobs.updatedAt })
        .from(productionJobs)
        .where(and(eq(productionJobs.organizationId, orgId), eq(productionJobs.orderId, orderId))),
    ]);
    const nonFulfillmentProductionJobs = productionJobRows.filter((job) => String(job.stationKey || '').toLowerCase() !== 'fulfillment');
    const activeProductionJobs = nonFulfillmentProductionJobs.filter((job) =>
      !['done', 'void', 'canceled', 'cancelled'].includes(String(job.status || '').toLowerCase()),
    );
    const activeProductionJobCount = activeProductionJobs.length;
    const activeOwnerCountByLineItemId = new Map<string, number>();
    for (const job of activeProductionJobs) {
      if (!job.lineItemId) continue;
      activeOwnerCountByLineItemId.set(job.lineItemId, (activeOwnerCountByLineItemId.get(job.lineItemId) ?? 0) + 1);
    }
    const productionObligations = projectCanonicalProductionObligations({ lines: productionLines, activeOwnerCountByLineItemId });
    const bypassedPhysicalLineIds = productionLines.filter((line) => line.productionBypassed === true && line.lineItemRole !== 'parent'
      && productionObligations.some((obligation) => obligation.lineItemId === line.id && obligation.state === 'not_production_required'))
      .map((line) => line.id);
    const productionConflicts = await listProductionExecutionConflicts(this.dbInstance, orgId, orderId, bypassedPhysicalLineIds);
    const productionBootstrapLineCount = productionObligations.filter((obligation) => obligation.state === 'needs_bootstrap').length;
    const productionStarted = nonFulfillmentProductionJobs.length > 0;
    const requiresProductionBootstrap = productionBootstrapLineCount > 0;
    const requiresParentRecovery = requiresParentProductionRecovery({ ...order, productionIncomplete: remainingProductionQuantity > 0 });
    const productionBootstrapLines = productionObligations.filter(obligation => obligation.state === 'needs_bootstrap').map(obligation => {
      const line = productionLines.find(candidate => candidate.id === obligation.lineItemId)!;
      return { lineItemId: line.id, lineNumber: productionLines.indexOf(line) + 1, description: line.description || 'Order line', quantity: line.quantity,
        ownershipState: obligation.state, reason: 'Required production has no active owner. Existing terminal history is preserved and may require review.' };
    });
    // Bind confirmation to authoritative mutation inputs, not React labels or
    // read timestamps. Execution recomputes this under the workflow locks.
    const previewToken = createHash('sha256').update(JSON.stringify({ order,
      lines: [...productionLines].sort((a,b) => a.id.localeCompare(b.id)),
      jobs: [...productionJobRows].sort((a,b) => a.id.localeCompare(b.id)),
      quantities: [...physicalLines].sort((a,b) => a.id.localeCompare(b.id)),
    })).digest('hex');

    const productionComplete = remainingProductionQuantity === 0;
    const alreadyOperationallyComplete = remainingFulfillmentQuantity === 0;
    const activeRepack = remainingFulfillmentQuantity > 0 && await hasActiveRepackDraft(this.dbInstance, orgId, orderId);

    return {
      orderState: order.state,
      orderStatus: order.status,
      fulfillmentStatus: order.fulfillmentStatus,
      canceled: isCanceledOrder(order),
      physicalLineCount: physicalLines.length,
      remainingProductionQuantity,
      remainingFulfillmentQuantity,
      productionStarted,
      activeProductionJobCount,
      productionConflicts,
      requiresProductionBootstrap,
      productionBootstrapLineCount,
      productionBootstrapLines,
      previewToken,
      requiresParentProductionRecovery: requiresParentRecovery,
      // The line projection is the canonical quantity source used by the
      // reconciliation itself. Do not make the dialog choose a different
      // answer from a possibly stale aggregate Order state.
      productionComplete,
      alreadyOperationallyComplete,
      // This is the sole eligibility projection for Close Job Override. It
      // deliberately uses the same canonical line quantities as the mutation,
      // rather than parent status badges that may contradict those quantities.
      canCloseJobOverride: !activeRepack && canCloseJobOverrideFromCanonicalObligations({
        canceled: isCanceledOrder(order),
        remainingProductionQuantity,
        remainingFulfillmentQuantity,
        activeNonRequiredProductionConflictCount: productionConflicts.length,
      }),
    };
  }

  /**
   * Reconciles historical work that was physically fulfilled before it was
   * entered into PrintersHero. This is intentionally distinct from shipment
   * and pickup actions: it creates no shipment, pickup ticket, handoff, or
   * customer notification, and it never invokes terminal billing automation.
   */
  async reconcileHistoricalFulfillment(orgId: string, input: {
    expectedPreviewToken?: string;
    orderId: string;
    actorUserId?: string | null;
    actorUserName?: string | null;
    reason: 'historical_backlog_cleanup' | 'completed_outside_printershero' | 'other';
    note?: string | null;
    sourceInvoiceId?: string | null;
  }) {
    const [order] = await this.dbInstance
      .select({
        id: orders.id,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
        fulfillmentStatus: orders.fulfillmentStatus,
        routingTarget: orders.routingTarget,
      })
      .from(orders)
      .where(and(eq(orders.organizationId, orgId), eq(orders.id, input.orderId)))
      .limit(1);

    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
    if (isCanceledOrder(order)) throw new FulfillmentHttpError(409, 'Cancelled orders cannot be reconciled', 'ORDER_CANCELLED');

    // The projection is authoritative even when a legacy parent status says
    // delivered. That lets an explicit Close Job Override repair the exact
    // historical contradiction it was created for, without treating a parent
    // badge as physical fulfillment evidence.
    const eligibleLines = (await this.dashboardRepo.listLineEligibility(orgId, { orderIds: [input.orderId] }))
      .filter((line) => line.projection.requiresFulfillment);
    const incompleteProduction = eligibleLines.find((line) =>
      line.projection.productionCompleteQuantity < line.projection.orderedQuantity,
    );
    if (incompleteProduction) {
      throw new FulfillmentHttpError(409, 'Every physical line must be production-complete before historical fulfillment can be reconciled.', 'PRODUCTION_NOT_COMPLETE');
    }

    const remainingFulfillmentQuantity = eligibleLines.reduce((total, line) => total + line.projection.remainingQuantity, 0);
    const reconciliationNote = [
      'Administrative historical fulfillment reconciliation.',
      input.note?.trim() || null,
    ].filter(Boolean).join(' ');

    const now = new Date();
    const reconciliation = await withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      await lockOrderProductionOverrideLines(tx, orgId, input.orderId);
      const [lockedOrder] = await tx
        .select({ state: orders.state, status: orders.status, canceledAt: orders.canceledAt, fulfillmentStatus: orders.fulfillmentStatus, routingTarget: orders.routingTarget })
        .from(orders)
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, input.orderId)))
        .for('update')
        .limit(1);
      if (!lockedOrder) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
      if (isCanceledOrder(lockedOrder)) throw new FulfillmentHttpError(409, 'Cancelled orders cannot be reconciled', 'ORDER_CANCELLED');
      if (input.expectedPreviewToken) {
        const current = await new FulfillmentService({ dbInstance: tx as unknown as typeof db })
          .getHistoricalFulfillmentReconciliationPreview(orgId, input.orderId);
        // A duplicate after confirmed closure is a safe readback; never append
        // another administrative allocation for the same physical obligation.
        const alreadyComplete = current.alreadyOperationallyComplete && current.productionComplete
          && current.activeProductionJobCount === 0 && ['closed', 'production_complete'].includes(String(lockedOrder.state))
          && String(lockedOrder.status) === OPERATIONALLY_COMPLETE_STATUS;
        if (!alreadyComplete && current.previewToken !== input.expectedPreviewToken) {
          throw new FulfillmentHttpError(409, 'Production or fulfillment changed after review. Refresh the live preview before retrying.', 'PRODUCTION_OVERRIDE_PREVIEW_STALE');
        }
      }
      const result = await this.dashboardRepo.reconcileAdministrativeFulfillment(orgId, {
        orderId: input.orderId,
        actorUserId: input.actorUserId,
        reason: input.reason,
        note: input.note,
        sourceInvoiceId: input.sourceInvoiceId,
      }, tx as any);
      if (!result.ok) throw new FulfillmentHttpError(409, result.message, result.code);
      if (result.remainingQuantity !== 0) {
        throw new FulfillmentHttpError(409, 'Administrative fulfillment did not reconcile every remaining operational obligation.', 'FULFILLMENT_RECONCILIATION_INCOMPLETE');
      }
      const parentComplete = lockedOrder.state === 'closed' || (
        lockedOrder.state === 'production_complete' && lockedOrder.status === OPERATIONALLY_COMPLETE_STATUS
        && lockedOrder.routingTarget == null && lockedOrder.fulfillmentStatus === 'delivered'
      );
      // Recheck under the parent/line locks: concurrent retries must not append
      // another event or audit after the first transaction consumes the work.
      if (result.allocations.length === 0 && !result.completedFulfillmentJobIds?.length && parentComplete) {
        await synchronizeCompletedProductionBulletInTransaction(tx, {
          organizationId: orgId, orderId: input.orderId, actorUserId: input.actorUserId,
          actorUserName: input.actorUserName, reason: 'Close Job Override completed the Order', source: 'close_job_override',
        });
        return { ...result, alreadyCompleted: true };
      }
      const safeActorUserId = await resolveExistingActorUserId(tx, input.actorUserId);
      await tx.update(orders).set({
        ...operationalCompletionOrderPatch(lockedOrder),
        fulfillmentStatus: 'delivered',
        routingTarget: null,
        updatedAt: now.toISOString(),
      }).where(and(eq(orders.organizationId, orgId), eq(orders.id, input.orderId)));
      await tx.insert(fulfillmentEvents).values({
        organizationId: orgId,
        actorUserId: safeActorUserId,
        entityType: 'ORDER',
        entityId: input.orderId,
        eventType: 'FULFILLMENT_HISTORICAL_RECONCILED',
        payloadJson: {
          source: 'administrative_historical_reconciliation',
          reason: input.reason,
          note: input.note?.trim() || null,
          sourceInvoiceId: input.sourceInvoiceId ?? null,
          remainingFulfillmentQuantity,
          administrativelyReconciledQuantity: result.administrativelyReconciledQuantity,
          physicallyFulfilledQuantity: result.physicallyFulfilledQuantity,
          allocations: result.allocations,
          completedFulfillmentJobIds: result.completedFulfillmentJobIds,
          reconciliationTimestamp: now.toISOString(),
          shipmentOrPickupEvidenceCreated: false,
          billingAutomationSuppressed: true,
        },
      } as any);
      await tx.insert(auditLogs).values({
        organizationId: orgId,
        userId: safeActorUserId,
        userName: input.actorUserName ?? null,
        actionType: 'ORDER_HISTORICAL_FULFILLMENT_RECONCILED',
        entityType: 'order',
        entityId: input.orderId,
        entityName: null,
        description: 'Historical fulfillment reconciled by administrative Close Job Override.',
        oldValues: {
          state: lockedOrder.state,
          status: lockedOrder.status,
          fulfillmentStatus: lockedOrder.fulfillmentStatus,
          routingTarget: lockedOrder.routingTarget,
        },
        newValues: {
          ...operationalCompletionOrderPatch(lockedOrder),
          fulfillmentStatus: 'delivered',
          routingTarget: null,
          reason: input.reason,
          note: input.note?.trim() || null,
          remainingFulfillmentQuantity,
          administrativelyReconciledQuantity: result.administrativelyReconciledQuantity,
          physicallyFulfilledQuantity: result.physicallyFulfilledQuantity,
          allocations: result.allocations,
          source: 'administrative_historical_reconciliation',
          sourceInvoiceId: input.sourceInvoiceId ?? null,
          shipmentOrPickupEvidenceCreated: false,
          billingAutomationSuppressed: true,
        },
      } as any);
      await synchronizeCompletedProductionBulletInTransaction(tx, {
        organizationId: orgId, orderId: input.orderId, actorUserId: input.actorUserId,
        actorUserName: input.actorUserName, reason: 'Close Job Override completed the Order', source: 'close_job_override',
      });
      stageFulfillmentQueue(orgId, input.orderId);
      if (!['shipped', 'delivered'].includes(String(lockedOrder.fulfillmentStatus ?? '').toLowerCase()))
        recordOperationalDependency({ organizationId: orgId, entityId: input.orderId,
          dependencies: ['invoices.ready'], origin: 'staff' });
      return { ...result, alreadyCompleted: false };
    }), { origin: 'staff' });

    await this.reconcileOrderAutoCloseAfterFulfillment(orgId, input.orderId, input.actorUserId, 'historical_fulfillment_reconciliation', {
      sourceInvoiceId: input.sourceInvoiceId ?? null,
    });
    return { ...reconciliation, remainingFulfillmentQuantity: reconciliation.remainingQuantity, previousRemainingFulfillmentQuantity: remainingFulfillmentQuantity, reconciliationNote };
  }

  private isOrderProductionComplete(order: {
    state: string | null;
    productionCompletedAt: string | null;
    completedProductionAt: string | null;
  }) {
    return order.state === 'production_complete' || !!order.productionCompletedAt || !!order.completedProductionAt;
  }

  async listQueue(orgId: string, filters: {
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
    return this.dashboardRepo.listFulfillmentQueue(orgId, filters);
  }

  async getOrderDetail(orgId: string, orderId: string, actorOrgRole?: string | null) {
    const detail = await this.dashboardRepo.getFulfillmentDetail(orgId, orderId);
    if (!detail) {
      throw new FulfillmentHttpError(404, 'Fulfillment row not found', 'NOT_FOUND');
    }
    return {
      ...detail,
      permissions: {
        canEditHistoryNotes: canEditFulfillmentHistoryNotes(actorOrgRole),
        canConfirmPhysicalReadiness: canEditFulfillmentHistoryNotes(actorOrgRole),
        canCompleteProductionOverride: hasAdminOrOwnerOperationalRole(actorOrgRole),
        canEditPickupDate: ['owner', 'admin'].includes(String(actorOrgRole || '').trim().toLowerCase()),
        canRevertStatus: canRevertFulfillmentStatus(actorOrgRole),
        revertPermission: FULFILLMENT_REVERT_STATUS_PERMISSION,
        canReverseTerminalFulfillment: ['owner', 'admin'].includes(String(actorOrgRole || '').trim().toLowerCase()),
      },
    };
  }

  async markOrderReady(orgId: string, orderId: string, actorUserId?: string | null, actorOrgRole?: string | null) {
    const result = await this.dashboardRepo.markOrderReady(orgId, orderId, actorUserId);
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }
    return this.getOrderDetail(orgId, orderId, actorOrgRole);
  }

  async markOrderReadyForPickup(orgId: string, orderId: string, payload: {
    stagingLocation?: string | null;
    pickupNotes?: string | null;
    contactName?: string | null;
    contactEmail?: string | null;
    contactPhone?: string | null;
  }, actorUserId?: string | null, actorUserRole?: string | null) {
    const ticket = await this.createOrGetPickupTicket(orgId, orderId, actorUserId);
    const pickupReadyResult = await this.markPickupReady(orgId, ticket.id, payload, actorUserId, actorUserRole);
    const detail = await this.getOrderDetail(orgId, orderId, actorUserRole);
    return { ...detail, billingAutomation: (pickupReadyResult as any).billingAutomation ?? null };
  }

  async unreadyOrder(orgId: string, orderId: string, reason: string, actorUserId?: string | null, actorOrgRole?: string | null) {
    if (!canRevertFulfillmentStatus(actorOrgRole)) {
      throw new FulfillmentHttpError(403, `Missing permission: ${FULFILLMENT_REVERT_STATUS_PERMISSION}`, 'FULFILLMENT_REVERT_FORBIDDEN');
    }
    const result = await this.dashboardRepo.unreadyOrder(orgId, orderId, reason, actorUserId);
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      if (result.code === 'TERMINAL_STATUS_REVERT_BLOCKED') throw new FulfillmentHttpError(409, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }
    return this.getOrderDetail(orgId, orderId, actorOrgRole);
  }

  async updateChecklistItem(orgId: string, orderId: string, lineItemId: string, payload: {
    checked: boolean;
    fulfilledQuantity?: number;
    notes?: string | null;
  }, actorUserId?: string | null) {
    const result = await this.dashboardRepo.updateChecklistItem(orgId, orderId, lineItemId, payload, actorUserId);
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }
    return this.getOrderDetail(orgId, orderId);
  }

  async adjustReadyQuantities(orgId: string, orderId: string, payload: {
    items: Array<{ orderLineItemId: string; quantityDelta: number }>;
    reason: string;
    clientRequestId?: string;
    requireProductionComplete?: boolean;
    expectedReadyByLine?: Record<string, number>;
    stockConfirmation?: boolean;
  }, actorUserId?: string | null, actorOrgRole?: string | null) {
    if (!actorUserId || !canEditFulfillmentHistoryNotes(actorOrgRole)) throw new FulfillmentHttpError(403,
      'Only authorized fulfillment operators may confirm or correct physical readiness.', 'READY_PERMISSION_DENIED');
    const result = payload.clientRequestId || payload.requireProductionComplete || payload.expectedReadyByLine || payload.stockConfirmation
      ? await this.dashboardRepo.adjustReadyQuantities(orgId, orderId, payload.items, actorUserId, payload.reason,
        { clientRequestId: payload.clientRequestId, requireProductionComplete: payload.requireProductionComplete,
          expectedReadyByLine: payload.expectedReadyByLine, stockConfirmation: payload.stockConfirmation })
      : await this.dashboardRepo.adjustReadyQuantities(orgId, orderId, payload.items, actorUserId, payload.reason);
    if (!result.ok) {
      const status = result.code === 'NOT_FOUND' ? 404 : 409;
      throw new FulfillmentHttpError(status, result.message, result.code);
    }

    // Legacy readiness records remain available for compatibility, but changing
    // them is no longer a physical-fulfillment or customer-notification action.
    return this.getOrderDetail(orgId, orderId);
  }

  async previewReadiness(orgId: string, orderId: string, payload: Parameters<FulfillmentService['adjustReadyQuantities']>[2], actorId: string) {
    const result = await this.dashboardRepo.adjustReadyQuantitiesInTransaction(this.dbInstance as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0], orgId,
      orderId, payload.items, actorId, payload.reason, undefined, payload, true);
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 409, result.message, result.code);
    return { orderId, reason: payload.reason, adjustments: result.adjustments ?? [], replayed: !!result.replayed };
  }

  async updatePickupHistoryNote(orgId: string, orderId: string, handoffId: string, note: string, actorUserId?: string | null, actorOrgRole?: string | null) {
    if (!canEditFulfillmentHistoryNotes(actorOrgRole)) {
      throw new FulfillmentHttpError(403, 'Fulfillment note edit permission is required', 'FULFILLMENT_NOTE_FORBIDDEN');
    }
    const parsed = fulfillmentHistoryNoteSchema.parse({ note });
    const result = await this.dashboardRepo.updatePickupHistoryNote(orgId, orderId, handoffId, parsed.note, actorUserId);
    if (!result.ok) throw new FulfillmentHttpError(404, result.message, result.code);
    return { pickupHandoffId: handoffId };
  }

  async updatePickupDetails(orgId: string, orderId: string, handoffId: string, payload: { effectivePickupDate?: string; note?: string }, actorUserId?: string | null, actorOrgRole?: string | null) {
    if (payload.effectivePickupDate !== undefined && !['owner', 'admin'].includes(String(actorOrgRole || '').trim().toLowerCase())) {
      throw new FulfillmentHttpError(403, 'Owner or Admin authority is required to adjust a recorded pickup date.', 'PICKUP_DATE_EDIT_FORBIDDEN');
    }
    if (payload.note !== undefined && !canEditFulfillmentHistoryNotes(actorOrgRole)) {
      throw new FulfillmentHttpError(403, 'Fulfillment note edit permission is required', 'FULFILLMENT_NOTE_FORBIDDEN');
    }
    const result = await this.dashboardRepo.updatePickupDetails(orgId, orderId, handoffId, payload, actorUserId);
    if (!result.ok) throw new FulfillmentHttpError(404, result.message, result.code);
    return { pickupHandoffId: handoffId };
  }

  async addOrderNote(orgId: string, orderId: string, note: string, actorUserId?: string | null) {
    const result = await this.dashboardRepo.addOrderNote(orgId, orderId, note, actorUserId);
    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }
    // The append is successful even if unrelated artwork/workspace hydration
    // is unavailable. Clients refresh the workspace independently.
    return { orderId };
  }

  async reopenAdministrativeFulfillment(orgId: string, orderId: string, rawInput: unknown, actorUserId?: string | null, actorOrgRole?: string | null) {
    if (!['owner', 'admin'].includes(String(actorOrgRole || '').trim().toLowerCase())) {
      throw new FulfillmentHttpError(403, 'Owner or Admin authority is required.', 'FULFILLMENT_TERMINAL_REVERSAL_FORBIDDEN');
    }
    const input = administrativeReopenSchema.parse(rawInput);
    return withOperationalEventScope(() => this.dbInstance.transaction(async tx => {
      const [order] = await tx.select().from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).for('update').limit(1);
      if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
      await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} INNER JOIN ${orders} ON ${orders.id} = ${orderLineItems.orderId} WHERE ${orders.organizationId} = ${orgId} AND ${orderLineItems.orderId} = ${orderId} ORDER BY ${orderLineItems.id} FOR UPDATE OF ${orderLineItems}`);
      const events = await tx.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.organizationId, orgId), eq(fulfillmentEvents.entityType, 'ORDER'), eq(fulfillmentEvents.entityId, orderId), eq(fulfillmentEvents.eventType, ADMINISTRATIVE_FULFILLMENT_REOPENED)));
      const replay = events.find(event => (event.payloadJson as any)?.clientRequestId === input.clientRequestId);
      if (replay) {
        if (JSON.stringify((replay.payloadJson as any)?.request) !== JSON.stringify(input)) throw new FulfillmentHttpError(409, 'Correction request identity was already used.', 'STALE_FULFILLMENT_CORRECTION');
        return { orderId, replayed: true };
      }
      const repository = new FulfillmentDashboardRepo(tx as any);
      await repository.assertNoActiveProduction(orgId, orderId, tx as any);
      const preview = await repository.getAdministrativeCorrectionPreview(orgId, orderId);
      try { validateAdministrativeReopen(preview, input); }
      catch (error) { throw new FulfillmentHttpError(409, (error as Error).message, 'STALE_FULFILLMENT_CORRECTION'); }
      const safeActor = await resolveExistingActorUserId(tx, actorUserId);
      await tx.insert(fulfillmentEvents).values({ organizationId: orgId, entityType: 'ORDER', entityId: orderId,
        actorUserId: safeActor, eventType: ADMINISTRATIVE_FULFILLMENT_REOPENED,
        payloadJson: { mode: preview.mode, reason: input.reason, clientRequestId: input.clientRequestId, request: input,
          intendedFulfillmentMethod: preview.method, before: preview.lines, items: input.items, source: 'staff_correction' },
      });
      const [ticket] = await tx.select({ id: pickupTickets.id }).from(pickupTickets)
        .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId))).limit(1);
      // Reuse the canonical reopening policy inside the same transaction as
      // the event, so quantities and parent state cannot commit separately.
      const service = new FulfillmentService({ dbInstance: tx as any, dashboardRepo: repository });
      await service.reconcileOrderAfterTerminalReversal(orgId, orderId, safeActor, input.reason,
        preview.method === 'pickup' ? 'PICKUP_HANDOFF' : 'SHIPMENT', ticket?.id ?? null, true);
      stageFulfillmentQueue(orgId, orderId);
      return { orderId, replayed: false };
    }), { origin: 'staff' });
  }

  private async requireChecklistComplete(orgId: string, orderId: string, target: 'ready_for_pickup' | 'shipped') {
    const result = await this.dashboardRepo.assertOrderChecklistComplete(orgId, orderId);
    if (!result.ok) {
      const count = result.summary?.unchecked ?? 0;
      const message = target === 'shipped'
        ? `${count} item${count === 1 ? '' : 's'} still require fulfillment verification.`
        : 'Verify all fulfillment checklist items before marking ready for pickup.';
      throw new FulfillmentHttpError(409, message, result.code);
    }
    return result.summary;
  }

  private async validateCombinedShipmentEligibility(orgId: string, orderIds: string[]) {
    if (orderIds.length === 0) {
      throw new FulfillmentHttpError(400, 'At least one order is required', 'EMPTY_ORDER_IDS');
    }

    const uniqueOrderIds = Array.from(new Set(orderIds));
    const ordersForValidation = await this.dashboardRepo.getOrdersForCombinedShipmentValidation(orgId, uniqueOrderIds);

    if (ordersForValidation.length !== uniqueOrderIds.length) {
      throw new FulfillmentHttpError(404, 'One or more orders were not found', 'ORDER_NOT_FOUND');
    }

    const lineEligibility = await this.dashboardRepo.listLineEligibility(orgId, { orderIds: uniqueOrderIds });
    const remainingQuantityByOrderId = new Map<string, number>();
    const physicalLineCountByOrderId = new Map<string, number>();
    for (const line of lineEligibility) {
      if (!line.projection.requiresFulfillment) continue;
      physicalLineCountByOrderId.set(line.orderId, (physicalLineCountByOrderId.get(line.orderId) ?? 0) + 1);
      remainingQuantityByOrderId.set(line.orderId, (remainingQuantityByOrderId.get(line.orderId) ?? 0) + line.projection.remainingQuantity);
    }

    for (const order of ordersForValidation) {
      if (isCanceledOrder(order)) {
        throw new FulfillmentHttpError(400, `Order ${order.id} is cancelled and not ship-eligible`, 'ORDER_NOT_SHIP_ELIGIBLE');
      }

      if (order.shippingMethod === 'pickup') {
        throw new FulfillmentHttpError(400, 'Cannot combine pickup and shipping orders', 'MIXED_FULFILLMENT_TYPES');
      }

      const lineItemCount = physicalLineCountByOrderId.get(order.id) || 0;
      if (lineItemCount <= 0) {
        throw new FulfillmentHttpError(400, `Order ${order.id} has no shippable line items`, 'ORDER_NOT_SHIP_ELIGIBLE');
      }
      if ((remainingQuantityByOrderId.get(order.id) ?? 0) <= 0) {
        throw new FulfillmentHttpError(409, `Order ${order.id} has no remaining quantity to ship`, 'NO_REMAINING_QUANTITY');
      }
    }

    return { ordersForValidation, lineEligibility };
  }

  async previewAdministrativeReopen(orgId:string,orderId:string,rawInput:unknown) {
    const input = administrativeReopenSchema.parse(rawInput);
    await this.dashboardRepo.assertNoActiveProduction(orgId,orderId,this.dbInstance);
    const preview = await this.dashboardRepo.getAdministrativeCorrectionPreview(orgId,orderId);
    try { validateAdministrativeReopen(preview,input); } catch (error) { throw new FulfillmentHttpError(409,(error as Error).message,'STALE_FULFILLMENT_CORRECTION'); }
    return {orderId,...preview,request:input};
  }

  async previewVoidDraft(orgId:string,shipmentId:string) {
    const draft = await this.shipmentRepo.lockDraftShipment(orgId,shipmentId,this.dbInstance,false,false);
    const saved = await this.shipmentRepo.getShipmentById(orgId,shipmentId);
    if (!saved || saved.repackSourceId) throw new FulfillmentHttpError(409,'Reopened shipping quantities must remain in the replacement draft.','REPACK_DRAFT_REQUIRED');
    return {shipmentId, revision:draft.updatedAt.toISOString(), releasedAllocations:saved.items.map(i=>({orderId:i.orderId,lineId:i.orderLineItemId,quantity:i.quantity,packageId:i.packageId})).sort((a,b)=>`${a.lineId}:${a.packageId}`.localeCompare(`${b.lineId}:${b.packageId}`))};
  }

  private async shipmentDraftTargets(orgId: string, payload: {
    scope: 'SINGLE_ORDER' | 'MULTI_ORDER';
    orderIds: string[];
    primaryOrderId?: string;
  }) {
    const normalizedOrderIds = Array.from(new Set(payload.orderIds));

    if (payload.scope === 'SINGLE_ORDER' && normalizedOrderIds.length !== 1) {
      throw new FulfillmentHttpError(400, 'SINGLE_ORDER scope requires exactly one orderId', 'INVALID_SCOPE');
    }

    const eligible = await this.validateCombinedShipmentEligibility(orgId, normalizedOrderIds);

    const primaryOrderId = payload.primaryOrderId || normalizedOrderIds[0];
    if (!normalizedOrderIds.includes(primaryOrderId)) {
      throw new FulfillmentHttpError(400, 'primaryOrderId must be included in orderIds', 'INVALID_PRIMARY_ORDER');
    }
    return { ...eligible, normalizedOrderIds, primaryOrderId };
  }

  async previewShipmentDraft(orgId: string, payload: { scope: 'SINGLE_ORDER' | 'MULTI_ORDER'; orderIds: string[]; primaryOrderId?: string }) {
    const { normalizedOrderIds, primaryOrderId, ordersForValidation, lineEligibility } = await this.shipmentDraftTargets(orgId, payload);
    const reserved = await this.shipmentRepo.listDraftReservationQuantities(orgId, lineEligibility.map(line => line.id));
    const carrier = inheritedShipmentCarrier(ordersForValidation.map(order => effectiveOrderFulfillmentMethod(order.shippingMethod) === 'ship' ? order.carrier : null));
    return { scope: payload.scope, primaryOrderId, orderIds: normalizedOrderIds, initialPackages: 1, ...carrier,
      shippingContext: await resolveShipmentShippingContext(orgId, normalizedOrderIds, this.dbInstance),
      allocations: remainingPackageAllocations(lineEligibility, reserved) };
  }

  async createShipment(orgId: string, payload: {
    scope: 'SINGLE_ORDER' | 'MULTI_ORDER'; orderIds: string[]; primaryOrderId?: string; actorUserId?: string | null; allocateReady?: boolean;
  }) {
    const { normalizedOrderIds, primaryOrderId } = await this.shipmentDraftTargets(orgId, payload);

    const allocateReady = payload.allocateReady || await this.getPackingMode(orgId) === 'simple_verified_packing';
    const shipment = await this.dbInstance.transaction(async transaction => {
      const tx = transaction as unknown as typeof db;
      const created = await this.shipmentRepo.createDraftShipment(orgId, {
        scope: payload.scope, orderIds: normalizedOrderIds, primaryOrderId, createdByUserId: payload.actorUserId,
        autoInitializeAllocations: allocateReady,
      }, tx);
      if (allocateReady) {
        const box = await this.shipmentRepo.createShipmentPackage(orgId, created.id, {}, tx);
        await this.shipmentRepo.allocateRemainingToPackage(orgId, created.id, box.id, tx);
      }
      return created;
    });
    return await this.shipmentRepo.getShipmentById(orgId, shipment.id) ?? shipment;
  }

  async getCurrentOrderDestination(orgId: string, shipmentId: string) {
    const shipment = await this.shipmentRepo.getShipmentById(orgId, shipmentId);
    if (!shipment) throw new FulfillmentHttpError(404, 'Shipment not found.', 'NOT_FOUND');
    if (shipment.status !== 'DRAFT') throw new FulfillmentHttpError(409, 'Only a DRAFT shipment can use a newer Order address.', 'INVALID_STATE');
    if (shipment.orders.length !== 1) throw new FulfillmentHttpError(409, 'Combined shipments require their own reviewed destination; use separate shipments to change one Order.', 'COMBINED_SHIPMENT');
    const orderId = shipment.orders[0].orderId;
    const current = await resolveShipmentShippingContext(orgId, [orderId], this.dbInstance);
    return { orderId, destination: current.destination };
  }

  async getShipment(orgId: string, shipmentId: string) {
    const shipment = await this.shipmentRepo.getShipmentById(orgId, shipmentId);
    if (!shipment) return null;
    const shippingContext = shipment.shippingContext ?? (shipment.status === 'DRAFT'
      ? await resolveShipmentShippingContext(orgId, shipment.orders.map(order => order.orderId), this.dbInstance) : null);
    const orderingCustomer = shipment.status === 'DRAFT'
      ? await resolveOrderingCustomerSender(orgId, shipment.orders.map(order => order.orderId), this.dbInstance) : null;
    const lines = await this.dashboardRepo.listLineEligibility(orgId, {
      orderIds: shipment.orders.map(order => order.orderId),
    });
    const otherDrafts = await this.shipmentRepo.listDraftReservationQuantities(orgId, lines.map(line => line.id), shipmentId);
    const thisDraft = new Map<string, number>();
    if (shipment.status === 'DRAFT') for (const item of shipment.items)
      thisDraft.set(item.orderLineItemId, (thisDraft.get(item.orderLineItemId) ?? 0) + item.quantity);
    const lineAvailability = lines.map(line => ({ orderLineItemId: line.id,
      orderedQuantity: line.projection.orderedQuantity,
      readyQuantity: line.projection.readyWaitingQuantity,
      stock: line.stock && { status: line.stock.status, availableQuantity: line.stock.availableQuantity },
      shippedQuantity: line.projection.shippedQuantity,
      remainingQuantity: line.projection.remainingQuantity,
      reservedHere: thisDraft.get(line.id) ?? 0,
      reservedElsewhere: otherDrafts.get(line.id) ?? 0 }));
    const [tracking, reversal] = await Promise.all([
      loadShipmentTrackingSources(orgId, [shipmentId], this.dbInstance),
      shipment.repackSourceId || (shipment.status === 'VOIDED' && shipment.shippedAt)
        ? readRepackLink(this.dbInstance, orgId, shipmentId) : Promise.resolve(null),
    ]);
    const canInitializeAllocations = shipment.status === 'DRAFT' && shipment.items.length === 0 &&
      shipment.packages.length === 1 && !shipment.repackSourceId &&
      Boolean(await this.shipmentRepo.getPendingInitialPackage(orgId, shipmentId));
    return { ...shipment, shippingContext, orderingCustomer, lineAvailability, trackingPackages: tracking[0]?.trackingPackages ?? [], reversal,
      canInitializeAllocations, packingMode: await this.getPackingMode(orgId), boxCount: shipment.packages.length };
  }

  async savePackageTracking(orgId: string, shipmentId: string, input: {
    expectedUpdatedAt: string; clientRequestId: string; packages: ManualPackageTracking[]; actorUserId: string;
  }) {
    await this.shipmentRepo.saveDraftShipment(orgId, shipmentId, {
      patch: {}, packageTracking: input.packages, actorUserId: input.actorUserId,
      expectedUpdatedAt: input.expectedUpdatedAt, clientRequestId: input.clientRequestId,
    });
    return this.getShipment(orgId, shipmentId);
  }

  async getShipmentDocument(orgId: string, shipmentId: string, documentType: ShippingDocumentType, packageId?: string) {
    if (packageId && documentType !== 'package_ticket') throw new FulfillmentHttpError(400, 'Package selection is supported only for package tickets.', 'INVALID_PACKAGE');
    const source = await getShippingDocumentSource(orgId, shipmentId, this.dbInstance);
    if (packageId && !source.packages.some(pkg => pkg.id === packageId)) throw new FulfillmentHttpError(404, 'Package not found in this shipment.', 'PACKAGE_NOT_FOUND');
    return source;
  }

  async patchShipment(orgId: string, shipmentId: string, payload: {
    expectedUpdatedAt?: string;
    clientRequestId?: string;
    initializeAllocations?: true;
    shippingContext?: ShipmentShippingContext;
    carrier?: string | null;
    serviceLevel?: string | null;
    trackingNumber?: string | null;
    shipDate?: string | null;
    boxCount?: number | null;
    weight?: number | null;
    dims?: {
      length?: number | null;
      width?: number | null;
      height?: number | null;
    };
    internalNotes?: string | null;
    shipmentItems?: Array<{
      orderId: string;
      orderLineItemId: string;
      quantity: number;
      packageId?: string | null;
    }>;
    packages?: Array<{
      id: string;
      upsPackagingType?: '02' | '21';
      weightLbs?: number | null;
      dims?: { length?: number | null; width?: number | null; height?: number | null };
      notes?: string | null;
    }>;
    actorUserId?: string | null;
  }) {
    if (payload.initializeAllocations &&
      (!payload.expectedUpdatedAt || !payload.clientRequestId || payload.shipmentItems !== undefined)) {
      throw new FulfillmentHttpError(400, 'Initial allocation requires a draft revision and request ID. Save manual quantities separately.', 'VALIDATION_ERROR');
    }
    const existing = await this.shipmentRepo.getShipmentById(orgId, shipmentId);
    if (!existing) {
      throw new FulfillmentHttpError(404, 'Shipment not found', 'NOT_FOUND');
    }
    if (existing.status !== 'DRAFT') {
      throw new FulfillmentHttpError(400, 'Only DRAFT shipments are editable', 'INVALID_STATE');
    }

    let parsedShipDate: Date | null | undefined;
    try {
      parsedShipDate = payload.shipDate === undefined ? undefined : shipmentDateValue(payload.shipDate);
    }
    catch (error: any) { throw new FulfillmentHttpError(400, error.message, 'SHIP_DATE_INVALID'); }

    if (payload.shippingContext !== undefined) validateShipmentShippingContext(payload.shippingContext, existing.orders.map(order => order.orderId));
    return this.shipmentRepo.saveDraftShipment(orgId, shipmentId, { initializeAllocations: payload.initializeAllocations, patch: {
      carrier: payload.carrier,
      serviceLevel: payload.serviceLevel,
      trackingNumber: payload.trackingNumber,
      shipDate: parsedShipDate,
      boxCount: payload.boxCount,
      weightLbs: payload.weight,
      dimLengthIn: payload.dims?.length,
      dimWidthIn: payload.dims?.width,
      dimHeightIn: payload.dims?.height,
      internalNotes: payload.internalNotes,
      shippingContext: payload.shippingContext,
    },
      packages: payload.packages?.map((item) => ({
        id: item.id,
        upsPackagingType: item.upsPackagingType,
        weightLbs: item.weightLbs,
        dimLengthIn: item.dims?.length,
        dimWidthIn: item.dims?.width,
        dimHeightIn: item.dims?.height,
        notes: item.notes,
      })),
      items: payload.shipmentItems,
      actorUserId: payload.actorUserId,
      expectedUpdatedAt: payload.expectedUpdatedAt,
      clientRequestId: payload.clientRequestId,
    });
  }

  /** Order shippingMethod is the current fulfillment intent. Historical draft
   * execution records remain auditable, but terminal fulfillment cannot be
   * silently reclassified between Ship and Pickup. */
  async assertFulfillmentMethodChangeAllowed(orgId: string, orderId: string, nextShippingMethod: string | null | undefined) {
    const [order] = await this.dbInstance.select({
      id: orders.id,
      shippingMethod: orders.shippingMethod,
      fulfillmentStatus: orders.fulfillmentStatus,
    }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).limit(1);
    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
    const currentMethod = effectiveOrderFulfillmentMethod(order.shippingMethod);
    const targetMethod = effectiveOrderFulfillmentMethod(nextShippingMethod);
    if (currentMethod === targetMethod) return;
    const [activeDraft] = await this.dbInstance.select({ id: shipments.id }).from(shipmentOrders)
      .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
      .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.orderId, orderId),
        eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT'))).limit(1);
    if (activeDraft) throw new FulfillmentHttpError(409,
      'An active DRAFT shipment exists. Use Change Fulfillment Method in Fulfillment to void it safely.',
      'ACTIVE_DRAFT_SHIPMENT');

    // Raw shipment and handoff rows are immutable audit evidence. Their
    // *net* terminal quantity, not their mere existence, determines whether
    // the fulfillment-method transition remains unsafe after a correction.
    const lines = await this.dashboardRepo.listLineEligibility(orgId, { orderIds: [orderId] });
    const hasNetTerminalFulfillment = lines.some((line) => line.projection.requiresFulfillment && line.projection.fulfilledQuantity > 0);
    if (hasNetTerminalFulfillment || ['shipped', 'delivered'].includes(String(order.fulfillmentStatus || '').toLowerCase())) {
      throw new FulfillmentHttpError(409, 'Completed fulfillment cannot be changed from this Order edit. Use the supported fulfillment correction workflow.', 'FULFILLMENT_METHOD_TERMINAL');
    }
  }

  /** Void single-order drafts and update the Order in one committed transaction. */
  async changeFulfillmentMethod(orgId: string, orderId: string, targetMethod: CanonicalOrderFulfillmentMethod, actorUserId: string, previewOnly = false) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      await tx.execute(sql`select id from ${orders} where ${orders.organizationId} = ${orgId} and ${orders.id} = ${orderId} for update`);
      const [order] = await tx.select().from(orders)
        .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).limit(1);
      if (!order) throw new FulfillmentHttpError(404, 'Order not found.', 'NOT_FOUND');
      const draftRows = await tx.select({ id: shipments.id }).from(shipmentOrders)
        .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
        .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.orderId, orderId),
          eq(shipments.organizationId, orgId), eq(shipments.status, 'DRAFT')));
      const draftShipments = [];
      for (const draft of draftRows) {
        await tx.execute(sql`select id from ${shipments} where ${shipments.organizationId} = ${orgId} and ${shipments.id} = ${draft.id} for update`);
        const links = await tx.select({ id: shipmentOrders.id }).from(shipmentOrders)
          .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.shipmentId, draft.id)));
        draftShipments.push({ id: draft.id, orderCount: links.length });
      }
      const dashboard = new FulfillmentDashboardRepo(tx as unknown as typeof db);
      const pickupToShipping = effectiveOrderFulfillmentMethod(order.shippingMethod) === 'pickup' && targetMethod === 'ship';
      const [ticket] = await tx.select().from(pickupTickets)
        .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.orderId, orderId))).for('update').limit(1);
      await tx.select({ id: orderLineItems.id }).from(orderLineItems)
        .where(eq(orderLineItems.orderId, orderId)).orderBy(orderLineItems.id).for('update');
      const lines = await dashboard.listLineEligibility(orgId, { orderIds: [orderId] });
      const administrative = pickupToShipping ? administrativeCorrectionPreview(order, lines) : null;
      const undoAdministrative = administrative?.mode === 'administrative' && !administrative.blockedReason;
      const [legacyShipment] = undoAdministrative ? await tx.select({ id: shipments.id }).from(shipments)
        .where(and(eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'),
          or(eq(shipments.orderId, orderId), eq(shipments.primaryOrderId, orderId),
            sql`exists (select 1 from ${shipmentOrders} where ${shipmentOrders.organizationId} = ${orgId}
              and ${shipmentOrders.shipmentId} = ${shipments.id} and ${shipmentOrders.orderId} = ${orderId})`),
          sql`not exists (select 1 from ${shipmentItems} where ${shipmentItems.organizationId} = ${orgId}
            and ${shipmentItems.shipmentId} = ${shipments.id} and ${shipmentItems.quantity} > 0)`,
        )).limit(1) : [];
      const plan = planFulfillmentMethodChange({
        currentMethod: order.shippingMethod, targetMethod, shippingCents: order.shippingCents,
        draftShipments, hasNetTerminalQuantity: lines.some(line => line.projection.fulfilledQuantity > 0) ||
          ticket?.status === 'PICKED_UP' || !!ticket?.pickedUpAt || !!legacyShipment,
        fulfillmentStatus: order.fulfillmentStatus, canceled: isCanceledOrder(order),
        pickupReady: ticket?.status === 'READY_FOR_PICKUP',
        administrativePickupToShipping: undoAdministrative,
      });
      if (!plan.allowed) throw new FulfillmentHttpError(409, plan.message, plan.code);
      if (previewOnly) return {orderId,fulfillmentMethod:targetMethod,shippingCents:plan.shippingCents,voidedDraftIds:plan.draftIdsToVoid.slice().sort(),details:{orderId,previousMethod:order.shippingMethod,targetMethod,previousShippingCents:order.shippingCents,shippingCents:plan.shippingCents,
        drafts:await Promise.all(plan.draftIdsToVoid.slice().sort().map(draftId=>this.previewVoidDraft(orgId,draftId))),ticketStatus:ticket?.status ?? null,administrative:administrative ?? null,orderState:order.state,orderStatus:order.status}};
      if (plan.unchanged) return { orderId, fulfillmentMethod: targetMethod, voidedDraftIds: [] as string[], shippingCents: plan.shippingCents };
      for (const draftId of plan.draftIdsToVoid) {
        const result = await new ShipmentRepo(tx as any).voidShipment(orgId, draftId, actorUserId, tx as any);
        if (!result.ok) throw new FulfillmentHttpError(409, result.message, result.code);
      }
      const updated = await canonicalOrderOperations.updateFulfillmentMethodInTransaction(tx, {
        organizationId: orgId, orderId, actorUserId, method: targetMethod,
        ...(plan.shippingChargeChanged ? { shippingCents: plan.shippingCents } : {}),
      });
      if (pickupToShipping && ticket?.status === 'READY_FOR_PICKUP') {
        await tx.update(pickupTickets).set({ status: 'DRAFT', readyAt: null, updatedAt: new Date() })
          .where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.id, ticket.id)));
      }
      const reopenCompleted = pickupToShipping && (undoAdministrative || order.status === OPERATIONALLY_COMPLETE_STATUS || order.state === 'closed');
      if (reopenCompleted) {
        if (undoAdministrative) {
          await tx.insert(fulfillmentEvents).values({
            organizationId: orgId, actorUserId, entityType: 'ORDER', entityId: orderId,
            eventType: ADMINISTRATIVE_FULFILLMENT_REOPENED,
            payloadJson: { mode: 'administrative', source: 'fulfillment_method_change', intendedFulfillmentMethod: 'ship',
              before: administrative.lines,
              items: administrative.lines.filter(line => line.administrativelyResolvedQuantity > 0).map(line => ({
                orderLineItemId: line.orderLineItemId, quantity: line.administrativelyResolvedQuantity,
              })) },
          });
        }
        const reopened = await dashboard.listLineEligibility(orgId, { orderIds: [orderId] });
        const ready = reopened.flatMap(({ id, projection }) => {
          const quantityDelta = Math.min(projection.remainingQuantity, projection.productionCompleteQuantity) - projection.readyWaitingQuantity;
          return projection.productionRequired && quantityDelta > 0 ? [{ orderLineItemId: id, quantityDelta }] : [];
        });
        const reason = 'Changed the unfulfilled order from Pickup to Shipping.';
        if (ready.length) {
          const result = await dashboard.adjustReadyQuantitiesInTransaction(tx, orgId, orderId, ready, actorUserId, reason,
            'fulfillment_method_change', { requireProductionComplete: true });
          if (!result.ok) throw new FulfillmentHttpError(409, result.message, result.code);
        }
        await new FulfillmentService({ dbInstance: tx as unknown as typeof db, dashboardRepo: dashboard })
          .reconcileOrderAfterTerminalReversal(orgId, orderId, actorUserId, reason, 'SHIPMENT', null, true);
      } else if (pickupToShipping && ticket?.status === 'READY_FOR_PICKUP') {
        await tx.update(orders).set({ fulfillmentStatus: 'pending', updatedAt: new Date().toISOString() })
          .where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
        if (['shipped', 'delivered'].includes(String(order.fulfillmentStatus ?? '').toLowerCase()))
          recordOperationalDependency({ organizationId: orgId, entityId: orderId,
            dependencies: ['invoices.ready'], origin: 'staff' });
      }
      stageFulfillmentQueue(orgId, orderId);
      return { orderId, fulfillmentMethod: effectiveOrderFulfillmentMethod(updated.shippingMethod),
        voidedDraftIds: plan.draftIdsToVoid, shippingCents: updated.shippingCents };
    }), { origin: 'staff' });
  }
  private async getVerificationPolicy(orgId: string): Promise<FulfillmentVerificationPolicy> {
    const [organization] = await this.dbInstance.select({ settings: organizations.settings })
      .from(organizations).where(eq(organizations.id, orgId)).limit(1);
    return fulfillmentVerificationPolicyFromSettings(organization?.settings);
  }

  private async getPackingMode(orgId: string): Promise<FulfillmentPackingMode> {
    const [organization] = await this.dbInstance.select({ settings: organizations.settings })
      .from(organizations).where(eq(organizations.id, orgId)).limit(1);
    return fulfillmentPackingModeFromSettings(organization?.settings);
  }

  private async assertExplicitAllocationsEligible(orgId: string, items: Array<{ orderId: string; orderLineItemId: string; quantity: number }>) {
    const lineItemIds = Array.from(new Set(items.map((item) => item.orderLineItemId)));
    if (!lineItemIds.length) return;
    const lines = await this.dashboardRepo.listLineEligibility(orgId, { lineItemIds });
    const byId = new Map(lines.map((line) => [line.id, line]));
    const quantityByLine = new Map<string, number>();
    for (const item of items) quantityByLine.set(item.orderLineItemId, (quantityByLine.get(item.orderLineItemId) ?? 0) + Number(item.quantity));
    for (const [lineItemId, quantity] of Array.from(quantityByLine)) {
      const line = byId.get(lineItemId);
      if (!line || line.orderId !== items.find((item) => item.orderLineItemId === lineItemId)?.orderId || !line.projection.requiresFulfillment) {
        throw new FulfillmentHttpError(409, 'Shipment quantities require a physical fulfillment line item.', 'LINE_NOT_FULFILLABLE');
      }
      const allowed = line.projection.remainingQuantity;
      if (quantity > allowed) throw new FulfillmentHttpError(409, 'Shipment quantity exceeds the remaining order quantity for a line item.', 'QTY_EXCEEDS_ORDER');
    }
  }

  /** Packing is eligible to satisfy verification only after the existing
   * production-complete fulfillment gate has been rechecked. */
  private async syncSimplePackedQuantities(orgId: string, shipmentId: string, actorUserId?: string | null, previousLineItemIds: string[] = []) {
    const current = await this.shipmentRepo.getShipmentById(orgId, shipmentId);
    const lineItemIds = Array.from(new Set([...(current?.items ?? []).map((item: any) => item.orderLineItemId), ...previousLineItemIds]));
    if (!lineItemIds.length) return;
    const rows = await this.dbInstance.select({
      lineItemId: shipmentItems.orderLineItemId, quantity: sql<number>`COALESCE(SUM(${shipmentItems.quantity}), 0)::int`,
      ordered: orderLineItems.quantity, orderId: orderLineItems.orderId, state: orders.state, status: orders.status,
      canceledAt: orders.canceledAt, routingTarget: orders.routingTarget,
    }).from(shipmentItems).innerJoin(shipments, eq(shipments.id, shipmentItems.shipmentId))
      .innerJoin(orderLineItems, eq(orderLineItems.id, shipmentItems.orderLineItemId)).innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .where(and(eq(shipmentItems.organizationId, orgId), eq(orders.organizationId, orgId), inArray(shipmentItems.orderLineItemId, lineItemIds), ne(shipments.status, 'VOIDED')))
      .groupBy(shipmentItems.orderLineItemId, orderLineItems.quantity, orderLineItems.orderId, orders.state, orders.status, orders.canceledAt, orders.routingTarget);
    const allLines = await this.dbInstance.select({ lineItemId: orderLineItems.id, ordered: orderLineItems.quantity, orderId: orderLineItems.orderId,
      state: orders.state, status: orders.status, canceledAt: orders.canceledAt, routingTarget: orders.routingTarget,
    }).from(orderLineItems).innerJoin(orders, eq(orders.id, orderLineItems.orderId)).where(and(eq(orders.organizationId, orgId), inArray(orderLineItems.id, lineItemIds)));
    const packedByLineItem = new Map(rows.map((row) => [row.lineItemId, Number(row.quantity || 0)]));
    for (const row of allLines) {
      if (!isFulfillmentQueueEligibleOrder(row as any)) {
        throw new FulfillmentHttpError(409, 'Packed quantities require production-complete fulfillment eligibility', 'PRODUCTION_NOT_COMPLETE');
      }
      await this.dashboardRepo.ensureChecklistItemsForOrder(orgId, row.orderId);
      const fulfilled = Math.min(packedByLineItem.get(row.lineItemId) || 0, Number(row.ordered || 0));
      const isComplete = fulfilled >= Number(row.ordered || 0);
      await this.dbInstance.update(fulfillmentChecklistItems).set({ fulfilledQuantity: fulfilled, checked: isComplete,
        checkedByUserId: isComplete ? actorUserId || null : null, checkedAt: isComplete ? new Date() : null, updatedAt: new Date(),
      }).where(and(eq(fulfillmentChecklistItems.organizationId, orgId), eq(fulfillmentChecklistItems.lineItemId, row.lineItemId)));
    }
  }

  async createShipmentPackage(orgId: string, shipmentId: string, payload: {
    weightLbs?: number | null;
    dims?: { length?: number | null; width?: number | null; height?: number | null };
    upsPackagingType?: '02' | '21';
    notes?: string | null;
    actorUserId?: string | null;
    allocateReady?: boolean;
    expectedUpdatedAt?: string;
  }) {
    if (payload.allocateReady && !payload.expectedUpdatedAt) {
      throw new FulfillmentHttpError(409, 'Reload the shipment before allocating a new box.', 'DRAFT_STALE');
    }
    return this.dbInstance.transaction(async tx => {
      if (payload.expectedUpdatedAt) {
        const shipment = await this.shipmentRepo.lockDraftShipment(orgId, shipmentId, tx);
        if (shipment.updatedAt.toISOString() !== payload.expectedUpdatedAt) {
          throw new FulfillmentHttpError(409, 'This shipment changed. Reload the draft before adding another box.', 'DRAFT_STALE');
        }
      }
      const created = await this.shipmentRepo.createShipmentPackage(orgId, shipmentId, {
        weightLbs: payload.weightLbs,
        dimLengthIn: payload.dims?.length,
        dimWidthIn: payload.dims?.width,
        dimHeightIn: payload.dims?.height,
        upsPackagingType: payload.upsPackagingType,
        notes: payload.notes,
      }, tx as any);
      if (!created) throw new FulfillmentHttpError(404, 'Draft shipment not found', 'NOT_FOUND');
      if (payload.allocateReady) {
        await this.shipmentRepo.allocateRemainingToPackage(orgId, shipmentId, created.id, tx, 'packed_lines');
      }
      await this.shipmentRepo.insertEvent(orgId, payload.actorUserId || null, 'SHIPMENT', shipmentId, 'SHIPMENT_UPDATED', {
        packageId: created.id, action: 'package_created', packageReference: created.packageReference,
      }, tx);
      return created;
    });
  }

  async deleteShipmentPackage(orgId: string, shipmentId: string, packageId: string, actorUserId?: string | null) {
    return this.dbInstance.transaction(async tx => {
      const deleted = await this.shipmentRepo.deleteShipmentPackage(orgId, shipmentId, packageId, tx as any);
      if (!deleted) throw new FulfillmentHttpError(404, 'Draft shipment package not found', 'NOT_FOUND');
      await this.shipmentRepo.insertEvent(orgId, actorUserId || null, 'SHIPMENT', shipmentId, 'SHIPMENT_UPDATED', {
        packageId, action: 'package_deleted',
      }, tx);
      return deleted;
    });
  }

  previewDispatch(orgId: string, shipmentId: string) { return this.shipmentRepo.previewDispatch(orgId, shipmentId); }
  async previewBox(orgId: string, shipmentId: string, payload: Parameters<FulfillmentService['createShipmentPackage']>[2]) {
    const draft = await this.shipmentRepo.lockDraftShipment(orgId,shipmentId,this.dbInstance,false,false);
    if (payload.allocateReady && !payload.expectedUpdatedAt || payload.expectedUpdatedAt && draft.updatedAt.toISOString() !== payload.expectedUpdatedAt) throw new FulfillmentHttpError(409,'Reload the draft before allocating a new box.','DRAFT_STALE');
    const packages = await this.shipmentRepo.listShipmentPackages(orgId,shipmentId);
    const saved = await this.shipmentRepo.getShipmentById(orgId,shipmentId);
    const ordinal = (packages[packages.length-1]?.ordinal ?? 0)+1;
    return {shipmentId, revision:draft.updatedAt.toISOString(), boxCountAfter:packages.length+1, ordinal, packageReference:`${draft.shipmentReference || `SH-${shipmentId.slice(0,8)}`}-P${ordinal}`, requested:payload,
      allocations: payload.allocateReady && !saved?.repackSourceId ? await this.shipmentRepo.planRemainingPackageAllocations(orgId,shipmentId,'packed_lines') : []};
  }

  async previewPacking(orgId: string, shipmentId: string, input: Parameters<FulfillmentService['patchShipment']>[2]) {
    const draft = await this.shipmentRepo.lockDraftShipment(orgId,shipmentId,this.dbInstance,false,false);
    const saved = await this.shipmentRepo.getShipmentById(orgId,shipmentId);
    if (!saved) throw new FulfillmentHttpError(404,'Shipment not found','NOT_FOUND');
    if (!draft.shippingContext) await resolveShipmentShippingContext(orgId,saved.orders.map(o=>o.orderId),this.dbInstance);
    if (input.expectedUpdatedAt && draft.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new FulfillmentHttpError(409,'Reload this draft.','DRAFT_STALE');
    if (input.shipDate !== undefined) shipmentDateValue(input.shipDate);
    if (input.shippingContext) validateShipmentShippingContext(input.shippingContext,saved.orders.map(o=>o.orderId));
    if (input.packages?.some(p=>!saved.packages.some(s=>s.id===p.id))) throw new FulfillmentHttpError(400,'Unknown draft package.','INVALID_PACKAGE');
    if (input.shipmentItems) {
      const result = await this.shipmentRepo.replaceDraftShipmentItems(orgId,shipmentId,input.shipmentItems,undefined,true);
      if (!result.ok) throw new FulfillmentHttpError(409,result.message,result.code);
    }
    let allocations = input.shipmentItems;
    if (input.initializeAllocations) {
      const first = await this.shipmentRepo.getPendingInitialPackage(orgId,shipmentId);
      if (!first || !input.expectedUpdatedAt || !input.clientRequestId || input.shipmentItems) throw new FulfillmentHttpError(409,'Draft cannot initialize allocations.','DRAFT_STALE');
      allocations = (await this.shipmentRepo.planRemainingPackageAllocations(orgId,shipmentId,'initial')).map(row => ({...row,packageId:first}));
      if (!allocations.length) throw new FulfillmentHttpError(409,'No ready units to allocate.','QTY_NOT_READY');
    }
    return {shipmentId,revision:draft.updatedAt.toISOString(),changes:input,allocations:allocations ?? null,
      replacesAllocations:allocations !== undefined,previousAllocations:allocations === undefined ? [] : saved.items.map(i=>({lineId:i.orderLineItemId,packageId:i.packageId,quantity:i.quantity})).sort((a,b)=>`${a.lineId}:${a.packageId}`.localeCompare(`${b.lineId}:${b.packageId}`)),
      expiresSavedRates:input.carrier !== undefined && input.carrier !== draft.carrier};
  }
  async previewHandoff(orgId: string, ticketId: string, actorUserId: string, input: Parameters<PickupRepo['recordPartialPickup']>[2]) {
    const result = await this.pickupRepo.recordPartialPickup(orgId, ticketId, input, actorUserId, true);
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 409, result.message, result.code);
    return result.details ?? { ticketId, replayed: true, handoffId: result.handoff?.id };
  }
  async previewReversal(orgId: string, input: Parameters<ShipmentRepo['reverseTerminalFulfillment']>[1]) {
    const result = await this.shipmentRepo.reverseTerminalFulfillment(orgId, input, true);
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 409, result.message, result.code);
    return result.details ?? { orderId: result.orderId, replayed: true };
  }
  async previewPackageTracking(orgId: string, shipmentId: string, input: Omit<Parameters<FulfillmentService['savePackageTracking']>[2], 'actorUserId'>) {
    const draft = await this.shipmentRepo.lockDraftShipment(orgId, shipmentId, this.dbInstance, true, false);
    if (draft.updatedAt.toISOString() !== input.expectedUpdatedAt) throw new FulfillmentHttpError(409, 'Reload shipment before editing tracking.', 'DRAFT_STALE');
    return { shipmentId, expectedUpdatedAt: input.expectedUpdatedAt, changes: await planPackageTracking(this.dbInstance, orgId, shipmentId, input.packages) };
  }

  async previewChecklist(orgId: string, orderId: string, lineItemId: string, input: Parameters<FulfillmentService['updateChecklistItem']>[3]) {
    const plan = await this.dashboardRepo.planChecklistItem(orgId, orderId, lineItemId, input);
    if (!plan.ok) throw new FulfillmentHttpError(plan.code === 'NOT_FOUND' ? 404 : 400, plan.message, plan.code);
    const rows = await this.dashboardRepo.getChecklistItemsForOrder(orgId, orderId);
    const current = rows.find(row => row.lineItemId === lineItemId);
    return { orderId, lineItemId, before: { checked: current?.checked ?? false, quantity: current?.fulfilledQuantity ?? 0, notes: current?.notes ?? null },
      after: { checked: plan.fulfilledQuantity > 0 && plan.fulfilledQuantity >= plan.lineItem.quantity, quantity: plan.fulfilledQuantity, notes: input.notes ?? null },
      minimum: plan.minimumVerified, maximum: plan.maxVerifiable };
  }

  async markShipmentShipped(orgId: string, shipmentId: string, actorUserId?: string | null, options: { suppressBillingAutomation?: boolean; clientRequestId?: string; requireProductionComplete?: boolean; expectedUpdatedAt?: string } = {}) {
    const existing = await this.shipmentRepo.getShipmentById(orgId, shipmentId);
    if (!existing) {
      throw new FulfillmentHttpError(404, 'Shipment not found', 'NOT_FOUND');
    }
    // Auto-allocation is an initial draft convenience. Shipping must consume
    // the saved package allocations, never replace an operator's partial qty.
    const linkedOrders = await this.dashboardRepo.getOrdersForCombinedShipmentValidation(orgId, (existing.orders || []).map((order: any) => order.orderId));
    if (linkedOrders.some((order: any) => order.shippingMethod === 'pickup')) {
      throw new FulfillmentHttpError(409, 'This Order is currently Pickup. A draft shipment cannot be marked shipped.', 'FULFILLMENT_METHOD_MISMATCH');
    }
    const canceledOrder = (existing.orders || []).find((order: any) =>
      isCanceledOrder({ state: order.orderState, status: order.orderStatus, canceledAt: order.orderCanceledAt }),
    );
    if (canceledOrder) {
      throw new FulfillmentHttpError(409, 'Cancelled orders cannot be marked shipped', 'ORDER_CANCELLED');
    }

    const orderIds = Array.from(new Set((existing.orders || []).map((order: any) => String(order.orderId)).filter(Boolean)));
    if (existing.status === 'DRAFT') await this.assertExplicitAllocationsEligible(orgId, (existing.items || []).map((item: any) => ({
      orderId: String(item.orderId),
      orderLineItemId: String(item.orderLineItemId),
      quantity: Number(item.quantity || 0),
    })));
    const result = options.clientRequestId || options.requireProductionComplete || options.expectedUpdatedAt
      ? await this.shipmentRepo.markShipped(orgId, shipmentId, actorUserId, options)
      : await this.shipmentRepo.markShipped(orgId, shipmentId, actorUserId);

    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }

    const replayed = 'replayed' in result && result.replayed;

    const billingAutomationResults: BillingInvoiceAutomationResult[] = [];
    for (const orderId of orderIds) {
      if (!replayed) await this.dashboardRepo.logChecklistVerified(orgId, orderId, actorUserId, { terminalAction: 'SHIPMENT_SHIPPED', shipmentId });
    }
    const followUp = async (owner: FulfillmentService) => { for (const orderId of orderIds) {
      // Canonical billing/closure reconciliation is idempotent. Recover it if
      // dispatch committed before a prior request reached its post-commit work.
      if (!options.suppressBillingAutomation && !result.repackSourceId) {
        billingAutomationResults.push(await owner.ensureTerminalBilling({
          organizationId: orgId,
          orderId,
          trigger: 'picked_up_or_shipped',
          sourceEvent: 'SHIPMENT_SHIPPED',
          actorUserId,
        }));
      }
      if (!result.repackSourceId) await owner.reconcileOrderAutoCloseAfterFulfillment(orgId, orderId, actorUserId, 'shipment_shipped', { shipmentId });
    } };
    if (this.postCommitOwner) afterOperationalCommit(() => followUp(this.postCommitOwner!));
    else await followUp(this);
    return { ...(result.shipment as any), ...(replayed ? { replayed: true } : {}), billingAutomation: billingAutomationResults };
  }

  async getShipmentRepackAvailability(orgId: string, shipmentId: string) {
    const link = await readRepackLink(this.dbInstance, orgId, shipmentId);
    if (link?.originalShipmentId === shipmentId) return { eligible: false, replacementShipmentId: link.replacementShipmentId };
    try {
      const evidence = await readRepackEvidence(this.dbInstance, orgId, shipmentId);
      return { eligible: true, packageCount: evidence.packages.length, quantity: evidence.items.reduce((sum, item) => sum + item.quantity, 0) };
    } catch (error) {
      if (error instanceof FulfillmentHttpError && error.status === 409) return { eligible: false, blocker: error.message };
      throw error;
    }
  }

  async reopenShipmentForShipping(orgId: string, input: {
    shipmentId: string; actorUserId: string; actorOrgRole: string; reason: string; confirmedNotHandedToCarrier: true;
  }) {
    if (!['owner', 'admin'].includes(input.actorOrgRole) || !input.actorUserId) {
      throw new FulfillmentHttpError(403, 'Organization Owner or Admin authority is required to reopen shipments.', 'FULFILLMENT_TERMINAL_REVERSAL_FORBIDDEN');
    }
    const reason = input.reason.trim();
    if (input.confirmedNotHandedToCarrier !== true || reason.length < 10 || reason.length > 500) {
      throw new FulfillmentHttpError(400, 'Confirm all packages stayed at the shop and provide a reason (10–500 characters).', 'REPACK_CONFIRMATION_REQUIRED');
    }
    const readReplay = async () => {
      const link = await readRepackLink(this.dbInstance, orgId, input.shipmentId);
      return link?.originalShipmentId === input.shipmentId ? { replacementShipmentId: link.replacementShipmentId, replayed: true } : null;
    };
    const replay = await readReplay();
    if (replay) return replay;
    let verification;
    try {
      const evidence = await readRepackEvidence(this.dbInstance, orgId, input.shipmentId);
      verification = await verifyRepackCarrier(orgId, evidence);
    } catch (error) {
      const concurrent = await readReplay();
      if (concurrent) return concurrent;
      throw error;
    }
    return this.shipmentRepo.reopenShipmentForShipping(orgId, input.shipmentId, input.actorUserId, reason, verification);
  }

  async voidShipment(orgId: string, shipmentId: string, actorUserId?: string | null) {
    const result = await this.shipmentRepo.voidShipment(orgId, shipmentId, actorUserId);

    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }

    return result.shipment;
  }

  /** Administrative correction for an accidental terminal shipment/pickup.
   * It appends reversal evidence and recomputes the Order's fulfillment
   * projection; it never changes Production, invoices, or payments. */
  async reverseTerminalFulfillment(orgId: string, input: {
    sourceType: 'SHIPMENT' | 'PICKUP_HANDOFF';
    sourceId: string;
    items: Array<{ orderLineItemId: string; quantity: number }>;
    reason: string;
    clientRequestId?: string | null;
    actorUserId?: string | null;
    actorOrgRole?: string | null;
  }) {
    const role = String(input.actorOrgRole || '').trim().toLowerCase();
    if (!['owner', 'admin'].includes(role)) {
      throw new FulfillmentHttpError(403, 'Organization Owner or Admin authority is required to reverse terminal fulfillment.', 'FULFILLMENT_TERMINAL_REVERSAL_FORBIDDEN');
    }
    const result = await this.shipmentRepo.reverseTerminalFulfillment(orgId, input);
    if (!result.ok) {
      const status = result.code === 'NOT_FOUND' ? 404 : result.code === 'INVALID_STATE' ? 409 : 400;
      throw new FulfillmentHttpError(status, result.message, result.code);
    }
    // Reconciliation is deliberately retried after an idempotency replay in
    // case a prior process recorded immutable reversal evidence but failed
    // before refreshing the derived Order projection. Replays do not append a
    // second Order audit event.
    await this.reconcileOrderAfterTerminalReversal(
      orgId,
      result.orderId,
      input.actorUserId ?? null,
      input.reason,
      input.sourceType,
      result.pickupTicketId ?? null,
      !result.replayed,
    );
    return result;
  }

  private async reconcileOrderAfterTerminalReversal(
    orgId: string,
    orderId: string,
    actorUserId: string | null,
    reason: string,
    sourceType: 'SHIPMENT' | 'PICKUP_HANDOFF',
    pickupTicketId: string | null,
    recordAudit: boolean,
  ) {
    return withOperationalEventScope(() => this.dbInstance.transaction(async (tx) => {
      const [order] = await tx.select({
        id: orders.id,
        state: orders.state,
        status: orders.status,
        fulfillmentStatus: orders.fulfillmentStatus,
        productionCompletedAt: orders.productionCompletedAt,
      }).from(orders).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId))).for('no key update').limit(1);
      if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
      await tx.execute(sql`SELECT ${orderLineItems.id} FROM ${orderLineItems} WHERE ${orderLineItems.orderId} = ${orderId} ORDER BY ${orderLineItems.id} FOR UPDATE`);
      const lines = (await this.dashboardRepo.listLineEligibility(orgId, { orderIds: [orderId] }, tx as any))
        .filter((line) => line.projection.requiresFulfillment);
      const remainingQuantity = lines.reduce((total, line) => total + line.projection.remainingQuantity, 0);
      const fulfilledQuantity = lines.reduce((total, line) => total + line.projection.fulfilledQuantity, 0);
      const productionComplete = lines.every((line) => line.projection.productionCompleteQuantity >= line.projection.orderedQuantity);
      const terminal = lines.length > 0 && remainingQuantity === 0;
      const reopeningClosedOrder = !terminal && productionComplete && String(order.state || '').toLowerCase() === 'closed';
      const now = new Date();
      await tx.update(orders).set({
        fulfillmentStatus: terminal ? 'delivered' : fulfilledQuantity > 0 ? 'packed' : 'pending',
        routingTarget: terminal ? null : 'fulfillment',
        ...(reopeningClosedOrder ? { state: 'production_complete', status: 'ready_for_shipment', canonicalState: 'ready' } : {}),
        ...(!terminal && order.status === OPERATIONALLY_COMPLETE_STATUS ? { status: 'ready_for_shipment', canonicalState: 'ready' } : {}),
        updatedAt: now.toISOString(),
      }).where(and(eq(orders.organizationId, orgId), eq(orders.id, orderId)));
      if (['shipped', 'delivered'].includes(String(order.fulfillmentStatus ?? '').toLowerCase()) !== terminal)
        recordOperationalDependency({ organizationId: orgId, entityId: orderId,
          dependencies: ['invoices.ready'], origin: 'staff' });
      if (order.state !== (reopeningClosedOrder ? 'production_complete' : order.state)) stageFulfillmentQueue(orgId, orderId);
      if (sourceType === 'PICKUP_HANDOFF' && pickupTicketId) {
        await tx.update(pickupTickets).set({
          status: terminal ? 'PICKED_UP' : 'READY_FOR_PICKUP',
          pickedUpAt: terminal ? new Date() : null,
          updatedAt: new Date(),
        }).where(and(eq(pickupTickets.organizationId, orgId), eq(pickupTickets.id, pickupTicketId)));
      }
      if (recordAudit) {
        const safeActorUserId = await resolveExistingActorUserId(tx, actorUserId);
        await tx.insert(fulfillmentEvents).values({
          organizationId: orgId,
          actorUserId: safeActorUserId,
          entityType: 'ORDER',
          entityId: orderId,
          eventType: 'FULFILLMENT_TERMINAL_REOPENED',
          payloadJson: { reason: String(reason || '').trim(), remainingQuantity, fulfilledQuantity, productionComplete, reopenedFromClosed: reopeningClosedOrder },
        });
      }
    }), { origin: 'staff' });
  }

  async getEligiblePickupOrder(orgId: string, orderId: string) {
    const [order] = await this.dbInstance
      .select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        shippingMethod: orders.shippingMethod,
        state: orders.state,
        status: orders.status,
        canceledAt: orders.canceledAt,
      })
      .from(orders)
      .where(and(eq(orders.id, orderId), eq(orders.organizationId, orgId)))
      .limit(1);

    if (!order) throw new FulfillmentHttpError(404, 'Order not found', 'NOT_FOUND');
    if (isCanceledOrder(order)) {
      throw new FulfillmentHttpError(409, 'Cancelled orders cannot create pickup tickets', 'ORDER_CANCELLED');
    }
    if (order.shippingMethod !== 'pickup') {
      throw new FulfillmentHttpError(400, 'Pickup tickets can only be created for pickup orders', 'MIXED_FULFILLMENT_TYPES');
    }

    return order;
  }

  async createOrGetPickupTicket(orgId: string, orderId: string, actorUserId?: string | null) {
    await this.getEligiblePickupOrder(orgId, orderId);
    return this.pickupRepo.createOrGetDraftTicket(orgId, orderId, actorUserId);
  }

  async markPickupReady(orgId: string, ticketId: string, payload: {
    stagingLocation?: string | null;
    pickupNotes?: string | null;
    contactName?: string | null;
    contactEmail?: string | null;
    contactPhone?: string | null;
    overrideProductionComplete?: boolean;
  }, actorUserId?: string | null, actorUserRole?: string | null) {
    const [ticketWithOrder] = await this.dbInstance
      .select({
        ticketId: pickupTickets.id,
        orderId: pickupTickets.orderId,
        status: pickupTickets.status,
        orderState: orders.state,
        orderStatus: orders.status,
        orderCanceledAt: orders.canceledAt,
        shippingMethod: orders.shippingMethod,
        productionCompletedAt: orders.productionCompletedAt,
        completedProductionAt: orders.completedProductionAt,
        orderNumber: orders.orderNumber,
        displayNumber: orders.displayNumber,
        customerName: customers.companyName,
      })
      .from(pickupTickets)
      .innerJoin(orders, eq(orders.id, pickupTickets.orderId))
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .where(and(eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId), eq(orders.organizationId, orgId)))
      .limit(1);

    if (!ticketWithOrder) throw new FulfillmentHttpError(404, 'Pickup ticket not found', 'NOT_FOUND');
    if (ticketWithOrder.shippingMethod !== 'pickup') throw new FulfillmentHttpError(409, 'This Order is currently Ship. Pickup cannot be marked ready.', 'FULFILLMENT_METHOD_MISMATCH');
    const shippedForOrder = await this.dbInstance.select({ id: shipments.id }).from(shipmentOrders)
      .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
      .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.orderId, ticketWithOrder.orderId), eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'))).limit(1);
    if (shippedForOrder.length) throw new FulfillmentHttpError(409, 'A shipped fulfillment record must be reversed before pickup can be readied.', 'FULFILLMENT_METHOD_TERMINAL');
    if (isCanceledOrder({
      state: ticketWithOrder.orderState,
      status: ticketWithOrder.orderStatus,
      canceledAt: ticketWithOrder.orderCanceledAt,
    })) {
      throw new FulfillmentHttpError(409, 'Cancelled orders cannot advance pickup fulfillment', 'ORDER_CANCELLED');
    }

    const markResult = await this.pickupRepo.markReady(orgId, ticketId, {
      stagingLocation: payload.stagingLocation,
      pickupNotes: payload.pickupNotes,
      contactName: payload.contactName,
      contactEmail: payload.contactEmail,
      contactPhone: payload.contactPhone,
      overrideProductionCompleteUsed: false,
      overrideActorRole: actorUserRole || null,
    }, actorUserId);

    if (!markResult.ok) {
      if (markResult.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, markResult.message, markResult.code);
      throw new FulfillmentHttpError(400, markResult.message, markResult.code);
    }

    const { notification, ticket } = markResult;
    await this.dashboardRepo.logChecklistVerified(orgId, ticketWithOrder.orderId, actorUserId, {
      terminalAction: 'PICKUP_READY',
      pickupTicketId: ticket.id,
    });

    const deliver = async (owner: FulfillmentService) => {
    const billingAutomation = await owner.ensureTerminalBilling({
      organizationId: orgId,
      orderId: ticketWithOrder.orderId,
      trigger: 'ready_for_pickup_or_ready_to_ship',
      sourceEvent: 'PICKUP_READY',
      actorUserId,
    });

    // Fail-soft notification attempt.
    if (!notification.toAddress) {
      const errorMessage = 'No pickup contact email found';
      await owner.pickupRepo.updateNotificationFailed(orgId, notification.id, errorMessage);
      await owner.shipmentRepo.insertEvent(orgId, actorUserId || null, 'PICKUP_TICKET', ticket.id, 'NOTIFICATION_FAILED', {
        notificationId: notification.id,
        errorMessage,
      });
      return {
        ticket,
        billingAutomation,
        notification: {
          id: notification.id,
          status: 'FAILED',
          errorMessage,
        },
      };
    }

    try {
      const orderDisplayNumber = ticketWithOrder.displayNumber || ticketWithOrder.orderNumber;
      const providerMessageId = await emailService.sendEmail(orgId, {
        to: notification.toAddress,
        subject: `Order ${orderDisplayNumber} is ready for pickup`,
        html: [
          `<p>Hello ${ticket.contactName || ticketWithOrder.customerName || 'Customer'},</p>`,
          `<p>Your order <strong>${orderDisplayNumber}</strong> is now ready for pickup.</p>`,
          ticket.stagingLocation ? `<p>Pickup location: ${ticket.stagingLocation}</p>` : '',
          ticket.pickupNotes ? `<p>Notes: ${ticket.pickupNotes}</p>` : '',
        ].join(''),
      });

      await owner.pickupRepo.updateNotificationSent(orgId, notification.id, providerMessageId);
      await owner.shipmentRepo.insertEvent(orgId, actorUserId || null, 'PICKUP_TICKET', ticket.id, 'NOTIFICATION_SENT', {
        notificationId: notification.id,
      });

      return {
        ticket,
        billingAutomation,
        notification: {
          id: notification.id,
          status: 'SENT',
        },
      };
    } catch (error: any) {
      const errorMessage = String(error?.message || error || 'Notification failed');
      await owner.pickupRepo.updateNotificationFailed(orgId, notification.id, errorMessage);
      await owner.shipmentRepo.insertEvent(orgId, actorUserId || null, 'PICKUP_TICKET', ticket.id, 'NOTIFICATION_FAILED', {
        notificationId: notification.id,
        errorMessage,
      });

      return {
        ticket,
        billingAutomation,
        notification: {
          id: notification.id,
          status: 'FAILED',
          errorMessage,
        },
      };
    }
    };
    if (!this.postCommitOwner) return deliver(this);
    const response = {ticket,billingAutomation:null,notification:{id:notification.id,status:'PENDING'}};
    afterOperationalCommit(async()=>{Object.assign(response,await deliver(this.postCommitOwner!));});
    return response;
  }

  async markPickupPickedUp(orgId: string, ticketId: string, actorUserId?: string | null) {
    if (ticketId || !ticketId) throw new FulfillmentHttpError(409, 'Use the quantity-aware pickup handoff action; whole-order pickup is no longer permitted.', 'PICKUP_QUANTITY_REQUIRED');
    const [ticketWithOrder] = await db
      .select({
        orderId: pickupTickets.orderId,
        orderState: orders.state,
        orderStatus: orders.status,
        orderCanceledAt: orders.canceledAt,
        shippingMethod: orders.shippingMethod,
      })
      .from(pickupTickets)
      .innerJoin(orders, eq(orders.id, pickupTickets.orderId))
      .where(and(eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId), eq(orders.organizationId, orgId)))
      .limit(1);

    if (!ticketWithOrder) throw new FulfillmentHttpError(404, 'Pickup ticket not found', 'NOT_FOUND');
    if (ticketWithOrder.shippingMethod !== 'pickup') throw new FulfillmentHttpError(409, 'This Order is currently Ship. Pickup cannot be marked picked up.', 'FULFILLMENT_METHOD_MISMATCH');
    const shippedForOrder = await this.dbInstance.select({ id: shipments.id }).from(shipmentOrders)
      .innerJoin(shipments, eq(shipments.id, shipmentOrders.shipmentId))
      .where(and(eq(shipmentOrders.organizationId, orgId), eq(shipmentOrders.orderId, ticketWithOrder.orderId), eq(shipments.organizationId, orgId), eq(shipments.status, 'SHIPPED'))).limit(1);
    if (shippedForOrder.length) throw new FulfillmentHttpError(409, 'A shipped fulfillment record must be reversed before pickup can be marked picked up.', 'FULFILLMENT_METHOD_TERMINAL');
    if (isCanceledOrder({
      state: ticketWithOrder.orderState,
      status: ticketWithOrder.orderStatus,
      canceledAt: ticketWithOrder.orderCanceledAt,
    })) {
      throw new FulfillmentHttpError(409, 'Cancelled orders cannot advance pickup fulfillment', 'ORDER_CANCELLED');
    }

    const result = await this.pickupRepo.markPickedUp(orgId, ticketId, actorUserId);

    if (!result.ok) {
      if (result.code === 'NOT_FOUND') throw new FulfillmentHttpError(404, result.message, result.code);
      throw new FulfillmentHttpError(400, result.message, result.code);
    }

    const billingAutomation = await this.ensureTerminalBilling({
      organizationId: orgId,
      orderId: ticketWithOrder.orderId,
      trigger: 'picked_up_or_shipped',
      sourceEvent: 'PICKUP_PICKED_UP',
      actorUserId,
    });

    return { ...(result.ticket as any), billingAutomation };
  }

  async recordPickupHandoff(orgId: string, ticketId: string, payload: {
    travelerJobIds?: string[];
    items: Array<{ orderLineItemId: string; quantity: number }>;
    notes?: string | null;
    effectivePickupDate?: string;
    clientRequestId?: string | null;
    requireProductionComplete?: boolean;
    expectedReadyByLine?: Record<string, number>;
  }, actorUserId?: string | null) {
    const [ticketWithOrder] = await this.dbInstance.select({
      orderId: pickupTickets.orderId, shippingMethod: orders.shippingMethod, state: orders.state, status: orders.status, canceledAt: orders.canceledAt,
    }).from(pickupTickets).innerJoin(orders, eq(orders.id, pickupTickets.orderId)).where(and(
      eq(pickupTickets.id, ticketId), eq(pickupTickets.organizationId, orgId), eq(orders.organizationId, orgId),
    )).limit(1);
    if (!ticketWithOrder) throw new FulfillmentHttpError(404, 'Pickup ticket not found', 'NOT_FOUND');
    if (ticketWithOrder.shippingMethod !== 'pickup') throw new FulfillmentHttpError(409, 'This Order is currently Ship. Pickup cannot be recorded.', 'FULFILLMENT_METHOD_MISMATCH');
    if (isCanceledOrder(ticketWithOrder)) throw new FulfillmentHttpError(409, 'Cancelled orders cannot advance pickup fulfillment', 'ORDER_CANCELLED');
    const result = await this.pickupRepo.recordPartialPickup(orgId, ticketId, payload, actorUserId);
    if (!result.ok) throw new FulfillmentHttpError(result.code === 'NOT_FOUND' ? 404 : 409, result.message, result.code);
    const followUp = async (owner: FulfillmentService) => { const billing = await owner.ensureTerminalBilling({ organizationId: orgId, orderId: ticketWithOrder.orderId,
      trigger: 'picked_up_or_shipped', sourceEvent: 'PICKUP_HANDOFF_RECORDED', actorUserId });
    await owner.reconcileOrderAutoCloseAfterFulfillment(orgId, ticketWithOrder.orderId, actorUserId, 'pickup_handoff_recorded', { ticketId }); return billing; };
    let billingAutomation: Awaited<ReturnType<typeof followUp>> | null = null;
    if (this.postCommitOwner) afterOperationalCommit(async () => { await followUp(this.postCommitOwner!); });
    else billingAutomation = await followUp(this);
    return { ...result, billingAutomation };
  }
}

export const fulfillmentServiceV2 = new FulfillmentService();
