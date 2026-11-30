import { db } from "../db";
import { orderLineItems, products, orders, productionJobs } from "@shared/schema";
import { eq, and, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import { z } from "zod";
import { routeLineItemToProduction } from "./productionRoutingService";
import { resolveInitialProductionRoute } from "./productionRoutingResolver";
import { isCanceledOrder, isTerminalProductionStatus } from "@shared/operationalState";
import { syncParentOrderForOperationalChildren } from "./orderWorkflowSyncService";
import { resolveLineItemProofReleaseGate } from "./proofGateService";
import { transitionLineItemWorkflowState } from "./lineItemWorkflowService";
import { isUnprintedCoroplastOrderSnapshot } from "@shared/blankCoroplast";
import { getOrderCreditHold, isPhysicalProductionDestination } from "./orderCreditHoldService";

export type SchedulingCandidateLineItem = {
  lineItemId: string;
  productId: string;
  productTypeId: string | null;
  materialId: string | null;
  status: string;
  workflowState: string | null;
  lineItemRequiresDesignSnapshot: boolean | null;
  lineItemRequiresProofApprovalSnapshot: boolean | null;
  lineItemRequiresPrepressSnapshot: boolean | null;
  approvedProofVersionId: string | null;
  requiresProductionJob: boolean;
  workflowIntent: string | null;
  lineItemRole?: string | null;
  productionBypassed?: boolean | null;
  pbv2SnapshotJson?: unknown;
  standaloneProductionCompletedQuantity?: number;
};

type SchedulingLineLoad = {
  organizationId: string;
  orderId: string;
  lineItemIds?: string[];
  executor?: Pick<typeof db, "select">;
};

type ScheduledItem = {
  lineItemId: string;
  productionJobId: string;
  stationKey: string;
  stepKey: string;
  routingReason: string;
  reused?: boolean;
};

type FailedItem = {
  lineItemId: string;
  traceId: string;
  step: string;
  code?: string;
  constraint?: string;
  table?: string;
  detail?: string;
  message: string;
};

const toFailedItem = (lineItemId: string, traceId: string, step: string, error: any): FailedItem => ({
  lineItemId,
  traceId,
  step,
  code: typeof error?.code === "string" ? error.code : undefined,
  constraint: typeof error?.constraint === "string" ? error.constraint : undefined,
  table: typeof error?.table === "string" ? error.table : undefined,
  detail: typeof error?.detail === "string" ? error.detail : undefined,
  message: String(error?.message || "Unknown scheduling error"),
});

const WORKFLOW_STATES_REQUIRING_APPROVED_PROOF = new Set(["ready_for_production", "in_production"]);

export function isProductionEligibleBundleLineItem(item: Pick<SchedulingCandidateLineItem, "lineItemRole" | "requiresProductionJob" | "workflowIntent" | "productionBypassed">): boolean {
  return item.productionBypassed !== true && item.lineItemRole !== "parent" && item.requiresProductionJob === true && item.workflowIntent !== "service_fee";
}

function completedOutsideIntake(line: SchedulingCandidateLineItem): boolean {
  return line.workflowState === "completed" && Number(line.standaloneProductionCompletedQuantity ?? 0) > 0;
}

/** One decision path for inspection and scheduling. This is a route candidate,
 * NOT a read-only implementation of the workflow/ownership mutation service. */
export async function resolveProductionSchedulingCandidate(
  organizationId: string,
  item: SchedulingCandidateLineItem,
  resolveRoute: typeof resolveInitialProductionRoute = resolveInitialProductionRoute,
) {
  const route = await resolveRoute({
    organizationId,
    productTypeId: item.productTypeId,
    lineItemRequiresDesignSnapshot: typeof item.lineItemRequiresDesignSnapshot === "boolean" ? item.lineItemRequiresDesignSnapshot : undefined,
    lineItemRequiresPrepressSnapshot: typeof item.lineItemRequiresPrepressSnapshot === "boolean" ? item.lineItemRequiresPrepressSnapshot : undefined,
    lineItemIsUnprintedCoroplast: isUnprintedCoroplastOrderSnapshot(item.pbv2SnapshotJson),
  });
  const initialWorkflowState = route.stationKey === "design" || route.stepKey === "design"
    ? "needs_design" as const
    : route.stationKey === "prepress" || route.stepKey === "prepress"
      ? "ready_for_prepress" as const : "ready_for_production" as const;
  const proofFirst = item.lineItemRequiresProofApprovalSnapshot === true && !item.approvedProofVersionId && initialWorkflowState !== "needs_design";
  return { route, initialWorkflowState, proofFirst,
    targetWorkflowState: proofFirst ? "awaiting_proof_approval" as const : initialWorkflowState };
}

const inspectionId = z.string().trim().min(1).max(128);
export const reviewedProductionIntakeInputSchema = z.object({
  organizationId: inspectionId,
  actorUserId: inspectionId,
  orderId: inspectionId,
  lineItemIds: z.array(inspectionId).min(1).max(25).refine(ids => new Set(ids).size === ids.length, "Select unique explicit line items."),
}).strict();
export type ReviewedProductionIntakeInput = z.infer<typeof reviewedProductionIntakeInputSchema>;

const inspectionRouteSchema = z.object({ stationKey: z.string().min(1), stepKey: z.string().min(1), reason: z.string().min(1) }).strict();
const inspectionLineSchema = z.object({
  lineItemId: inspectionId,
  currentStatus: z.string().nullable(),
  currentWorkflowState: z.string().nullable(),
  productionEligible: z.boolean().nullable(),
  activeOwnerJobIds: z.array(inspectionId),
  historicalJobCount: z.number().int().nonnegative(),
  initialRoute: inspectionRouteSchema.nullable(),
  targetWorkflowState: z.enum(["needs_design", "ready_for_prepress", "ready_for_production", "awaiting_proof_approval"]).nullable(),
  routingMode: z.enum(["initial_route", "proof_workflow"]).nullable(),
  proofRelease: z.object({ allowed: z.boolean(), approved: z.boolean(), bypassed: z.boolean(), earlyReleaseId: inspectionId.nullable() }).strict().nullable(),
  credit: z.object({ held: z.boolean(), overrideApplied: z.boolean() }).strict().nullable(),
  blockers: z.array(z.string()),
  // There is no native read-only workflow planner. Never promote a candidate
  // route to a claimed applied destination, owner, or certified effect.
  expectedEffects: z.null(),
}).strict();
export const reviewedProductionIntakePreviewSchema = z.object({
  version: z.literal("v1"),
  status: z.literal("inspection_only"),
  readOnly: z.literal(true),
  executionAvailable: z.literal(false),
  input: reviewedProductionIntakeInputSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  lines: z.array(inspectionLineSchema).min(1).max(25),
  limitations: z.array(z.string()).min(1),
}).strict();
export type ReviewedProductionIntakePreview = z.infer<typeof reviewedProductionIntakePreviewSchema>;

/** Inspection only: no proposal/session, workflow locks, station repair, job,
 * event or status-pill writes. The initial resolver currently reads through
 * its own db connection, so even a repeatable-read inspection is NOT an exact
 * executable review. Keep reviewed GO closed until the native workflow and
 * routing authorities can certify effects in the same transaction. */
export async function previewReviewedProductionIntake(raw: ReviewedProductionIntakeInput): Promise<ReviewedProductionIntakePreview> {
  const input = reviewedProductionIntakeInputSchema.parse(raw);
  return db.transaction(async tx => {
    const [order] = await tx.select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt, updatedAt: orders.updatedAt })
      .from(orders).where(and(eq(orders.organizationId, input.organizationId), eq(orders.id, input.orderId))).limit(1);
    if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404, code: "ORDER_NOT_FOUND" });
    const records = await tx.select({
      lineItemId: orderLineItems.id, productId: orderLineItems.productId, productTypeId: products.productTypeId,
      materialId: orderLineItems.materialId, status: orderLineItems.status, workflowState: orderLineItems.workflowState,
      lineItemRequiresDesignSnapshot: orderLineItems.requiresDesign,
      lineItemRequiresProofApprovalSnapshot: orderLineItems.requiresProofApproval,
      lineItemRequiresPrepressSnapshot: orderLineItems.requiresPrepress,
      approvedProofVersionId: orderLineItems.approvedProofVersionId,
      requiresProductionJob: products.requiresProductionJob, workflowIntent: products.workflowIntent,
      lineItemRole: orderLineItems.lineItemRole, productionBypassed: orderLineItems.productionBypassed,
      pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson, updatedAt: orderLineItems.updatedAt,
      standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
    }).from(orderLineItems).innerJoin(products, and(eq(orderLineItems.productId, products.id), eq(products.organizationId, input.organizationId)))
      .where(and(eq(orderLineItems.orderId, input.orderId), inArray(orderLineItems.id, input.lineItemIds)));
    const verifiedLineIds = records.map(row => row.lineItemId);
    const jobs = verifiedLineIds.length ? await tx.select({ id: productionJobs.id, lineItemId: productionJobs.lineItemId, orderId: productionJobs.orderId,
      status: productionJobs.status, stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey, updatedAt: productionJobs.updatedAt })
      .from(productionJobs).where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.orderId, input.orderId),
        inArray(productionJobs.lineItemId, verifiedLineIds))) : [];
    const lines: Array<z.infer<typeof inspectionLineSchema>> = [];
    const authority: unknown[] = [];
    for (const lineItemId of input.lineItemIds) {
      const item = records.find(row => row.lineItemId === lineItemId);
      const history = jobs.filter(job => job.lineItemId === lineItemId);
      const activeOwnerJobIds = history.filter(job => !isTerminalProductionStatus(job.status)).map(job => job.id).sort();
      const line: z.infer<typeof inspectionLineSchema> = {
        lineItemId, currentStatus: item?.status ?? null, currentWorkflowState: item?.workflowState ?? null,
        productionEligible: item ? isProductionEligibleBundleLineItem(item as SchedulingCandidateLineItem) : null,
        activeOwnerJobIds, historicalJobCount: history.length - activeOwnerJobIds.length,
        initialRoute: null, targetWorkflowState: null, routingMode: null, proofRelease: null, credit: null,
        blockers: [], expectedEffects: null,
      };
      if (!item) line.blockers.push("LINE_ITEM_UNAVAILABLE_IN_ORDER");
      if (isCanceledOrder(order)) line.blockers.push("ORDER_CANCELLED");
      if (item && !line.productionEligible) line.blockers.push("LINE_ITEM_NON_PRODUCTION_OR_BYPASSED");
      if (item && completedOutsideIntake(item as SchedulingCandidateLineItem)) line.blockers.push("LINE_ITEM_COMPLETED_OUTSIDE_INTAKE");
      if (item && line.productionEligible && !isCanceledOrder(order) && !completedOutsideIntake(item as SchedulingCandidateLineItem)) {
        try {
          const candidate = await resolveProductionSchedulingCandidate(input.organizationId, item as SchedulingCandidateLineItem);
          line.initialRoute = candidate.route;
          line.targetWorkflowState = candidate.targetWorkflowState;
          line.routingMode = candidate.proofFirst ? "proof_workflow" : "initial_route";
          // This is the existing release authority, not an invented approved-ID
          // rule. Preparation intake is permitted while physical release waits.
          const proof = await resolveLineItemProofReleaseGate(tx, { organizationId: input.organizationId, lineItemId });
          line.proofRelease = { allowed: proof.allowed, approved: proof.approved, bypassed: proof.bypassed, earlyReleaseId: proof.earlyRelease?.id ?? null };
          authority.push({ lineItemId, proof });
          if (!candidate.proofFirst && isPhysicalProductionDestination(candidate.route)) {
            if (!proof.allowed) line.blockers.push("PROOF_APPROVAL_REQUIRED");
            const { creditHold } = await getOrderCreditHold(tx, input);
            line.credit = { held: creditHold.held, overrideApplied: creditHold.overrideApplied };
            authority.push({ lineItemId, creditHold });
            if (creditHold.held) line.blockers.push("PRODUCTION_CREDIT_HOLD");
          }
        } catch {
          // Do not expose database diagnostics or manufacture a fallback route.
          line.blockers.push("NATIVE_ROUTING_OR_GATE_INSPECTION_UNAVAILABLE");
        }
      }
      line.blockers.push("NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED");
      lines.push(line);
    }
    return reviewedProductionIntakePreviewSchema.parse({
      version: "v1", status: "inspection_only", readOnly: true, executionAvailable: false, input, lines,
      fingerprint: createHash("sha256").update(JSON.stringify({ input, order,
        records: records.slice().sort((a, b) => a.lineItemId.localeCompare(b.lineItemId)),
        jobs: jobs.slice().sort((a, b) => a.id.localeCompare(b.id)), authority, lines })).digest("hex"),
      limitations: [
        "Routing candidates are diagnostic only, not certified workflow transitions or job effects. Reviewed intake execution is unavailable.",
        "Native workflow/ownership validation has no read-only effect planner; the initial routing resolver is not transaction-bound.",
        "Active and historical jobs are evidence only. Native owner reuse and applied destinations are unknown, not prohibited by this inspection.",
        "Artwork completion requirements remain owned by native Design/Prepress operations. No artwork approval or completion is inferred here.",
        "Ordinary scheduling may partially commit and has a separate fail-soft status-pill/notification hook; neither is certified by this inspection.",
      ],
    });
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

