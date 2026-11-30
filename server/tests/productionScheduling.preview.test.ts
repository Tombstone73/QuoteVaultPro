import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { PgDialect } from "drizzle-orm/pg-core";

// No dotenv/setup, network, real database or mutating native operation is
// needed for these unit tests. A separate owned PostgreSQL lane tests SQL.
const route = jest.fn<any>();
const proof = jest.fn<any>();
const credit = jest.fn<any>();
const nativeRoute = jest.fn<any>();
const nativeTransition = jest.fn<any>();
const parentSync = jest.fn<any>();
let results: any[][] = [];
let conditions: any[] = [];
const write = jest.fn(() => { throw new Error("Inspection attempted a write or lock"); });
const select = jest.fn(() => {
  const rows = results.shift();
  if (!rows) throw new Error("Unexpected inspection query");
  const query: any = {
    from: () => query, innerJoin: () => query, where: (condition: any) => { conditions.push(condition); return query; },
    limit: async () => rows, then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
    for: write,
  };
  return query;
});
const tx = { select, insert: write, update: write, delete: write, execute: write };
const transaction = jest.fn<any>(async (callback: any) => callback(tx));

jest.unstable_mockModule("../db", () => ({ db: { transaction } }));
jest.unstable_mockModule("../services/productionRoutingResolver", () => ({ resolveInitialProductionRoute: route }));
jest.unstable_mockModule("../services/productionRoutingService", () => ({ routeLineItemToProduction: nativeRoute }));
jest.unstable_mockModule("../services/proofGateService", () => ({ resolveLineItemProofReleaseGate: proof, assertPhysicalProductionProofGate: write }));
jest.unstable_mockModule("../services/orderCreditHoldService", () => ({
  getOrderCreditHold: credit,
  assertProductionCredit: write,
  isPhysicalProductionDestination: ({ stationKey, stepKey }: any) => !["design", "prepress", "proofing"].includes(stationKey) && !["design", "prepress", "proofing"].includes(stepKey),
}));
jest.unstable_mockModule("../services/lineItemWorkflowService", () => ({ transitionLineItemWorkflowState: nativeTransition, getInitialWorkflowState: write }));
jest.unstable_mockModule("../services/orderWorkflowSyncService", () => ({ syncParentOrderForOperationalChildren: parentSync }));
jest.unstable_mockModule("../services/productionOwnership", () => ({ completeActiveJob: write, findActiveJobForLineItem: write }));
jest.unstable_mockModule("../services/orderProductionGate", () => ({ assertParentOrderInProductionForJob: write }));
jest.unstable_mockModule("../services/canonicalPrepressOperations", () => ({ canonicalPrepressOperations: {} }));
jest.unstable_mockModule("../routes/production.shared", () => ({
  appendEvent: write, getTimerStateForJob: write,
}));

let scheduling: typeof import("../services/productionScheduling");
beforeAll(async () => { scheduling = await import("../services/productionScheduling"); });

const input = { organizationId: "org_1", actorUserId: "staff_1", orderId: "order_1", lineItemIds: ["li_1"] };
const order = { id: input.orderId, state: "open", status: "new", canceledAt: null, updatedAt: new Date("2026-11-30T00:00:00Z") };
const line = (overrides: Record<string, unknown> = {}) => ({
  lineItemId: "li_1", productId: "product_1", productTypeId: "type_1", materialId: null,
  status: "new", workflowState: "new", lineItemRequiresDesignSnapshot: false,
  lineItemRequiresProofApprovalSnapshot: false, lineItemRequiresPrepressSnapshot: false,
  approvedProofVersionId: null, requiresProductionJob: true, workflowIntent: null,
  lineItemRole: "standalone", productionBypassed: false, pbv2SnapshotJson: null,
  updatedAt: new Date("2026-11-30T00:00:00Z"), ...overrides,
});
const released = { allowed: true, approved: false, bypassed: false, requiresProofApproval: false, earlyRelease: null };
const install = (lines = [line()], jobs: any[] = [], parent = order) => { results = [[parent], lines, ...(lines.length ? [jobs] : [])]; };

