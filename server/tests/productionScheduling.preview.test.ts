import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { PgDialect } from "drizzle-orm/pg-core";
import express from "express";
import request from "supertest";
import { z } from "zod";

// No dotenv/setup, network, real database or mutating native operation is
// needed for these unit tests. A separate owned PostgreSQL lane tests SQL.
const route = jest.fn<any>();
const proof = jest.fn<any>();
const credit = jest.fn<any>();
const nativeRoute = jest.fn<any>();
const nativeTransition = jest.fn<any>();
const parentSync = jest.fn<any>();
const pill = jest.fn<any>();
let allowWrites = false;
let results: any[][] = [];
let conditions: any[] = [];
const write = jest.fn(() => { throw new Error("Inspection attempted a write or lock"); });
const select = jest.fn(() => {
  const rows = results.shift();
  if (!rows) throw new Error("Unexpected inspection query");
  const query: any = {
    from: () => query, innerJoin: () => query, leftJoin: () => query, orderBy: () => query, where: (condition: any) => { conditions.push(condition); return query; },
    limit: () => query, then: (resolve: any, reject: any) => Promise.resolve(rows).then(resolve, reject),
    for: () => { if (!allowWrites) write(); return query; },
  };
  return query;
});
const updates: any[] = [];
const executeSql = jest.fn<any>(async (value: any) => {
  const query = new PgDialect().sqlToQuery(value);
  if (query.sql.includes("for share")) { if (!allowWrites) write(); return { rows: [] }; }
  return { rows: [{ id: "station_1", key: query.params[query.params.length - 1], active: true, stepKey: query.params[query.params.length - 3], stepActive: true, stepUpdatedAt: "2026-11-30" }] };
});
const tx = { select, insert: write, update: () => ({ set: (value: any) => ({ where: async () => { if (!allowWrites) write(); updates.push(value); } }) }), delete: write, execute: executeSql };
const transaction = jest.fn<any>(async (callback: any) => callback(tx));