function logProofSchedulingBlock(args: {
  traceId: string;
  orderId: string;
  lineItemId: string;
  currentWorkflowState: string;
  targetWorkflowState?: string;
  requiresProofApproval: boolean;
  approvedProofVersionId: string | null;
  routingReason?: string;
  reason: "awaiting_proof_approval" | "missing_approved_proof";
}) {
  console.warn("[ProductionScheduling] blocked proof-gated handoff", {
    traceId: args.traceId,
    orderId: args.orderId,
    lineItemId: args.lineItemId,
    currentWorkflowState: args.currentWorkflowState,
    targetWorkflowState: args.targetWorkflowState,
    requiresProofApproval: args.requiresProofApproval,
    approvedProofVersionId: args.approvedProofVersionId,
    routingReason: args.routingReason,
    reason: args.reason,
  });
}

/**
 * scheduleOrderLineItemsForProduction
 * 
 * Starts the first operational workflow stage for each line item that requires production.
 * - If lineItemIds is omitted, targets ALL production-required line items in the order.
 * - If lineItemIds is provided, targets ONLY those items (still filtered by requiresProductionJob).
 * - Idempotent: does not duplicate jobs if they already exist.
 * - Transactional per line item: a failed item is rolled back and returned with
 *   actionable diagnostics without obscuring the successfully-started items.
 * 
 * Returns:
 * - createdJobCount: number of new jobs created
 * - existingJobCount: number of jobs that already existed
 * - skippedNonProductionCount: number of items skipped (product doesn't require production)
 * - affectedLineItemIds: array of line item IDs that now have production jobs
 */
