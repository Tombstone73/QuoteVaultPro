import { db } from "../db";
import { orderLineItems, products, orders, productionJobs } from "@shared/schema";
import { eq, and, inArray, sql } from "drizzle-orm";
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
import { lockWorkflowLines } from "./workflowMutationLock";
import { withOperationalEventScope } from './operationalDependencyEvents';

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

export type ScheduledItem = {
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
  executor?: Pick<typeof db, "select" | "execute">,
) {
  const route = await resolveRoute({
    executor,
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
  actorUserId: inspectionId.nullable(),
  orderId: inspectionId,
  lineItemIds: z.array(inspectionId).min(1).max(25).refine(ids => new Set(ids).size === ids.length, "Select unique explicit line items."),
}).strict();
export type ReviewedProductionIntakeInput = z.infer<typeof reviewedProductionIntakeInputSchema>;

const inspectionRouteSchema = z.object({ stationKey: z.string().min(1), stepKey: z.string().min(1), reason: z.string().min(1) }).strict();
const inspectionLineSchema = z.object({
  lineItemId: inspectionId,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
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
  // Intent only until locked native execution/readback commits it.
  expectedEffects: z.object({ action: z.enum(["create_owner", "reuse_owner"]), stationKey: z.string(), stepKey: z.string(), workflowState: z.string().nullable() }).strict().nullable(),
}).strict();
export const reviewedProductionIntakePreviewSchema = z.object({
  version: z.literal("v1"),
  status: z.literal("reviewed"),
  readOnly: z.literal(true),
  executionAvailable: z.literal(true),
  input: reviewedProductionIntakeInputSchema,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  lines: z.array(inspectionLineSchema).min(1).max(25),
  limitations: z.array(z.string()).min(1),
}).strict();
export type ReviewedProductionIntakePreview = z.infer<typeof reviewedProductionIntakePreviewSchema>;

export type ReviewedProductionIntakeTransactionHook = (context: {
  tx: any;
  lineItemId: string;
  execute: () => Promise<ScheduledItem>;
}) => Promise<ScheduledItem>;

export type ExecuteReviewedProductionIntakeInput = {
  /** Protected dispatch owns the enclosing transaction. Use a savepoint per line
   * and defer the order hook until the enclosing transaction commits. */
  enclosingTransaction?: Parameters<Parameters<typeof db.transaction>[0]>[0];
  input: ReviewedProductionIntakeInput;
  reviewed: ReviewedProductionIntakePreview;
  traceId?: string;
  /** Lock/read an existing receipt BEFORE execute; persist its actual return in
   * this same tx. Never call execute twice or catch a DB failure without a
   * savepoint. A receipt replay returns the original committed result. */
  perLineTransactionHook?: ReviewedProductionIntakeTransactionHook;
};

/** A hold is resumed only by explicit native resume, never by intake. */
export async function assertProductionIntakeNotHeld(tx: any, organizationId: string, lineItemId: string) {
  await lockWorkflowLines(tx, organizationId, [lineItemId]);
  const [line] = await tx.select({ workflowState: orderLineItems.workflowState }).from(orderLineItems)
    .where(eq(orderLineItems.id, lineItemId)).limit(1);
  if (line?.workflowState === "on_hold") throw Object.assign(new Error("Held lines require explicit native resume before production intake."), { statusCode: 409, code: "LINE_ITEM_ON_HOLD" });
}

/** One native post-commit hook for ordinary staff scheduling and reviewed GO.
 * An abrupt process loss between commits and this fail-soft hook can omit it;
 * this is deliberately not an exactly-once outbox/notification claim. */
export async function applyProductionIntakePostCommit(input: ReviewedProductionIntakeInput, scheduled: ScheduledItem[], traceId: string) {
  if (!scheduled.length) return { status: "skipped" as const, reason: "no_new_line_commit" };
  try {
    const { applyWorkflowStatusPillFailSoft } = await import("./workflowStatusPillService");
    const result = await applyWorkflowStatusPillFailSoft({ organizationId: input.organizationId, orderId: input.orderId,
    triggerKey: "sent_to_production", actorUserId: input.actorUserId, source: "system",
    reason: "Order line items were sent to production", metadata: { workflowEvent: "sent_to_production", traceId,
      lineItemIds: scheduled.map(item => item.lineItemId), createdJobCount: scheduled.filter(item => !item.reused).length,
      existingJobCount: scheduled.filter(item => item.reused).length } });
    return result ? { status: result.status, reason: result.status === "skipped" ? result.reason : null }
      : { status: "unavailable" as const, reason: "native_status_pill_unavailable" };
  } catch {
    return { status: "unavailable" as const, reason: "native_status_pill_unavailable" };
  }
}

export async function executeReviewedProductionIntake(args: ExecuteReviewedProductionIntakeInput) {
  return executeReviewedProductionIntakeCore(args);
}

async function executeReviewedProductionIntakeCore(args: ExecuteReviewedProductionIntakeInput) {
  const input = reviewedProductionIntakeInputSchema.parse(args.input);
  const reviewed = reviewedProductionIntakePreviewSchema.parse(args.reviewed);
  if (JSON.stringify(input) !== JSON.stringify(reviewed.input)) throw Object.assign(new Error("Reviewed intake scope changed"), { code: "INTAKE_REVIEW_SCOPE_CHANGED", statusCode: 409 });
  const traceId = args.traceId ?? `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const scheduled: ScheduledItem[] = [];
  const newlyCommitted: ScheduledItem[] = [];
  const failed: FailedItem[] = [];
  for (const lineItemId of input.lineItemIds) {
    try {
      let executed = false;
      const runLine = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
        executed = false;
        let executeCalled = false;
        const execute = async (): Promise<ScheduledItem> => {
          if (executeCalled) throw Object.assign(new Error("A line intake may execute only once per transaction."), { code: "INTAKE_EXECUTE_REPEATED" });
          executeCalled = true;
          const current = await readReviewedProductionIntake(tx, { ...input, lineItemIds: [lineItemId] }, true);
          const line = current.lines[0];
          const prior = reviewed.lines.find(item => item.lineItemId === lineItemId);
          if (!prior || prior.fingerprint !== line.fingerprint) throw Object.assign(new Error("Production intake review is stale. Review this line again."), { code: "INTAKE_REVIEW_STALE", statusCode: 409 });
          if (line.blockers.length || !line.expectedEffects || !line.initialRoute) throw Object.assign(new Error(`Production intake blocked: ${line.blockers.join(", ")}`), { code: line.blockers[0] ?? "INTAKE_BLOCKED", statusCode: 409 });
          const effect = line.expectedEffects;
          const result = await scheduleOrderLineItemsForProduction({ ...input, lineItemIds: [lineItemId], traceId,
            transactionRunner: { transaction: callback => callback(tx) },
            proofGateExecutor: tx,
            loadLineItemsForSchedulingFn: ({ lineItemIds }) => loadReviewedSchedulingLines(tx, input, lineItemIds ?? [lineItemId]),
            resolveInitialProductionRouteFn: async () => line.initialRoute!,
            routeLineItemToProductionFn: async routeArgs => {
              const routed = await routeLineItemToProduction({ ...routeArgs, actorUserId: input.actorUserId, requireAudit: true });
              if (routed.ignoredDueToDone || isTerminalProductionStatus(routed.status) || routed.stationKey !== effect.stationKey || routed.stepKey !== effect.stepKey) {
                throw Object.assign(new Error("Native owner differs from reviewed destination; recovery is required."), { code: "INTAKE_OWNER_CHANGED", statusCode: 409 });
              }
              return routed;
            },
            transitionLineItemWorkflowStateFn: async (executor, transitionArgs) => {
              const transition = await transitionLineItemWorkflowState(executor, transitionArgs);
              if (transition.activeOwnerStationKey !== effect.stationKey || transition.activeOwnerStepKey !== effect.stepKey) throw Object.assign(new Error("Proof owner differs from reviewed destination"), { code: "INTAKE_OWNER_CHANGED", statusCode: 409 });
              return transition;
            },
            syncParentOrderForOperationalChildrenFn: syncParentOrderForOperationalChildren,
          });
          if (result.data.failed.length) throw Object.assign(new Error(result.data.failed[0].message), { code: result.data.failed[0].code ?? "INTAKE_LINE_FAILED" });
          const actual = result.data.scheduled[0];
          if (!actual) throw Object.assign(new Error("Native scheduler did not establish or reuse an owner"), { code: "INTAKE_NOT_SCHEDULED" });
          const actualJobs = await tx.select({ id: productionJobs.id, orderId: productionJobs.orderId, status: productionJobs.status,
            stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey }).from(productionJobs)
            .where(and(eq(productionJobs.organizationId, input.organizationId), eq(productionJobs.lineItemId, lineItemId)));
          const owners = actualJobs.filter(job => !isTerminalProductionStatus(job.status));
          if (owners.length !== 1 || owners[0].id !== actual.productionJobId || owners[0].orderId !== input.orderId
            || owners[0].stationKey !== effect.stationKey || owners[0].stepKey !== effect.stepKey) {
            throw Object.assign(new Error("Native intake did not leave the exact reviewed active owner"), { code: "INTAKE_OWNER_CHANGED", statusCode: 409 });
          }
          executed = true;
          return actual;
        };
        const outcome = await (args.perLineTransactionHook ? args.perLineTransactionHook({ tx, lineItemId, execute }) : execute());
        if (outcome.lineItemId !== lineItemId || !outcome.productionJobId || !outcome.stationKey || !outcome.stepKey) {
          throw Object.assign(new Error("Native intake receipt does not match the selected line."), { code: "INTAKE_RECEIPT_MISMATCH" });
        }
        return outcome;
      };
      const committed = args.enclosingTransaction ? await args.enclosingTransaction.transaction(runLine) : await runReviewedIntakeTransaction(runLine);
      scheduled.push(committed);
      if (executed) newlyCommitted.push(committed);
    } catch (error) {
      failed.push(toFailedItem(lineItemId, traceId, "reviewed_intake", error));
    }
  }
  if(args.enclosingTransaction && newlyCommitted.length){
    const {afterOperationalCommit}=await import('./operationalDependencyEvents');
    afterOperationalCommit(async()=>{await applyProductionIntakePostCommit(input,newlyCommitted,traceId);});
  }
  const postcommit = args.enclosingTransaction ? {status:'deferred' as const,reason:'after_enclosing_commit'} : await applyProductionIntakePostCommit(input, newlyCommitted, traceId);
  return { success: true, data: { createdJobCount: scheduled.filter(item => !item.reused).length,
    existingJobCount: scheduled.filter(item => item.reused).length, skippedNonProductionCount: 0,
    affectedLineItemIds: scheduled.map(item => item.lineItemId), scheduled, failed,
    lineItemDiagnostics: Object.fromEntries(scheduled.map(item => [item.lineItemId, { stationKey: item.stationKey, stepKey: item.stepKey, routingReason: item.routingReason }])) },
    message: `Scheduled ${scheduled.length} line(s); failed ${failed.length} line(s)`, traceId, postcommit };
}

async function runReviewedIntakeTransaction<T>(callback: Parameters<typeof db.transaction<T>>[0]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withOperationalEventScope(() => db.transaction(callback, { isolationLevel: "serializable" }), { origin: 'staff' });
    } catch (error: any) {
      // PostgreSQL aborted the ENTIRE line transaction, including its receipt.
      // A fresh tx can honestly reread a concurrent receipt or reject a stale
      // review. Never retry arbitrary native/business/authorization failures.
      const code = error?.code ?? error?.cause?.code;
      if (attempt >= 2 || (code !== "40001" && code !== "40P01")) throw error;
    }
  }
}

async function loadReviewedSchedulingLines(tx: any, input: ReviewedProductionIntakeInput, lineItemIds: string[]) {
  const lineItemRecords = await tx.select({ lineItemId: orderLineItems.id, productId: orderLineItems.productId, productTypeId: products.productTypeId,
    materialId: orderLineItems.materialId, status: orderLineItems.status, workflowState: orderLineItems.workflowState,
    lineItemRequiresDesignSnapshot: orderLineItems.requiresDesign, lineItemRequiresProofApprovalSnapshot: orderLineItems.requiresProofApproval,
    lineItemRequiresPrepressSnapshot: orderLineItems.requiresPrepress, approvedProofVersionId: orderLineItems.approvedProofVersionId,
    requiresProductionJob: products.requiresProductionJob, workflowIntent: products.workflowIntent, lineItemRole: orderLineItems.lineItemRole,
    productionBypassed: orderLineItems.productionBypassed, pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson,
    standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
  }).from(orderLineItems).innerJoin(products, and(eq(orderLineItems.productId, products.id), eq(products.organizationId, input.organizationId)))
    .where(and(eq(orderLineItems.orderId, input.orderId), inArray(orderLineItems.id, lineItemIds))).for("update", { of: orderLineItems });
  return { orderExists: true, lineItemRecords };
}

/** Server-created review, not authorization. The caller authenticates current
 * native authority; execution revalidates each selected line in its own tx. */
export async function previewReviewedProductionIntake(raw: ReviewedProductionIntakeInput): Promise<ReviewedProductionIntakePreview> {
  const input = reviewedProductionIntakeInputSchema.parse(raw);
  return db.transaction(tx => readReviewedProductionIntake(tx, input), { isolationLevel: "repeatable read", accessMode: "read only" });
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

export async function readReviewedProductionIntake(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], input: ReviewedProductionIntakeInput, lock = false): Promise<ReviewedProductionIntakePreview> {
    if (lock) await lockWorkflowLines(tx, input.organizationId, input.lineItemIds);
    const orderQuery = tx.select({ id: orders.id, state: orders.state, status: orders.status, canceledAt: orders.canceledAt,
      customerId: orders.customerId, total: orders.total })
      .from(orders).where(and(eq(orders.organizationId, input.organizationId), eq(orders.id, input.orderId))).limit(1);
    const [order] = await (lock ? orderQuery.for("update") : orderQuery);
    if (!order) throw Object.assign(new Error("Order not found"), { statusCode: 404, code: "ORDER_NOT_FOUND" });
    if (lock) {
      if (order.customerId) await tx.execute(sql`select id from customers where organization_id = ${input.organizationId} and id = ${order.customerId} for share`);
      // Protect routing configuration from concurrent edits until this line's
      // route, proof/credit checks, job and receipt commit together. Missing
      // rows are never repaired here; the route must already be configured.
      await tx.execute(sql`select id from organizations where id = ${input.organizationId} for share`);
      await tx.execute(sql`select id from product_types where organization_id = ${input.organizationId} order by id for share`);
      await tx.execute(sql`select id from stations where organization_id = ${input.organizationId} order by id for share`);
      await tx.execute(sql`select id from production_station_steps where organization_id = ${input.organizationId} order by id for share`);
      await tx.execute(sql`select p.id from products p where p.organization_id = ${input.organizationId}
        and p.id in (select product_id from order_line_items where order_id = ${input.orderId} and ${inArray(orderLineItems.id, input.lineItemIds)}) for share`);
    }
    const lineQuery = tx.select({
      lineItemId: orderLineItems.id, productId: orderLineItems.productId, productTypeId: products.productTypeId,
      materialId: orderLineItems.materialId, status: orderLineItems.status, workflowState: orderLineItems.workflowState,
      lineItemRequiresDesignSnapshot: orderLineItems.requiresDesign,
      lineItemRequiresProofApprovalSnapshot: orderLineItems.requiresProofApproval,
      lineItemRequiresPrepressSnapshot: orderLineItems.requiresPrepress,
      approvedProofVersionId: orderLineItems.approvedProofVersionId,
      requiresProductionJob: products.requiresProductionJob, workflowIntent: products.workflowIntent,
      lineItemRole: orderLineItems.lineItemRole, productionBypassed: orderLineItems.productionBypassed,
      pbv2SnapshotJson: orderLineItems.pbv2SnapshotJson, updatedAt: orderLineItems.updatedAt,
      designStatus: orderLineItems.designStatus, quantity: orderLineItems.quantity, selectedOptions: orderLineItems.selectedOptions,
      optionSelectionsJson: orderLineItems.optionSelectionsJson, productUpdatedAt: products.updatedAt,
      standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
    }).from(orderLineItems).innerJoin(products, and(eq(orderLineItems.productId, products.id), eq(products.organizationId, input.organizationId)))
      .where(and(eq(orderLineItems.orderId, input.orderId), inArray(orderLineItems.id, input.lineItemIds)));
    const records = await (lock ? lineQuery.for("update", { of: orderLineItems }) : lineQuery);
    const verifiedLineIds = records.map(row => row.lineItemId);
    const jobQuery = verifiedLineIds.length ? tx.select({ id: productionJobs.id, lineItemId: productionJobs.lineItemId, orderId: productionJobs.orderId,
      status: productionJobs.status, stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey, updatedAt: productionJobs.updatedAt, createdAt: productionJobs.createdAt })
      .from(productionJobs).where(and(eq(productionJobs.organizationId, input.organizationId),
        inArray(productionJobs.lineItemId, verifiedLineIds))) : null;
    const jobs = jobQuery ? await (lock ? jobQuery.for("update") : jobQuery) : [];
    const lines: Array<z.infer<typeof inspectionLineSchema>> = [];
    const authority: unknown[] = [];
    for (const lineItemId of input.lineItemIds) {
      const item = records.find(row => row.lineItemId === lineItemId);
      const history = jobs.filter(job => job.lineItemId === lineItemId);
      const activeOwnerJobIds = history.filter(job => !isTerminalProductionStatus(job.status)).map(job => job.id).sort();
      const line: z.infer<typeof inspectionLineSchema> = {
        lineItemId, fingerprint: "0".repeat(64), currentStatus: item?.status ?? null, currentWorkflowState: item?.workflowState ?? null,
        productionEligible: item ? isProductionEligibleBundleLineItem(item as SchedulingCandidateLineItem) : null,
        activeOwnerJobIds, historicalJobCount: history.length - activeOwnerJobIds.length,
        initialRoute: null, targetWorkflowState: null, routingMode: null, proofRelease: null, credit: null,
        blockers: [], expectedEffects: null,
      };
      if (!item) line.blockers.push("LINE_ITEM_UNAVAILABLE_IN_ORDER");
      if (isCanceledOrder(order)) line.blockers.push("ORDER_CANCELLED");
      if (item && !line.productionEligible) line.blockers.push("LINE_ITEM_NON_PRODUCTION_OR_BYPASSED");
      if (item && completedOutsideIntake(item as SchedulingCandidateLineItem)) line.blockers.push("LINE_ITEM_COMPLETED_OUTSIDE_INTAKE");
      if (item?.workflowState === "on_hold") line.blockers.push("LINE_ITEM_ON_HOLD");
      if (["completed", "canceled", "cancelled"].includes(String(item?.workflowState))) line.blockers.push("LINE_ITEM_TERMINAL");
      if (activeOwnerJobIds.length > 1) line.blockers.push("COMPETING_ACTIVE_OWNERS");
      if (history.some(job => job.orderId !== input.orderId)) line.blockers.push("OWNER_ORDER_MISMATCH");
      if (item && line.productionEligible && !isCanceledOrder(order) && !completedOutsideIntake(item as SchedulingCandidateLineItem)) {
        try {
          const candidate = await resolveProductionSchedulingCandidate(input.organizationId, item as SchedulingCandidateLineItem, resolveInitialProductionRoute, tx);
          line.initialRoute = candidate.route;
          line.targetWorkflowState = candidate.targetWorkflowState;
          line.routingMode = candidate.proofFirst ? "proof_workflow" : "initial_route";
          const active = history.find(job => !isTerminalProductionStatus(job.status));
          const destination = active ?? (candidate.proofFirst ? { stationKey: "prepress", stepKey: "prepress" } : candidate.route);
          const latestAtDestination = history.filter(job => job.stationKey === destination.stationKey).sort((a, b) =>
            new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime() || b.id.localeCompare(a.id))[0];
          line.expectedEffects = { action: active ? "reuse_owner" : "create_owner", stationKey: destination.stationKey, stepKey: destination.stepKey,
            workflowState: active ? item.workflowState : candidate.targetWorkflowState };
          if (!candidate.proofFirst && candidate.route.reason === "product_type_name_inferred_station") {
            line.blockers.push("NATIVE_EXACT_ROUTE_UNVERIFIABLE");
            line.expectedEffects = null;
          }
          if (active && (active.stationKey !== (candidate.proofFirst ? "prepress" : candidate.route.stationKey)
            || active.stepKey !== (candidate.proofFirst ? "prepress" : candidate.route.stepKey)
            || item.workflowState !== candidate.targetWorkflowState
            || (!candidate.proofFirst && latestAtDestination?.id !== active.id))) {
            // Never label the ordinary scheduler's reroute/regression a reuse,
            // or synthesize a different operation to skip its native effects.
            line.blockers.push("NATIVE_EXACT_REUSE_UNVERIFIABLE");
            line.expectedEffects = null;
          }
          const configuration = await tx.execute(sql`select s.id, s.key, s.active, p.key as "stepKey", p.active as "stepActive", p.updated_at as "stepUpdatedAt",
            (select row_to_json(pt) from product_types pt where pt.organization_id = ${input.organizationId} and pt.id = ${item.productTypeId}) as "productType",
            (select prepress_default_enabled from organizations where id = ${input.organizationId}) as "orgPrepressDefault"
            from stations s left join production_station_steps p on p.organization_id = s.organization_id and p.station_key = s.key and p.key = ${destination.stepKey}
            where s.organization_id = ${input.organizationId} and s.key = ${destination.stationKey} limit 1`);
          const configured = configuration.rows?.[0];
          authority.push({ lineItemId, configuration: configured ?? null });
          if (!configured?.active || !configured?.stepActive) line.blockers.push("NATIVE_ROUTE_NOT_CONFIGURED");
          if (!active && item.workflowState && item.workflowState !== "new" && item.workflowState !== candidate.targetWorkflowState) line.blockers.push("NATIVE_WORKFLOW_RECOVERY_REQUIRED");
          if (!active && history.some(job => job.stationKey === destination.stationKey)) line.blockers.push("NATIVE_OWNER_RECOVERY_REQUIRED");
          // This is the existing release authority, not an invented approved-ID
          // rule. Preparation intake is permitted while physical release waits.
          const proof = await resolveLineItemProofReleaseGate(tx, { organizationId: input.organizationId, lineItemId });
          line.proofRelease = { allowed: proof.allowed, approved: proof.approved, bypassed: proof.bypassed, earlyReleaseId: proof.earlyRelease?.id ?? null };
          authority.push({ lineItemId, proof });
          if (isPhysicalProductionDestination(destination)) {
            if (["needs_design", "in_design"].includes(String(item.workflowState)) || ["needs_design", "in_design"].includes(String(item.designStatus))) line.blockers.push("DESIGN_COMPLETION_REQUIRED");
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
      const lineAuthority = authority.filter((entry: any) => entry.lineItemId === lineItemId);
      // Parent promotion new -> in_production is a native intake side effect,
      // not a stale review of later lines. Other reviewed parent facts remain
      // exact; each selected line retains its own updatedAt/version and owners.
      line.fingerprint = digest({ scope: { organizationId: input.organizationId, actorUserId: input.actorUserId, orderId: input.orderId },
        order: { ...order, status: ["new", "in_production"].includes(order.status) ? "production_intake" : order.status }, item,
        history: history.slice().sort((a, b) => a.id.localeCompare(b.id)), authority: lineAuthority, line: { ...line, fingerprint: undefined } });
      lines.push(line);
    }
    return reviewedProductionIntakePreviewSchema.parse({
      version: "v1", status: "reviewed", readOnly: true, executionAvailable: true, input, lines,
      fingerprint: digest({ input, lines }),
      limitations: [
        "Execution commits independently per selected line. A blocked or stale line does not undo committed lines.",
        "Existing active owners are reused only where the same native scheduler can certify the reviewed route and workflow; progressed owners may require a separate native operation.",
        "Name-inferred/inactive/unconfigured destinations, terminal job history and unsupported unowned workflow states are exact-review certification limits, not new restrictions on ordinary native staff scheduling.",
        "Artwork completion requirements remain owned by native Design/Prepress operations. No artwork approval or completion is inferred here.",
        "Post-commit native status-pill synchronization is fail-soft and may enqueue configured status notifications; it is not part of the per-line transaction. Held lines require explicit native resume.",
      ],
    });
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
  /** Legacy caller compatibility only. Routing and audit are owned by the
   * canonical resolver/router, not these historical callback parameters. */
  loadRoutingRules?: (orgId: string) => Promise<{ source: string; rules: any[] }>;
  appendEvent?: (args: { tx: any; organizationId: string; productionJobId: string; type: "intake" | "routing_override" | "timer_started" | "timer_stopped" | "note" | "reprint_incremented" | "media_used_set"; payload?: any }) => Promise<void>;
  traceId?: string;
  loadLineItemsForSchedulingFn?: (args: SchedulingLineLoad) => Promise<{ orderExists: boolean; lineItemRecords: SchedulingCandidateLineItem[] }>;
  transactionRunner?: {
    transaction: <T>(cb: (tx: any) => Promise<T>) => Promise<T>;
  };
  resolveInitialProductionRouteFn?: typeof resolveInitialProductionRoute;
  routeLineItemToProductionFn?: typeof routeLineItemToProduction;
  transitionLineItemWorkflowStateFn?: typeof transitionLineItemWorkflowState;
  syncParentOrderForOperationalChildrenFn?: typeof syncParentOrderForOperationalChildren;
  proofGateExecutor?: any;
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
  postcommit?: { status: "applied" | "skipped" | "unavailable"; reason: string | null };
}> {
  const {
    organizationId,
    orderId,
    lineItemIds,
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
    if (!loadLineItemsForSchedulingFn) await assertProductionIntakeNotHeld(tx, organizationId, lineItemId);
    const loaded = await loadLineItems({ organizationId, orderId, lineItemIds: [lineItemId], executor: tx });
    const line = loaded.lineItemRecords.find(item => item.lineItemId === lineItemId);
    if (line?.workflowState === "on_hold") throw Object.assign(new Error("Held lines require explicit native resume before production intake."), { statusCode: 409, code: "LINE_ITEM_ON_HOLD" });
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
        const scheduledItem = await withOperationalEventScope(() => txRunner.transaction(async (tx) => {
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
        }), { origin: 'staff' });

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
        const proofGate = await resolveLineItemProofReleaseGate(args.proofGateExecutor ?? db, {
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

      const scheduledItem = await withOperationalEventScope(() => txRunner.transaction(async (tx) => {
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
          actorUserId: args.actorUserId ?? null,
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
      }), { origin: 'staff' });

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