jest.unstable_mockModule("../db", () => ({ db: { transaction, select } }));
jest.unstable_mockModule("../tenantContext", () => ({ getRequestOrganizationId: (req: any) => req.organizationId, DEFAULT_ORGANIZATION_ID: "default" }));
jest.unstable_mockModule("../services/productionMapService", () => ({ ensureProductionMapForOrg: write }));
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
jest.unstable_mockModule("../services/workflowStatusPillService", () => ({ applyWorkflowStatusPillFailSoft: pill }));
jest.unstable_mockModule("../services/productionOwnership", () => ({ completeActiveJob: write, findActiveJobForLineItem: write }));
jest.unstable_mockModule("../services/orderProductionGate", () => ({ assertParentOrderInProductionForJob: write }));
jest.unstable_mockModule("../services/canonicalPrepressOperations", () => ({ canonicalPrepressOperations: {} }));
jest.unstable_mockModule("../routes/production.shared", () => ({
  appendEvent: write, getTimerStateForJob: write, toSeconds: write,
  createProductionStationStep: write, ensureActiveStationExists: write, getActiveProductionStationsForOrganization: write,
  getProductionConfigForOrganization: write, getProductionLineItemStatusRulesForOrganization: write,
  getProductionStationStepKeysForStation: write, getProductionStationStepState: write, getProductionStationStepsForOrganization: write,
  loadProductionLineItemStatusRulesForOrganization: write, normalizeProductionStepKey: write, normalizeProductionStepLabel: write,
  productionLineItemStatusRulesSchema: z.array(z.object({id:z.string()}).strict()), productionManagedStepTriggerSchema: z.object({}),
  reorderProductionStationSteps: write, setProductionLineItemStatusRulesForOrganization: write, updateProductionStationStep: write,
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
  allowWrites = false;
  updates.length = 0;
  route.mockResolvedValue({ stationKey: "roll", stepKey: "queued", reason: "product_type_requires_prepress_override_false" });
  proof.mockResolvedValue(released);
  credit.mockResolvedValue({ creditHold: { held: false, overrideApplied: false } });
  install();
});

describe("native intake review shares executable validation", () => {
  test("shares the native route candidate without mutating business state", async () => {
    const result = await scheduling.previewReviewedProductionIntake(input);
    expect(result).toMatchObject({ status: "reviewed", readOnly: true, executionAvailable: true, input });
    expect(result.lines[0]).toMatchObject({ productionEligible: true, activeOwnerJobIds: [],
      initialRoute: { stationKey: "roll", stepKey: "queued" }, targetWorkflowState: "ready_for_production",
      routingMode: "initial_route", expectedEffects: { action: "create_owner", stationKey: "roll", stepKey: "queued" }, blockers: [] });
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "repeatable read", accessMode: "read only" });
    expect(route).toHaveBeenCalledWith({ organizationId: input.organizationId, productTypeId: "type_1",
      executor: tx, lineItemRequiresDesignSnapshot: false, lineItemRequiresPrepressSnapshot: false, lineItemIsUnprintedCoroplast: false });
    expect(write).not.toHaveBeenCalled();
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(parentSync).not.toHaveBeenCalled();
    expect(scheduling).toHaveProperty("executeReviewedProductionIntake");
    expect(scheduling.reviewedProductionIntakePreviewSchema.safeParse({ ...result, executionAvailable: false }).success).toBe(false);
    expect(scheduling.reviewedProductionIntakePreviewSchema.safeParse({ ...result, status: "ready" }).success).toBe(false);
    const ownerPredicate = new PgDialect().sqlToQuery(conditions[2]);
    expect(ownerPredicate.sql).toContain('"production_jobs"."organization_id"');
    expect(ownerPredicate.sql).toContain('"production_jobs"."line_item_id"');
    expect(ownerPredicate.params).toEqual([input.organizationId, "li_1"]);
  });

  test("preserves every explicit line in the requested order, not query order", async () => {
    install([line(), line({ lineItemId: "li_2", productTypeId: "type_2" })]);
    route.mockImplementation(async ({ productTypeId }: any) => ({ stationKey: productTypeId === "type_2" ? "flatbed" : "roll", stepKey: "queued", reason: "configured" }));
    const result = await scheduling.previewReviewedProductionIntake({ ...input, lineItemIds: ["li_2", "li_missing", "li_1"] });
    expect(result.lines.map(row => row.lineItemId)).toEqual(["li_2", "li_missing", "li_1"]);
    expect(result.lines.map(row => row.initialRoute?.stationKey ?? null)).toEqual(["flatbed", null, "roll"]);
    expect(result.lines[1]).toMatchObject({ productionEligible: null, initialRoute: null,
      blockers: ["LINE_ITEM_UNAVAILABLE_IN_ORDER"] });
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
      routingMode: "proof_workflow", proofRelease: { allowed: false }, credit: null,
      expectedEffects: { action: "create_owner", stationKey: "prepress", stepKey: "prepress", workflowState: "awaiting_proof_approval" } });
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
    expect(result.lines[0].blockers).toEqual([]);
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
    expect(result.lines[0].blockers).toEqual(["COMPETING_ACTIVE_OWNERS", "NATIVE_EXACT_REUSE_UNVERIFIABLE"]);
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
      blockers: ["NATIVE_ROUTING_OR_GATE_INSPECTION_UNAVAILABLE"] });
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
    expect(first.executionAvailable).toBe(true); // fingerprint is NOT a GO token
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

describe("canonical native review wrapper", () => {
  test("returns the same executable preview without creating business effects", async () => {
    const { canonicalProductionOperations } = await import("../services/canonicalProductionOperations");
    const direct = await scheduling.previewReviewedProductionIntake(input);
    install();
    const wrapped = await canonicalProductionOperations.previewIntakeLineItems(input);
    expect(wrapped).toEqual(direct);
    expect(wrapped.executionAvailable).toBe(true);
    expect(wrapped.lines[0].expectedEffects?.action).toBe("create_owner");
    expect(wrapped).not.toHaveProperty("plan");
    expect(wrapped).not.toHaveProperty("productionIntakeSessionId");
    expect(canonicalProductionOperations).toHaveProperty("intakeReviewedLineItems");
    expect(write).not.toHaveBeenCalled();
    expect(nativeRoute).not.toHaveBeenCalled();
  });
});