beforeEach(() => {
  jest.clearAllMocks();
  conditions = [];
  route.mockResolvedValue({ stationKey: "roll", stepKey: "queued", reason: "product_type_requires_prepress_override_false" });
  proof.mockResolvedValue(released);
  credit.mockResolvedValue({ creditHold: { held: false, overrideApplied: false } });
  install();
});

describe("native intake inspection is a non-executable prerequisite", () => {
  test("shares the native route candidate and never claims verified effects", async () => {
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result).toMatchObject({ status: "inspection_only", readOnly: true, executionAvailable: false, input });
    expect(result.lines[0]).toMatchObject({ productionEligible: true, activeOwnerJobIds: [],
      initialRoute: { stationKey: "roll", stepKey: "queued" }, targetWorkflowState: "ready_for_production",
      routingMode: "initial_route", expectedEffects: null, blockers: ["NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] });
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(route).toHaveBeenCalledWith({ organizationId: input.organizationId, productTypeId: "type_1",
      lineItemRequiresDesignSnapshot: false, lineItemRequiresPrepressSnapshot: false, lineItemIsUnprintedCoroplast: false });
    expect(write).not.toHaveBeenCalled();
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(parentSync).not.toHaveBeenCalled();
    expect(scheduling).not.toHaveProperty("executeReviewedProductionIntake");
    expect(scheduling.reviewedProductionIntakePreviewSchema.safeParse({ ...result, executionAvailable: true }).success).toBe(false);
    expect(scheduling.reviewedProductionIntakePreviewSchema.safeParse({ ...result, status: "ready" }).success).toBe(false);
    const ownerPredicate = new PgDialect().sqlToQuery(conditions[2]);
    expect(ownerPredicate.sql).toContain('"production_jobs"."organization_id"');
    expect(ownerPredicate.sql).toContain('"production_jobs"."order_id"');
    expect(ownerPredicate.sql).toContain('"production_jobs"."line_item_id"');
    expect(ownerPredicate.params).toEqual([input.organizationId, input.orderId, "li_1"]);
  });

  test("preserves every explicit line in the requested order, not query order", async () => {
    install([line(), line({ lineItemId: "li_2", productTypeId: "type_2" })]);
    route.mockImplementation(async ({ productTypeId }: any) => ({ stationKey: productTypeId === "type_2" ? "flatbed" : "roll", stepKey: "queued", reason: "configured" }));
    const result = await scheduling.previewReviewedProductionIntake({ ...input, lineItemIds: ["li_2", "li_missing", "li_1"] });
    expect(result.lines.map(row => row.lineItemId)).toEqual(["li_2", "li_missing", "li_1"]);
    expect(result.lines.map(row => row.initialRoute?.stationKey ?? null)).toEqual(["flatbed", null, "roll"]);
    expect(result.lines[1]).toMatchObject({ productionEligible: null, initialRoute: null,
      blockers: ["LINE_ITEM_UNAVAILABLE_IN_ORDER", "NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] });
  });

  test("does not query or expose jobs when requested lines cannot be verified", async () => {
    install([]);
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(select).toHaveBeenCalledTimes(2);
    expect(result.lines[0].activeOwnerJobIds).toEqual([]);
    expect(route).not.toHaveBeenCalled();
    expect(proof).not.toHaveBeenCalled();
    expect(credit).not.toHaveBeenCalled();
  });

  test("proof-first intake reports the workflow handoff rather than promising a physical owner", async () => {
    install([line({ lineItemRequiresProofApprovalSnapshot: true })]);
    proof.mockResolvedValue({ ...released, allowed: false, requiresProofApproval: true });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0]).toMatchObject({ initialRoute: { stationKey: "roll" }, targetWorkflowState: "awaiting_proof_approval",
      routingMode: "proof_workflow", proofRelease: { allowed: false }, credit: null, expectedEffects: null });
    expect(result.lines[0].blockers).not.toContain("PROOF_APPROVAL_REQUIRED");
    expect(credit).not.toHaveBeenCalled();
    expect(nativeTransition).not.toHaveBeenCalled();
  });

  test("Design remains before proof and credit, using the same scheduling branch", async () => {
    install([line({ lineItemRequiresDesignSnapshot: true, lineItemRequiresProofApprovalSnapshot: true })]);
    route.mockResolvedValue({ stationKey: "design", stepKey: "design", reason: "line_item_requires_design_snapshot_true" });
    proof.mockResolvedValue({ ...released, allowed: false, requiresProofApproval: true });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0]).toMatchObject({ targetWorkflowState: "needs_design", routingMode: "initial_route", credit: null });
    expect(result.lines[0].blockers).not.toContain("PROOF_APPROVAL_REQUIRED");
    expect(credit).not.toHaveBeenCalled();
  });

  test("native proof authority is reported instead of approved-ID-only approval", async () => {
    // A saved ID alone does not release a stale/current-revision proof.
    install([line({ lineItemRequiresProofApprovalSnapshot: true, approvedProofVersionId: "old_proof" })]);
    proof.mockResolvedValue({ ...released, allowed: false, requiresProofApproval: true });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].blockers).toContain("PROOF_APPROVAL_REQUIRED");
    expect(result.lines[0].proofRelease?.allowed).toBe(false);
  });

  test("reports native early release and credit override as evidence, not new prohibitions", async () => {
    proof.mockResolvedValue({ ...released, requiresProofApproval: true, earlyRelease: { id: "release_1" } });
    credit.mockResolvedValue({ creditHold: { held: false, overrideApplied: true } });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0]).toMatchObject({ proofRelease: { allowed: true, earlyReleaseId: "release_1" }, credit: { held: false, overrideApplied: true } });
    expect(result.lines[0].blockers).toEqual(["NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"]);
  });

  test("reports a physical credit hold without trying to clear it", async () => {
    credit.mockResolvedValue({ creditHold: { held: true, overrideApplied: false } });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].blockers).toContain("PRODUCTION_CREDIT_HOLD");
    expect(write).not.toHaveBeenCalled();
  });

  test("reports competing owners and preserves all native terminal spellings", async () => {
    install([line()], ["done", "void", "canceled", "cancelled", "queued", "in_progress"].map((status, index) => ({
      id: `job_${index}`, lineItemId: "li_1", orderId: input.orderId, status, stationKey: "roll", stepKey: "queued", updatedAt: order.updatedAt,
    })));
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].activeOwnerJobIds).toEqual(["job_4", "job_5"]);
    expect(result.lines[0].historicalJobCount).toBe(4);
    expect(result.lines[0].blockers).toEqual(["NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"]);
    expect(nativeRoute).not.toHaveBeenCalled();
  });

  test.each([
    { productionBypassed: true }, { lineItemRole: "parent" }, { requiresProductionJob: false }, { workflowIntent: "service_fee" },
  ])("uses native eligibility without routing ineligible %j", async overrides => {
    install([line(overrides)]);
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].productionEligible).toBe(false);
    expect(result.lines[0].blockers).toContain("LINE_ITEM_NON_PRODUCTION_OR_BYPASSED");
    expect(route).not.toHaveBeenCalled();
  });

  test("reports cancellation without suggesting a restoration or parent completion", async () => {
    install([line()], [], { ...order, state: "canceled" });
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].blockers).toContain("ORDER_CANCELLED");
    expect(result.lines[0].expectedEffects).toBeNull();
    expect(route).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  test("shares the native finished-outside-intake skip rather than proposing new work", async () => {
    install([line({ workflowState: "completed", status: "complete", standaloneProductionCompletedQuantity: 3 })]);
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0].blockers).toContain("LINE_ITEM_COMPLETED_OUTSIDE_INTAKE");
    expect(result.lines[0].initialRoute).toBeNull();
    expect(route).not.toHaveBeenCalled();
    expect(nativeRoute).not.toHaveBeenCalled();
  });

  test("resolver/gate errors remain unavailable with no fabricated fallback or SQL detail", async () => {
    route.mockRejectedValue(new Error("private database diagnostic"));
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result.lines[0]).toMatchObject({ initialRoute: null, targetWorkflowState: null,
      blockers: ["NATIVE_ROUTING_OR_GATE_INSPECTION_UNAVAILABLE", "NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] });
    expect(JSON.stringify(result)).not.toContain("private database diagnostic");
  });

  test("missing/foreign Order fails before line lookup", async () => {
    results = [[]];
    await expect(scheduling.previewReviewedProductionIntake(input)).rejects.toMatchObject({ code: "ORDER_NOT_FOUND", statusCode: 404 });
    expect(select).toHaveBeenCalledTimes(1);
  });

  test.each([
    { lineItemIds: [] }, { lineItemIds: ["li_1", "li_1"] }, { orderId: "" }, { actorUserId: "" },
    { lineItemIds: Array.from({ length: 26 }, (_, index) => `li_${index}`) }, { stationKey: "flatbed" }, { orderIds: ["order_1", "order_2"] },
  ])("rejects non-explicit or expanded input %j before I/O", async override => {
    await expect(scheduling.previewReviewedProductionIntake({ ...input, ...override } as any)).rejects.toThrow();
    expect(transaction).not.toHaveBeenCalled();
  });

  test("inspection fingerprint changes with native route, gate, ownership and source versions", async () => {
    const first = await scheduling.previewReviewedProductionIntake(input);
    install();
    const unchanged = await scheduling.previewReviewedProductionIntake(input);
    expect(unchanged.fingerprint).toBe(first.fingerprint);
    install([line({ updatedAt: new Date("2026-11-30T01:00:00Z") })]);
    const updated = await scheduling.previewReviewedProductionIntake(input);
    expect(updated.fingerprint).not.toBe(first.fingerprint);
    install();
    route.mockResolvedValue({ stationKey: "flatbed", stepKey: "queued", reason: "configured" });
    expect((await scheduling.previewReviewedProductionIntake(input)).fingerprint).not.toBe(first.fingerprint);
    expect(first.executionAvailable).toBe(false); // fingerprint is NOT a GO token
  });
});