export async function scheduleOrderLineItemsForProduction(args: {
  organizationId: string;
  orderId: string;
  lineItemIds?: string[];
  actorUserId?: string | null;
  loadRoutingRules: (orgId: string) => Promise<{ source: string; rules: any[] }>;
  appendEvent: (args: { tx: any; organizationId: string; productionJobId: string; type: "intake" | "routing_override" | "timer_started" | "timer_stopped" | "note" | "reprint_incremented" | "media_used_set"; payload?: any }) => Promise<void>;
  traceId?: string;
  loadLineItemsForSchedulingFn?: (args: SchedulingLineLoad) => Promise<{ orderExists: boolean; lineItemRecords: SchedulingCandidateLineItem[] }>;
  transactionRunner?: {
    transaction: <T>(cb: (tx: any) => Promise<T>) => Promise<T>;
  };
  resolveInitialProductionRouteFn?: typeof resolveInitialProductionRoute;
  routeLineItemToProductionFn?: typeof routeLineItemToProduction;
  transitionLineItemWorkflowStateFn?: typeof transitionLineItemWorkflowState;
  syncParentOrderForOperationalChildrenFn?: typeof syncParentOrderForOperationalChildren;
}): Promise<{
  success: boolean;
  data: {
    createdJobCount: number;
    existingJobCount: number;
    skippedNonProductionCount: number;
    affectedLineItemIds: string[];
    scheduled: ScheduledItem[];
    failed: FailedItem[];
    lineItemDiagnostics: Record<string, {
      stationKey: string;
      stepKey: string;
      routingReason: string;
      routingSource?: string;
      idempotencyNote?: string;
    }>;
  };
  message: string;
  traceId: string;
}> {
  const {
    organizationId,
    orderId,
    lineItemIds,
    loadRoutingRules: _loadRoutingRules,
    appendEvent,
    traceId,
    loadLineItemsForSchedulingFn,
    transactionRunner,
    resolveInitialProductionRouteFn,
    routeLineItemToProductionFn,
    transitionLineItemWorkflowStateFn,
    syncParentOrderForOperationalChildrenFn,
  } = args;

  const requestTraceId = String(traceId || `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`);
  const txRunner = transactionRunner ?? db;
  const resolveRoute = resolveInitialProductionRouteFn ?? resolveInitialProductionRoute;
  const routeToProduction = routeLineItemToProductionFn ?? routeLineItemToProduction;
  const transitionWorkflow = transitionLineItemWorkflowStateFn ?? transitionLineItemWorkflowState;
  // Test callers that supply an in-memory transaction do not model order-level
  // reads. Production callers always use the canonical order workflow sync.
  const syncOperationalOrder = syncParentOrderForOperationalChildrenFn ?? (
    transactionRunner
      ? async (_tx: any, _syncArgs: Parameters<typeof syncParentOrderForOperationalChildren>[1]) => null
      : syncParentOrderForOperationalChildren
  );

  const defaultLoadLineItemsForScheduling = async ({
    organizationId,
    orderId,
    lineItemIds,
    executor,
  }: SchedulingLineLoad): Promise<{ orderExists: boolean; lineItemRecords: SchedulingCandidateLineItem[] }> => {
    const reader = executor ?? db;
    const [orderRecord] = await reader
      .select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt })
      .from(orders)
      .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId)))
      .limit(1);

    if (!orderRecord) {
      return {
        orderExists: false,
        lineItemRecords: [],
      };
    }

    if (isCanceledOrder(orderRecord)) {
      throw Object.assign(new Error("Cancelled orders cannot be scheduled for production"), {
        statusCode: 409,
        code: "ORDER_CANCELLED",
        orderId,
      });
    }

    const lineQuery = reader
      .select({
        lineItemId: orderLineItems.id,
        productId: orderLineItems.productId,
        productTypeId: products.productTypeId,
        materialId: orderLineItems.materialId,
        status: orderLineItems.status,
        workflowState: orderLineItems.workflowState,
        lineItemRequiresDesignSnapshot: orderLineItems.requiresDesign,
        lineItemRequiresProofApprovalSnapshot: orderLineItems.requiresProofApproval,
        lineItemRequiresPrepressSnapshot: orderLineItems.requiresPrepress,
        approvedProofVersionId: orderLineItems.approvedProofVersionId,
        requiresProductionJob: products.requiresProductionJob,
        workflowIntent: products.workflowIntent,
        lineItemRole: orderLineItems.lineItemRole,
        productionBypassed: orderLineItems.productionBypassed,
        pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
        standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
      })
      .from(orderLineItems)
      .innerJoin(products, eq(orderLineItems.productId, products.id))
      .where(
        and(
          eq(orderLineItems.orderId, orderId),
          lineItemIds && lineItemIds.length > 0 ? inArray(orderLineItems.id, lineItemIds) : undefined,
        ),
      );
    const lineItemRecords = await (executor ? lineQuery.for("update", { of: orderLineItems }) : lineQuery);

    return {
      orderExists: true,
      lineItemRecords,
    };
  };

  const loadLineItems = loadLineItemsForSchedulingFn ?? defaultLoadLineItemsForScheduling;
  async function completedWhileScheduling(tx: Pick<typeof db, "select">, lineItemId: string) {
    // Read the selected line under the same lock as Fulfillment and workflow
    // completion before ordinary scheduling can create an owner or write state.
    const loaded = await loadLineItems({ organizationId, orderId, lineItemIds: [lineItemId], executor: tx });
    const line = loaded.lineItemRecords.find(item => item.lineItemId === lineItemId);
    return Boolean(line && completedOutsideIntake(line));
  }

  if (process.env.NODE_ENV === 'development') {
    console.log(`[ProductionScheduling] Starting schedule traceId=${requestTraceId} for orderId=${orderId}, targetLineItems=${lineItemIds?.length ?? 'ALL'}`);
  }

  const loaded = await loadLineItems({ organizationId, orderId, lineItemIds });
  if (!loaded.orderExists) {
    throw new Error("Order not found");
  }

  if (loaded.lineItemRecords.length === 0) {
    return {
      success: true,
      data: {
        createdJobCount: 0,
        existingJobCount: 0,
        skippedNonProductionCount: 0,
        affectedLineItemIds: [],
        scheduled: [],
        failed: [],
        lineItemDiagnostics: {},
      },
      message: "No line items found",
      traceId: requestTraceId,
    };
  }

  const productionRequiredItems = loaded.lineItemRecords.filter(
    isProductionEligibleBundleLineItem,
  );
  const skippedCount = loaded.lineItemRecords.length - productionRequiredItems.length;

  if (productionRequiredItems.length === 0) {
    return {
      success: true,
      data: {
        createdJobCount: 0,
        existingJobCount: 0,
        skippedNonProductionCount: skippedCount,
        affectedLineItemIds: [],
        scheduled: [],
        failed: [],
        lineItemDiagnostics: {},
      },
      message: "No line items require production",
      traceId: requestTraceId,
    };
  }

  let createdCount = 0;
  let existingCount = 0;
  let skippedCompletedCount = 0;
  let blockedByProofCount = 0;
  let routedToProofingCount = 0;
  const affectedIds: string[] = [];
  const scheduled: ScheduledItem[] = [];
  const failed: FailedItem[] = [];
  const lineItemDiagnostics: Record<string, {
    stationKey: string;
    stepKey: string;
    routingReason: string;
    routingSource?: string;
    idempotencyNote?: string;
  }> = {};

  for (const item of productionRequiredItems) {
    let step = "begin_item";
    try {
      if (completedOutsideIntake(item)) {
        skippedCompletedCount++;
        continue;
      }
      const currentWorkflowState = String(item.workflowState || "").trim().toLowerCase();

      step = "resolve_initial_route";
      const candidate = await resolveProductionSchedulingCandidate(organizationId, item, resolveRoute);
      const { route, initialWorkflowState: targetWorkflowState } = candidate;
      // Design remains the first gate. Otherwise a required proof is itself the
      // first production stage, rather than a reason to reject production intake.
      if (candidate.proofFirst) {
        const scheduledItem = await txRunner.transaction(async (tx) => {
          if (await completedWhileScheduling(tx, item.lineItemId)) return null;
          step = "route_line_item_to_proofing";
          const transition = await transitionWorkflow(tx, {
            organizationId,
            lineItemId: item.lineItemId,
            toState: "awaiting_proof_approval",
            actorUserId: args.actorUserId ?? null,
            metadata: {
              source: "production_intake",
              traceId: requestTraceId,
              routingReason: "proof_required_first_stage",
            },
          });

          if (!transition.activeOwnerJobId || !transition.activeOwnerStationKey || !transition.activeOwnerStepKey) {
            throw new Error("Proofing intake did not establish an operational owner");
          }

          await syncOperationalOrder(tx, {
            organizationId,
            orderId,
            lineItemId: item.lineItemId,
            actorUserId: args.actorUserId ?? null,
            source: "production_schedule:awaiting_proof_approval",
          });

          return {
            lineItemId: item.lineItemId,
            productionJobId: transition.activeOwnerJobId,
            stationKey: transition.activeOwnerStationKey,
            stepKey: transition.activeOwnerStepKey,
            routingReason: "proof_required_first_stage",
            reused: transition.ownershipAction !== "created",
            idempotencyReason: transition.ownershipAction === "none" ? "Existing proofing owner reused" : undefined,
          };
        });

        if (!scheduledItem) {
          skippedCompletedCount++;
          continue;
        }
        if (scheduledItem.reused) {
          existingCount++;
        } else {
          createdCount++;
        }

        affectedIds.push(item.lineItemId);
        scheduled.push(scheduledItem);
        routedToProofingCount++;
        lineItemDiagnostics[item.lineItemId] = {
          stationKey: scheduledItem.stationKey,
          stepKey: scheduledItem.stepKey,
          routingReason: scheduledItem.routingReason,
          routingSource: "proofing",
          idempotencyNote: scheduledItem.idempotencyReason,
        };
        continue;
      }

      if (WORKFLOW_STATES_REQUIRING_APPROVED_PROOF.has(targetWorkflowState) && item.lineItemRequiresProofApprovalSnapshot !== false) {
        const proofGate = await resolveLineItemProofReleaseGate(db, {
          organizationId,
          lineItemId: item.lineItemId,
        });

        if (!proofGate.allowed) {
          blockedByProofCount++;
          lineItemDiagnostics[item.lineItemId] = {
            stationKey: "proofing",
            stepKey: "approved_proof_required",
            routingReason: "proof_approval_required_before_scheduling",
            idempotencyNote: `Blocked scheduling to ${route.stationKey}/${route.stepKey} until an approved proof is recorded`,
          };
          logProofSchedulingBlock({
            traceId: requestTraceId,
            orderId,
            lineItemId: item.lineItemId,
            currentWorkflowState,
            targetWorkflowState,
            requiresProofApproval: proofGate.requiresProofApproval,
            approvedProofVersionId: proofGate.approvedProofVersionId,
            routingReason: route.reason,
            reason: "missing_approved_proof",
          });
          continue;
        }
      }

      const scheduledItem = await txRunner.transaction(async (tx) => {
        if (await completedWhileScheduling(tx, item.lineItemId)) return null;
        step = "route_line_item_to_production";
        const routingResult = await routeToProduction({
          tx,
          organizationId,
          orderId,
          lineItemId: item.lineItemId,
          stationKey: route.stationKey,
          stepKey: route.stepKey,
          trigger: "scheduler",
          traceId: requestTraceId,
          extraEventPayload: {
            fromStatus: null,
            toStatus: item.status,
            source: "bulk_schedule",
            routingReason: route.reason,
          },
        });

        const targetLifecycleStatus = targetWorkflowState === "ready_for_production" ? "in_production" : "new";

        await tx
          .update(orderLineItems)
          .set({
            workflowState: targetWorkflowState as any,
            status: targetLifecycleStatus as any,
            updatedAt: new Date(),
          })
          .where(eq(orderLineItems.id, item.lineItemId));

        await syncOperationalOrder(tx, {
          organizationId,
          orderId,
          lineItemId: item.lineItemId,
          actorUserId: args.actorUserId ?? null,
          source: `production_schedule:${targetWorkflowState}`,
        });

        if (routingResult.outcome === "existing" && routingResult.reason) {
          console.warn(
            `[ProductionScheduling] traceId=${requestTraceId} lineItemId=${item.lineItemId} not re-routed to ${route.stationKey}/${route.stepKey}: ${routingResult.reason}`,
          );
        }

        return {
          lineItemId: item.lineItemId,
          productionJobId: routingResult.jobId,
          stationKey: routingResult.stationKey,
          stepKey: routingResult.stepKey,
          routingReason: route.reason,
          reused: routingResult.outcome === "existing",
          idempotencyReason: routingResult.reason,
        };
      });

      if (!scheduledItem) {
        skippedCompletedCount++;
        continue;
      }
      if (scheduledItem.reused) {
        existingCount++;
      } else {
        createdCount++;
      }

      affectedIds.push(item.lineItemId);
      scheduled.push({
        lineItemId: scheduledItem.lineItemId,
        productionJobId: scheduledItem.productionJobId,
        stationKey: scheduledItem.stationKey,
        stepKey: scheduledItem.stepKey,
        routingReason: scheduledItem.routingReason,
        reused: scheduledItem.reused,
      });

      lineItemDiagnostics[item.lineItemId] = {
        stationKey: scheduledItem.stationKey,
        stepKey: scheduledItem.stepKey,
        routingReason: scheduledItem.routingReason,
        routingSource: scheduledItem.routingReason.includes("product")
          ? "product"
          : scheduledItem.routingReason.includes("snapshot")
            ? "snapshot"
            : scheduledItem.routingReason.includes("org")
              ? "org"
              : "default",
        idempotencyNote: scheduledItem.reused
          ? scheduledItem.idempotencyReason || "Existing non-void production job reused"
          : undefined,
      };
    } catch (error: any) {
      const itemFailure = toFailedItem(item.lineItemId, requestTraceId, step, error);
      console.error("[ProductionScheduling] per-item failure", itemFailure);
      failed.push(itemFailure);
    }
  }

  let message = "";
  if (createdCount > 0 && existingCount > 0) {
    message = `Created ${createdCount} new job(s), ${existingCount} already existed`;
  } else if (createdCount > 0) {
    message = `Created ${createdCount} production job(s)`;
  } else if (existingCount > 0) {
    message = `${existingCount} item(s) already in production`;
  } else if (blockedByProofCount > 0) {
    message = `Approved proof required before scheduling ${blockedByProofCount} item(s)`;
  } else {
    message = "No jobs created (line items not routed to production)";
  }

  if (skippedCount > 0) {
    message += `. Skipped ${skippedCount} non-production item(s)`;
  }
  if (skippedCompletedCount > 0) {
    message += `. Skipped ${skippedCompletedCount} already-completed item(s)`;
  }
  if (blockedByProofCount > 0 && createdCount + existingCount > 0) {
    message += `. Blocked ${blockedByProofCount} proof-required item(s) without an approved proof`;
  }
  if (failed.length > 0) {
    message += `. Failed ${failed.length} item(s)`;
  }
  if (routedToProofingCount > 0) {
    const proofingSummary = `${routedToProofingCount} item(s) routed to Proofing first`;
    message = createdCount + existingCount === routedToProofingCount
      ? `Production workflow started: ${proofingSummary}`
      : `${message}. ${proofingSummary}`;
  }

  if (process.env.NODE_ENV === 'development') {
    console.log(
      `[ProductionScheduling] Completed traceId=${requestTraceId} for orderId=${orderId}: created=${createdCount}, existing=${existingCount}, skipped=${skippedCount}, failed=${failed.length}`,
    );
  }

  return {
    success: true,
    data: {
      createdJobCount: createdCount,
      existingJobCount: existingCount,
      skippedNonProductionCount: skippedCount,
      affectedLineItemIds: affectedIds,
      scheduled,
      failed,
      lineItemDiagnostics,
    },
    message,
    traceId: requestTraceId,
  };
}