describe("reviewed native per-line execution", () => {
  const staffApp = async () => {
    const { registerProductionConfigRoutes } = await import("../routes/productionConfig.routes");
    const app = express();
    app.use(express.json());
    const passthrough = (req: any, _res: any, next: any) => { req.organizationId = input.organizationId; req.orgRole = 'employee'; req.user = { id: input.actorUserId }; next(); };
    registerProductionConfigRoutes(app, { isAuthenticated: passthrough, tenantContext: passthrough, isAdminOrOwner: passthrough,
      assertInternalUser: (req, res) => { if (!req.headers["x-portal"]) return true; res.status(403).json({ error: "Internal staff required" }); return false; } });
    return app;
  };
  const primeExecution = (items: any[], jobs: any[] = [], parent = order) => {
    allowWrites = true;
    results = [];
    for (const item of items) results.push([{ id: item.lineItemId }], [parent], [item], jobs.filter(job => job.lineItemId === item.lineItemId),
      ...(item.workflowState === "on_hold" ? [] : [[item], [item], jobs.some(job => job.lineItemId === item.lineItemId) ? jobs.filter(job => job.lineItemId === item.lineItemId) : [{
        id: item.lineItemRequiresProofApprovalSnapshot ? "proof_owner" : `job_${item.lineItemId}`, orderId: input.orderId, status: "queued",
        stationKey: item.lineItemRequiresProofApprovalSnapshot ? "prepress" : "roll", stepKey: item.lineItemRequiresProofApprovalSnapshot ? "prepress" : "queued",
      }]]));
    nativeRoute.mockImplementation(async (args: any) => {
      const owner = jobs.find(job => job.lineItemId === args.lineItemId);
      return { jobId: owner?.id ?? `job_${args.lineItemId}`, outcome: owner ? "existing" : "created", stationKey: args.stationKey,
        stepKey: args.stepKey, status: owner?.status ?? "queued", ignoredDueToDone: false };
    });
    nativeTransition.mockResolvedValue({ activeOwnerJobId: "proof_owner", activeOwnerStationKey: "prepress", activeOwnerStepKey: "prepress", ownershipAction: "created" });
    pill.mockResolvedValue({ status: "skipped", reason: "mapping_missing" });
  };

  test("executes the exact reviewed route and calls the shared native pill once after commit", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed).toEqual([]);
    expect(result.data.scheduled).toEqual([expect.objectContaining({ productionJobId: "job_li_1", stationKey: "roll", stepKey: "queued", reused: false })]);
    expect(updates).toEqual([{ workflowState: "ready_for_production", status: "in_production", updatedAt: expect.any(Date) }]);
    expect(nativeRoute).toHaveBeenCalledWith(expect.objectContaining({ tx, actorUserId: input.actorUserId }));
    expect(pill).toHaveBeenCalledTimes(1);
    expect(result.postcommit).toEqual({ status: "skipped", reason: "mapping_missing" });
  });

  test("proof-first uses the actual native workflow owner, not the initial physical route", async () => {
    const item = line({ lineItemRequiresProofApprovalSnapshot: true });
    install([item]);
    proof.mockResolvedValue({ ...released, allowed: false, requiresProofApproval: true });
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([item]);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed).toEqual([]);
    expect(result.data.scheduled[0]).toMatchObject({ productionJobId: "proof_owner", stationKey: "prepress", stepKey: "prepress" });
    expect(nativeTransition).toHaveBeenCalledWith(tx, expect.objectContaining({ toState: "awaiting_proof_approval", actorUserId: input.actorUserId }));
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  test("certifiable existing owner reuse runs the same native scheduler and reads back the actual owner", async () => {
    const item = line({ workflowState: "ready_for_production", status: "in_production" });
    const jobs = [{ id: "old_owner", lineItemId: "li_1", orderId: input.orderId, status: "in_progress", stationKey: "roll", stepKey: "queued", updatedAt: order.updatedAt }];
    install([item], jobs);
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    expect(reviewed.lines[0].expectedEffects).toMatchObject({ action: "reuse_owner", stationKey: "roll", workflowState: "ready_for_production" });
    primeExecution([item], jobs);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed).toEqual([]);
    expect(result.data.existingJobCount).toBe(1);
    expect(result.data.scheduled[0]).toMatchObject({ productionJobId: "old_owner", stationKey: "roll", stepKey: "queued", reused: true });
    expect(nativeRoute).toHaveBeenCalledTimes(1);
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(updates).toEqual([{ workflowState: "ready_for_production", status: "in_production", updatedAt: expect.any(Date) }]);
  });

  test("progressed owner reuse declines exact review rather than synthesizing a receipt or regressing workflow", async () => {
    const item = line({ workflowState: "in_prepress", status: "in_production" });
    const jobs = [{ id: "progressed_owner", lineItemId: "li_1", orderId: input.orderId, status: "in_progress", stationKey: "prepress", stepKey: "prepress", updatedAt: order.updatedAt }];
    install([item], jobs);
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    expect(reviewed.lines[0].blockers).toContain("NATIVE_EXACT_REUSE_UNVERIFIABLE");
    expect(reviewed.lines[0].expectedEffects).toBeNull();
    primeExecution([item], jobs);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed[0].code).toBe("NATIVE_EXACT_REUSE_UNVERIFIABLE");
    expect(result.data.scheduled).toEqual([]);
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(updates).toEqual([]);
  });

  test("held review is blocked until explicit native resume, including staff scheduling", async () => {
    const held = line({ workflowState: "on_hold" });
    install([held]);
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    expect(reviewed.lines[0].blockers).toContain("LINE_ITEM_ON_HOLD");
    primeExecution([held]);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed[0].code).toBe("LINE_ITEM_ON_HOLD");
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
    results = [[order], [held], []];
    allowWrites = false;
    const staffPreview = await scheduling.previewReviewedProductionIntake(input);
    expect(staffPreview.lines[0].blockers).toEqual(reviewed.lines[0].blockers);
  });

  test.each([
    { updatedAt: new Date("2026-12-01T00:00:00Z") }, { productionBypassed: true }, { workflowState: "on_hold" },
    { productTypeId: "changed_type" }, { requiresProductionJob: false },
  ])("rejects changed reviewed selected line before mutation: %j", async changes => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line(changes)]);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed[0].code).toBe("INTAKE_REVIEW_STALE");
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
  });

  test("rejects a route/config change even if the old route remains configured", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    route.mockResolvedValue({ stationKey: "flatbed", stepKey: "queued", reason: "configured" });
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed[0].code).toBe("INTAKE_REVIEW_STALE");
    expect(nativeRoute).not.toHaveBeenCalled();
  });

  test("reviewed execution cannot certify a legacy name-inferred route", async () => {
    route.mockResolvedValue({ stationKey: "roll", stepKey: "queued", reason: "product_type_name_inferred_station" });
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    expect(reviewed.lines[0].blockers).toContain("NATIVE_EXACT_ROUTE_UNVERIFIABLE");
    expect(reviewed.lines[0].expectedEffects).toBeNull();
    primeExecution([line()]);
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.scheduled).toEqual([]);
    expect(result.data.failed[0].code).toBe("NATIVE_EXACT_ROUTE_UNVERIFIABLE");
    expect(nativeRoute).not.toHaveBeenCalled();
  });

  test("a native execution destination mismatch rolls back that line, never reports success", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    nativeRoute.mockResolvedValue({ jobId: "unexpected", outcome: "existing", stationKey: "cnc", stepKey: "queued", status: "queued" });
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed[0].code).toBe("INTAKE_OWNER_CHANGED");
    expect(result.data.scheduled).toEqual([]);
    expect(updates).toEqual([]);
    expect(pill).not.toHaveBeenCalled();
  });

  test("partial commit semantics retain a successful line when another native route rejects", async () => {
    const second = line({ lineItemId: "li_2" });
    const multiInput = { ...input, lineItemIds: ["li_1", "li_2"] };
    install([line(), second]);
    const reviewed = await scheduling.previewReviewedProductionIntake(multiInput);
    primeExecution([line(), second]);
    nativeRoute.mockImplementation(async (args: any) => {
      if (args.lineItemId === "li_2") throw Object.assign(new Error("native second line failed"), { code: "NATIVE_SECOND_FAILED" });
      return { jobId: "job_li_1", outcome: "created", stationKey: "roll", stepKey: "queued", status: "queued" };
    });
    const result = await scheduling.executeReviewedProductionIntake({ input: multiInput, reviewed });
    expect(result.data.scheduled).toEqual([expect.objectContaining({ lineItemId: "li_1", productionJobId: "job_li_1" })]);
    expect(result.data.failed).toEqual([expect.objectContaining({ lineItemId: "li_2", code: "NATIVE_SECOND_FAILED" })]);
    expect(pill).toHaveBeenCalledTimes(1);
    expect(pill).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ lineItemIds: ["li_1"] }) }));
  });

  test("caller receipt hook executes in native tx and can replay without stale revalidation or duplicate pill", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    let receipt: any;
    const hook = jest.fn<any>(async (context: any) => {
      expect(context.tx).toBe(tx);
      receipt = receipt ?? await context.execute();
      return receipt;
    });
    const first = await scheduling.executeReviewedProductionIntake({ input, reviewed, perLineTransactionHook: hook });
    const nativeCalls = nativeRoute.mock.calls.length;
    results = []; // replay must read its receipt, not current business state
    const replay = await scheduling.executeReviewedProductionIntake({ input, reviewed, perLineTransactionHook: hook });
    expect(replay.data).toEqual(first.data);
    expect(replay.postcommit).toEqual({ status: "skipped", reason: "no_new_line_commit" });
    expect(nativeRoute).toHaveBeenCalledTimes(nativeCalls);
    expect(pill).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledTimes(2);
  });

  test("postcommit native hook failure does not convert committed scheduling into a false failure", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    pill.mockRejectedValue(new Error("native hook unavailable"));
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.scheduled).toHaveLength(1);
    expect(result.data.failed).toEqual([]);
    expect(result.postcommit).toEqual({ status: "unavailable", reason: "native_status_pill_unavailable" });
  });

  test("retries only an aborted PostgreSQL serialization transaction and applies one postcommit hook", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    transaction.mockClear();
    transaction.mockRejectedValueOnce(Object.assign(new Error("serialization aborted"), { code: "40001" }));
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(result.data.failed).toEqual([]);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(transaction).toHaveBeenLastCalledWith(expect.any(Function), { isolationLevel: "serializable" });
    expect(nativeRoute).toHaveBeenCalledTimes(1);
    expect(pill).toHaveBeenCalledTimes(1);
  });

  test("bounded PostgreSQL abort retries leave the line failed rather than fabricate completion", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    primeExecution([line()]);
    transaction.mockClear();
    for (let attempt = 0; attempt < 3; attempt++) transaction.mockRejectedValueOnce(Object.assign(new Error("serialization aborted"), { code: "40001" }));
    const result = await scheduling.executeReviewedProductionIntake({ input, reviewed });
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(result.data.failed[0].code).toBe("40001");
    expect(result.data.scheduled).toEqual([]);
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
  });

  test("rejects actor/tenant/order/selection rebinding before opening a transaction", async () => {
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    transaction.mockClear();
    await expect(scheduling.executeReviewedProductionIntake({ input: { ...input, actorUserId: "other" }, reviewed })).rejects.toMatchObject({ code: "INTAKE_REVIEW_SCOPE_CHANGED" });
    expect(transaction).not.toHaveBeenCalled();
  });

  test("ordinary authenticated staff schedule uses the same native execute and one postcommit hook", async () => {
    const app = await staffApp();
    primeExecution([line()]);
    results = [[order], [line()], [{ id: "li_1" }], [line()], [order], [line()]];
    const response = await request(app).post(`/api/orders/${input.orderId}/production/schedule`).send({ lineItemIds: input.lineItemIds }).expect(200);
    expect(response.body.data.createdJobCount).toBe(1);
    expect(response.body.data.failed).toEqual([]);
    expect(pill).toHaveBeenCalledTimes(1);
  });

  test("ordinary staff schedule cannot resume a held line implicitly", async () => {
    const app = await staffApp();
    const held = line({ workflowState: "on_hold" });
    primeExecution([held]);
    results = [[order], [held], [{ id: "li_1" }], [held]];
    const response = await request(app).post(`/api/orders/${input.orderId}/production/schedule`).send({ lineItemIds: input.lineItemIds }).expect(200);
    expect(response.body.data.failed[0].code).toBe("LINE_ITEM_ON_HOLD");
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
  });

  test("ordinary single-line staff intake also rejects hold under the shared native lock", async () => {
    const app = await staffApp();
    allowWrites = true;
    results = [[{id:"li_1"}],[{ id: "li_1", orderId: input.orderId, requiresDesign: false, requiresProofApproval: false, requiresPrepress: false }],
      [{ id: "li_1" }], [{ workflowState: "on_hold" }]];
    const response = await request(app).post("/api/production/intake/from-line-item/li_1").send({}).expect(409);
    expect(response.body.code).toBe("LINE_ITEM_ON_HOLD");
    expect(nativeTransition).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
  });

  test("ordinary staff scheduling preserves original nonproduction skipping without reviewed-only guards", async () => {
    const app = await staffApp();
    results = [[order], [line({ requiresProductionJob: false })]];
    const response = await request(app).post(`/api/orders/${input.orderId}/production/schedule`).send({ lineItemIds: input.lineItemIds }).expect(200);
    expect(response.body.data.skippedNonProductionCount).toBe(1);
    expect(response.body.data.failed).toEqual([]);
    expect(nativeRoute).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(pill).not.toHaveBeenCalled();
  });

  test("ordinary scheduler preserves native nullable actor and does not impose reviewed route/history limits", async () => {
    allowWrites = true;
    const progressed = line({ workflowState: "in_finishing" });
    results = [[order], [progressed], [{ id: "li_1" }], [progressed], [order], [progressed]];
    nativeRoute.mockResolvedValue({ jobId: "old_terminal", outcome: "existing", stationKey: "roll", stepKey: "queued", status: "done", ignoredDueToDone: true });
    const result = await scheduling.scheduleOrderLineItemsForProduction({ organizationId: input.organizationId, orderId: input.orderId, lineItemIds: input.lineItemIds });
    expect(result.data.existingJobCount).toBe(1);
    expect(result.data.failed).toEqual([]);
    expect(nativeRoute).toHaveBeenCalledWith(expect.objectContaining({ actorUserId: null }));
    expect(updates).toHaveLength(1);
    expect(pill).not.toHaveBeenCalled();
  });

  test("staff preview and explicit execute use the actual native review schema and authenticated scope", async () => {
    const app = await staffApp();
    const preview = await request(app).post(`/api/orders/${input.orderId}/production/intake/preview`).send({ lineItemIds: input.lineItemIds }).expect(200);
    expect(preview.body.data).toMatchObject({ status: "reviewed", executionAvailable: true, input });
    primeExecution([line()]);
    const response = await request(app).post(`/api/orders/${input.orderId}/production/intake/execute`).send({ reviewed: preview.body.data }).expect(200);
    expect(response.body.data.createdJobCount).toBe(1);
    expect(pill).toHaveBeenCalledTimes(1);
  });

  test("staff endpoints reject portal access and scope-forged review before native writes", async () => {
    const app = await staffApp();
    await request(app).post(`/api/orders/${input.orderId}/production/intake/preview`).set("x-portal", "true").send({ lineItemIds: input.lineItemIds }).expect(403);
    expect(transaction).not.toHaveBeenCalled();
    const reviewed = await scheduling.previewReviewedProductionIntake(input);
    transaction.mockClear();
    await request(app).post(`/api/orders/foreign-order/production/intake/execute`).send({ reviewed }).expect(409);
    expect(transaction).not.toHaveBeenCalled();
  });
});