describe("shared route extraction preserves ordinary staff scheduling", () => {
  const schedule = async (items: ReturnType<typeof line>[], routeFn: any, failLineId?: string) => {
    const updates: any[] = [];
    const events: any[] = [];
    const localTx = { update: () => ({ set: (value: any) => ({ where: async () => { updates.push(value); } }) }) };
    const result = await scheduling.scheduleOrderLineItemsForProduction({
      organizationId: input.organizationId, orderId: input.orderId, lineItemIds: items.map(item => item.lineItemId), actorUserId: input.actorUserId,
      traceId: "shared_native_trace", loadRoutingRules: async () => ({ source: "fixture", rules: [] }), appendEvent: async () => undefined,
      loadLineItemsForSchedulingFn: async () => ({ orderExists: true, lineItemRecords: items as any }),
      transactionRunner: { transaction: async <T>(callback: (value: any) => Promise<T>) => callback(localTx) },
      resolveInitialProductionRouteFn: routeFn,
      routeLineItemToProductionFn: async (value: any) => {
        events.push(value);
        if (value.lineItemId === failLineId) throw Object.assign(new Error("fixture route rejected"), { code: "FIXTURE_REJECTED" });
        return { outcome: "created", jobId: `job_${value.lineItemId}`, stationKey: value.stationKey, stepKey: value.stepKey, status: "queued",
          stationId: null, ignoredDueToDone: false, ignoredDueToExistingRouting: false };
      },
      transitionLineItemWorkflowStateFn: async (_tx: any, value: any) => {
        events.push(value);
        return { activeOwnerJobId: "job_proof", activeOwnerStationKey: "prepress", activeOwnerStepKey: "prepress", ownershipAction: "created" } as any;
      },
    });
    return { result, updates, events };
  };

  test.each([
    ["design", "design", "needs_design", "new"],
    ["prepress", "queued", "ready_for_prepress", "new"],
    ["roll", "queued", "ready_for_production", "in_production"],
  ])("keeps native %s/%s destination and lifecycle", async (stationKey, stepKey, workflowState, status) => {
    const resolver = jest.fn<any>(async () => ({ stationKey, stepKey, reason: "native_fixture" }));
    const { result, updates, events } = await schedule([line()], resolver);
    expect(result.data.createdJobCount).toBe(1);
    expect(result.data.scheduled[0]).toMatchObject({ stationKey, stepKey, routingReason: "native_fixture" });
    expect(updates).toEqual([{ workflowState, status, updatedAt: expect.any(Date) }]);
    expect(events[0]).toMatchObject({ organizationId: input.organizationId, orderId: input.orderId, lineItemId: "li_1", stationKey, stepKey });
    const candidate = await scheduling.resolveProductionSchedulingCandidate(input.organizationId, line(), resolver);
    expect(candidate.targetWorkflowState).toBe(workflowState);
  });

  test("keeps the existing proof-first actor, trace, workflow transition and actual owner", async () => {
    const resolver = async () => ({ stationKey: "roll", stepKey: "queued", reason: "configured" });
    const { result, updates, events } = await schedule([line({ lineItemRequiresProofApprovalSnapshot: true })], resolver);
    expect(result.data.scheduled[0]).toMatchObject({ stationKey: "prepress", stepKey: "prepress", productionJobId: "job_proof", routingReason: "proof_required_first_stage" });
    expect(updates).toEqual([]);
    expect(events).toEqual([expect.objectContaining({ organizationId: input.organizationId, lineItemId: "li_1", toState: "awaiting_proof_approval",
      actorUserId: input.actorUserId, metadata: { source: "production_intake", traceId: "shared_native_trace", routingReason: "proof_required_first_stage" } })]);
  });

  test("keeps native per-line partial results rather than claiming atomic reviewed success", async () => {
    const { result } = await schedule([line(), line({ lineItemId: "li_fail" })], async () => ({ stationKey: "roll", stepKey: "queued", reason: "configured" }), "li_fail");
    expect(result.success).toBe(true);
    expect(result.data.createdJobCount).toBe(1);
    expect(result.data.scheduled).toHaveLength(1);
    expect(result.data.failed).toEqual([expect.objectContaining({ lineItemId: "li_fail", code: "FIXTURE_REJECTED", step: "route_line_item_to_production" })]);
  });
});

describe("canonical native inspection wrapper", () => {
  test("returns the same non-executable preview without creating business effects", async () => {
    const { canonicalProductionOperations } = await import("../services/canonicalProductionOperations");
    const direct = await scheduling.previewReviewedProductionIntake(input);
    install();
    const wrapped = await canonicalProductionOperations.previewIntakeLineItems(input);
    expect(wrapped).toEqual(direct);
    expect(wrapped.executionAvailable).toBe(false);
    expect(wrapped.lines[0].expectedEffects).toBeNull();
    expect(wrapped).not.toHaveProperty("plan");
    expect(wrapped).not.toHaveProperty("productionIntakeSessionId");
    expect(canonicalProductionOperations).not.toHaveProperty("intakeReviewedLineItems");
    expect(write).not.toHaveBeenCalled();
    expect(nativeRoute).not.toHaveBeenCalled();
  });
});
