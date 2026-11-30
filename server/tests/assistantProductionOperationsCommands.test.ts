import { describe, expect, it, jest } from "@jest/globals";
jest.mock("../db", () => ({ db: {} }));
jest.mock("../services/canonicalProductionOperations", () => ({ canonicalProductionOperations: { previewIntakeLineItems: jest.fn() } }));
import { assistantProductionCommandAllowlist, createProductionAssistantCommandRegistry } from "../services/assistant/execution/commandRegistry";
import { createProductionOperationCommandDefinition, createProductionOperationExecutionCommand, productionOperationInputSchema } from "../services/assistant/execution/productionOperationsCommands";
import { productionOperationCommandNames, ProductionOperationsService } from "../services/assistant/productionOperationsService";
import { canonicalProductionOperations as native } from "../services/canonicalProductionOperations";

const fingerprint = "d".repeat(64);
const service: any = { revalidateProposal: async () => ({ valid: true, proposal: { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint, summary: "Route selected line item.", sourceLinks: [{ label: "Open order", href: "/orders/order_1" }] } }), executeConfirmed: async () => ({ sourceLinks: [], summary: "Routed." }) };
describe("assistant production operations commands", () => {
  const ref = { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint };
  const scope = { organizationId: "org_1", actorUserId: "user_1", commandName: "production.intake_line_items" as const };
  const legacy = { id: ref.productionIntakeSessionId, organizationId: scope.organizationId, userId: scope.actorUserId,
    commandName: scope.commandName, status: "created", proposalFingerprint: fingerprint,
    intakeJson: { command: scope.commandName, lineItemIds: ["line_1"] } };
  it("passes only the bound order, actor and selected lines to the native inspection; creates no proposal", async () => {
    const input = { organizationId: "org", actorUserId: "user", orderId: "order", lineItemIds: ["line"] };
    const inspected = { status: "inspection_only", readOnly: true, executionAvailable: false, input, fingerprint };
    const inspect = jest.spyOn(native, "previewIntakeLineItems").mockResolvedValue(inspected as any);
    try {
      const result = await new ProductionOperationsService().prepareIntake({ organizationId: "org", userId: "user", conversationId: "conv", orderId: "order", lineItemIds: ["line"] });
      expect(inspect).toHaveBeenCalledWith(input);
      expect(result).toEqual(inspected);
      expect(result).not.toHaveProperty("productionIntakeSessionId");
      expect(result).not.toHaveProperty("proposalFingerprint");
    } finally { inspect.mockRestore(); }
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
  it.each([{ actorUserId: "another" }, { commandName: "production.add_job_note" as const }, { proposalFingerprint: "0".repeat(64) }])(
    "rejects mismatched actor, command or fingerprint even on replay: %j", async override => {
      const operations = new ProductionOperationsService();
      jest.spyOn(operations as any, "load").mockResolvedValue(legacy as never);
      await expect(operations.executeConfirmed({ ...scope, ...ref, ...override })).rejects.toMatchObject({ code: "PRODUCTION_PROPOSAL_MISMATCH" });
    });
  it.each(["partially_failed", "failed", "succeeded"] as const)("preserves the native %s receipt in the execution result", async status => {
    const executeConfirmed = jest.fn(async (_input: unknown) => ({ status, sourceLinks: [], summary: "Native receipt" }));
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
  it("accepts only opaque persisted proposal references and revalidates before execution", async () => {
    expect(() => productionOperationInputSchema.parse({ productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint, stationKey: "print" })).toThrow();
    const command = createProductionOperationExecutionCommand("production.intake_line_items", service);
    const preview = await command.buildPreview({ scope: { organizationId: "org_1", userId: "user_1", permissions: ["assistant.production.intake_line_items"], environment: "test" }, context: { contextVersion: "v1", route: "/orders/order_1", entityType: "order", entityId: "order_1", pageTitle: "Order", selectedRecordIds: [], activeFilters: [], unsavedChanges: false, capturedAt: new Date().toISOString() }, arguments: { productionIntakeSessionId: "production_1", proposalFingerprint: fingerprint } });
    expect(preview.preview.sideEffects.join(" ")).toContain("No fulfillment");
    service.revalidateProposal = async () => ({ valid: false, code: "PRODUCTION_PROPOSAL_STALE", summary: "Changed" });
    await expect(command.revalidate({ plan: { id: "plan_1", organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", commandName: "production.intake_line_items", commandVersion: "v1", normalizedAction: "production.intake_line_items", sanitizedArguments: preview.arguments, contextHash: "hash", permissionSnapshot: [], environment: "test", preview: preview.preview, affectedRecords: preview.preview.affectedRecords, riskLevel: "high", status: "awaiting_confirmation", version: 1, idempotencyKey: "aicmd_00000000-0000-0000-0000-000000000000", correlationId: "corr_1", expiresAt: new Date(), createdAt: new Date(), updatedAt: new Date() }, scope: { organizationId: "org_1", userId: "user_1", permissions: [], environment: "test" } })).resolves.toEqual({ valid: false, code: "PRODUCTION_PROPOSAL_STALE", summary: "Changed" });
  });
});
