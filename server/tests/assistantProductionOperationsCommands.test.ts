import { beforeAll, describe, expect, it, jest } from "@jest/globals";
const db = {};
jest.unstable_mockModule("../db", () => ({ db }));
jest.mock("../db", () => ({ db }));
import { assistantProductionCommandAllowlist, createProductionAssistantCommandRegistry } from "../services/assistant/execution/commandRegistry";
import type { executeReviewedProductionIntake, ReviewedProductionIntakeInput, ReviewedProductionIntakePreview } from "../services/productionScheduling";
import type { verifyNativeReadAuthority } from "../services/assistant/orderFulfillmentReadinessRead";
type Commands = typeof import("../services/assistant/execution/productionOperationsCommands");
type Operations = typeof import("../services/assistant/productionOperationsService");
let createProductionOperationCommandDefinition: Commands["createProductionOperationCommandDefinition"], createProductionOperationExecutionCommand: Commands["createProductionOperationExecutionCommand"], productionOperationInputSchema: Commands["productionOperationInputSchema"];
let productionOperationCommandNames: Operations["productionOperationCommandNames"], ProductionOperationsService: Operations["ProductionOperationsService"];
let native: typeof import("../services/canonicalProductionOperations")["canonicalProductionOperations"];
beforeAll(async () => {
  ({ createProductionOperationCommandDefinition, createProductionOperationExecutionCommand, productionOperationInputSchema } = await import("../services/assistant/execution/productionOperationsCommands"));
  ({ productionOperationCommandNames, ProductionOperationsService } = await import("../services/assistant/productionOperationsService"));
  ({ canonicalProductionOperations: native } = await import("../services/canonicalProductionOperations"));
});

const fingerprint = "d".repeat(64);
const service: any = { revalidateProposal: async () => ({ valid: true, proposal: { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint, summary: "Route selected line item.", sourceLinks: [{ label: "Open order", href: "/orders/order_1" }] } }), executeConfirmed: async () => ({ sourceLinks: [], summary: "Routed." }) };
describe("assistant production operations commands", () => {
  const ref = { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint };
  const scope = { organizationId: "org_1", actorUserId: "user_1", commandName: "production.intake_line_items" as const };
  const legacy = { id: ref.productionIntakeSessionId, organizationId: scope.organizationId, userId: scope.actorUserId,
    commandName: scope.commandName, status: "created", proposalFingerprint: fingerprint,
    intakeJson: { command: scope.commandName, lineItemIds: ["line_1"] } };
  function review(input: ReviewedProductionIntakeInput): ReviewedProductionIntakePreview {
    return { version: "v1", status: "reviewed", readOnly: true, executionAvailable: true, input, fingerprint,
      limitations: ["Individual line transactions"], lines: input.lineItemIds.map(lineItemId => ({ lineItemId, fingerprint,
        currentStatus: "new", currentWorkflowState: "new", productionEligible: true, activeOwnerJobIds: [], historicalJobCount: 0,
        initialRoute: { stationKey: "print", stepKey: "queue", reason: "configured" }, targetWorkflowState: "ready_for_production",
        routingMode: "initial_route", proofRelease: null, credit: null, blockers: [], expectedEffects: { action: "create_owner", stationKey: "print", stepKey: "queue", workflowState: "ready_for_production" } })) };
  }
  it("passes only the bound order, actor and selected lines to the native review; read-only request creates no proposal", async () => {
    const input = { organizationId: "org", actorUserId: "user", orderId: "order", lineItemIds: ["line"] };
    const inspected = review(input);
    const inspect = jest.spyOn(native, "previewIntakeLineItems").mockResolvedValue(inspected as any);
    try {
      const result = await new ProductionOperationsService().prepareIntake({ organizationId: "org", userId: "user", conversationId: "conv", orderId: "order", lineItemIds: ["line"], reviewOnly: true });
      expect(inspect).toHaveBeenCalledWith(input);
      expect(result).toEqual(inspected);
      expect(result).not.toHaveProperty("productionIntakeSessionId");
      expect(result).not.toHaveProperty("proposalFingerprint");
    } finally { inspect.mockRestore(); }
  });
  it("never creates a session for an entirely blocked or substituted review", async () => {
    const input = { organizationId: "org", actorUserId: "user", orderId: "order", lineItemIds: ["line"] };
    const blocked = review(input);
    blocked.lines[0].blockers = ["LINE_ITEM_ON_HOLD"];
    const inspect = jest.spyOn(native, "previewIntakeLineItems").mockResolvedValueOnce(blocked).mockResolvedValueOnce(review({ ...input, actorUserId: "other" }));
    const prepare = () => new ProductionOperationsService().prepareIntake({ organizationId: "org", userId: "user", conversationId: "conv", orderId: "order", lineItemIds: ["line"] });
    await expect(prepare()).resolves.toEqual(blocked);
    await expect(prepare()).rejects.toMatchObject({ code: "NATIVE_INTAKE_REVIEW_REQUIRED" });
    inspect.mockRestore();
  });
  it("saves immutable review and native successes under the line transaction lock; replays partial truth across plans without invoking the scheduler", async () => {
    const execute = jest.fn<typeof executeReviewedProductionIntake>();
    const verify = jest.fn<typeof verifyNativeReadAuthority>();
    const operations = new ProductionOperationsService(execute, verify);
    let row: any;
    const update = () => ({ set: (patch: object) => ({ where: async () => Object.assign(row, structuredClone(patch)) }) });
    const tx = { update };
    Object.assign(db, { transaction: async (cb: Function) => cb(tx), insert: () => ({ values: (record: object) => { row = { ...structuredClone(record), status: "preview_ready" }; } }) });
    const load = jest.spyOn(operations as any, "load").mockImplementation(async () => structuredClone(row));
    const input = { organizationId: scope.organizationId, actorUserId: scope.actorUserId, orderId: "order", lineItemIds: ["a", "b", "c"] };
    const reviewed = review(input);
    jest.spyOn(native, "previewIntakeLineItems").mockResolvedValue(reviewed);
    const prepared = await operations.prepareIntake({ organizationId: input.organizationId, userId: input.actorUserId, conversationId: "conv", orderId: "order", lineItemIds: input.lineItemIds });
    const reference = { productionIntakeSessionId: prepared.proposal!.productionIntakeSessionId, proposalFingerprint: prepared.proposal!.proposalFingerprint };
    const reader = { ...reference, organizationId: scope.organizationId, actorUserId: scope.actorUserId, planId: "plan-1" };
    const membership = { organizationId: scope.organizationId, userId: scope.actorUserId, organizationRole: "employee" };
    verify.mockResolvedValue(membership);
    await expect(operations.readExecutingIntakeReceipt(reader)).resolves.toBeNull();
    let progress: Awaited<ReturnType<typeof operations.readExecutingIntakeReceipt>> = null;
    execute.mockImplementationOnce(async args => {
      expect(args.reviewed).toEqual(reviewed);
      await args.perLineTransactionHook!({ tx, lineItemId: "a", execute: async () => ({ lineItemId: "a", productionJobId: "job", stationKey: "print", stepKey: "queue", routingReason: "native", reused: true }) });
      expect(load).toHaveBeenLastCalledWith(scope.organizationId, row.id, tx);
      expect(row.intakeJson.lines[0].summary).toContain("Reused job job at print/queue");
      progress = await operations.readExecutingIntakeReceipt(reader);
      return { data: { failed: [{ lineItemId: "b", code: "INTAKE_REVIEW_STALE" }, { lineItemId: "c", message: "unsafe internal diagnostic" }] } } as any;
    });
    const invoke = (planId: string) => createProductionOperationExecutionCommand(scope.commandName, operations).execute({ plan: { id: planId, sanitizedArguments: reference }, scope: { organizationId: input.organizationId, userId: input.actorUserId } } as any);
    const result = await invoke("plan-1");
    expect(progress).toMatchObject({ steps: [{ status: "succeeded" }, { status: "unknown" }, { status: "unknown" }] });
    expect(verify).toHaveBeenCalledWith({ organizationId: scope.organizationId, userId: scope.actorUserId, orderId: "order" });
    expect(result.status).toBe("partially_failed");
    expect(result.steps.map(step => step.summary)).toEqual([expect.stringContaining("Reused job"), expect.stringContaining("STALE"), expect.stringContaining("not yet verified")]);
    expect(row.intakeJson.review).toEqual(reviewed);
    expect(row.intakeJson.lines.map((line: any) => line.status)).toEqual(["succeeded", "failed", "unknown"]);
    expect(await invoke("plan-2")).toEqual(result);
    expect(row.intakeJson.planId).toBe("plan-1");
    const beforeReads = structuredClone(row);
    for (const override of [{ planId: "plan-2" }, { actorUserId: "other" }, { organizationId: "other" }, { proposalFingerprint: "0".repeat(64) }]) {
      await expect(operations.readExecutingIntakeReceipt({ ...reader, ...override })).resolves.toBeNull();
    }
    verify.mockResolvedValueOnce({ ...membership, organizationRole: "member" }).mockResolvedValueOnce(null);
    await expect(operations.readExecutingIntakeReceipt(reader)).resolves.toBeNull(); // grant revoked
    await expect(operations.readExecutingIntakeReceipt(reader)).resolves.toBeNull(); // membership removed
    expect(row).toEqual(beforeReads);
    expect(execute).toHaveBeenCalledTimes(1);
    row.intakeJson.review.lines[0].expectedEffects.stationKey = "changed";
    await expect(invoke("plan-3")).rejects.toMatchObject({ code: "NATIVE_INTAKE_REVIEW_REQUIRED" });
  });
  it("does not infer routing success from missing legacy receipt data", async () => {
    const adapter = createProductionOperationCommandDefinition(scope.commandName, { executeConfirmed: async () => ({ sourceLinks: [] }) } as any).adapter;
    await expect(adapter.execute(ref, { ...scope } as any)).rejects.toMatchObject({ code: "NATIVE_RECEIPT_REQUIRED" });
  });
  it.each(["created", "preview_ready"])("rejects %s legacy intake without executing or replaying a different route", async status => {
    const operations = new ProductionOperationsService();
    jest.spyOn(operations as any, "load").mockResolvedValue({ ...legacy, status } as never);
    await expect(operations.executeConfirmed({ ...scope, ...ref })).rejects.toMatchObject({ code: "NATIVE_INTAKE_REVIEW_REQUIRED" });
  });
  it.each([{ actorUserId: "another" }, { organizationId: "another" }, { commandName: "production.add_job_note" as const }, { proposalFingerprint: "0".repeat(64) }])(
    "rejects mismatched actor, command or fingerprint even on replay: %j", async override => {
      const operations = new ProductionOperationsService();
      jest.spyOn(operations as any, "load").mockResolvedValue(legacy as never);
      await expect(operations.executeConfirmed({ ...scope, ...ref, ...override })).rejects.toMatchObject({ code: "PRODUCTION_PROPOSAL_MISMATCH" });
    });
  it.each(["partially_failed", "failed", "succeeded"] as const)("preserves the native %s receipt in the execution result", async status => {
    const executeConfirmed = jest.fn(async (_input: unknown) => ({ orderId: "order", status, sourceLinks: [], summary: "Native receipt", lines: [{ lineItemId: "line", status: status === "succeeded" ? "succeeded" : "unknown", summary: "Native receipt" }] }));
    const command = createProductionOperationExecutionCommand(scope.commandName, { executeConfirmed } as any);
    const result = await command.execute({ plan: { sanitizedArguments: ref }, scope: { organizationId: scope.organizationId, userId: scope.actorUserId } } as any);
    expect(executeConfirmed).toHaveBeenCalledWith({ ...scope, ...ref });
    expect(result).toMatchObject({ status, summary: "Native receipt" });
  });
  it("preserves existing production operations alongside individual job completion", () => {
    expect(assistantProductionCommandAllowlist.filter(name => name.startsWith("production.")).sort()).toEqual([...productionOperationCommandNames, "production.complete_job"].sort());
    const registry = createProductionAssistantCommandRegistry(...productionOperationCommandNames.map((name) => createProductionOperationCommandDefinition(name, service)));
    expect(registry.list().map((command) => command.name).sort()).toEqual([...productionOperationCommandNames].sort());
    expect(registry.list().every((command) => command.confirmationRequired && command.idempotencyPolicy === "server_generated_with_request_hash")).toBe(true);
  });
  it("keeps all 25 line outcomes within the restored plan step limits", async () => {
    const lines = Array.from({ length: 25 }, (_, i) => ({ lineItemId: `line-${i}`, status: "unknown", summary: "Unverified. ".repeat(55) }));
    const command = createProductionOperationExecutionCommand(scope.commandName, { executeConfirmed: async () => ({ orderId: "order", lines, status: "failed", summary: "Unverified", sourceLinks: [] }) } as any);
    const result = await command.execute({ plan: { sanitizedArguments: ref }, scope: { organizationId: scope.organizationId, userId: scope.actorUserId } } as any);
    expect(result.steps.length).toBeLessThanOrEqual(20);
    expect(result.steps.every(step => step.commandName === scope.commandName && step.summary.length <= 1000)).toBe(true);
    for (const line of lines) expect(result.steps.some(step => step.summary.includes(`${line.lineItemId}:`))).toBe(true);
  });
  it("accepts only opaque persisted proposal references and revalidates before execution", async () => {
    expect(() => productionOperationInputSchema.parse({ productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint, stationKey: "print" })).toThrow();
    const command = createProductionOperationExecutionCommand("production.intake_line_items", service);
    const preview = await command.buildPreview({ scope: { organizationId: "org_1", userId: "user_1", permissions: ["assistant.production.intake_line_items"], environment: "test" }, context: { contextVersion: "v1", route: "/orders/order_1", entityType: "order", entityId: "order_1", pageTitle: "Order", selectedRecordIds: [], activeFilters: [], unsavedChanges: false, capturedAt: new Date().toISOString() }, arguments: { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint } });
    expect(preview.preview.sideEffects.join(" ")).toContain("No fulfillment");
    service.revalidateProposal = async () => ({ valid: false, code: "PRODUCTION_PROPOSAL_STALE", summary: "Changed" });
    await expect(command.revalidate({ plan: { id: "plan_1", organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", commandName: "production.intake_line_items", commandVersion: "v1", normalizedAction: "production.intake_line_items", sanitizedArguments: preview.arguments, contextHash: "hash", permissionSnapshot: [], environment: "test", preview: preview.preview, affectedRecords: preview.preview.affectedRecords, riskLevel: "high", status: "awaiting_confirmation", version: 1, idempotencyKey: "aicmd_00000000-0000-0000-0000-000000000000", correlationId: "corr_1", expiresAt: new Date(), createdAt: new Date(), updatedAt: new Date() }, scope: { organizationId: "org_1", userId: "user_1", permissions: [], environment: "test" } })).resolves.toEqual({ valid: false, code: "PRODUCTION_PROPOSAL_STALE", summary: "Changed" });
  });
});
