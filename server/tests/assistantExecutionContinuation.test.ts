import { expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { CleanAssistantOperatorRuntime } from "../services/assistant/cleanOperatorRuntime";
import type { AssistantOperatorDecisionProvider, AssistantOperatorToolExecutor } from "../services/assistant/operatorRuntime";

const scope = { organizationId: "tenant", userId: "employee" };
const context = assistantContextEnvelopeSchema.parse({
  contextVersion: "v1", route: "/orders", pageTitle: "Orders", capturedAt: "2026-12-01T12:00:00.000Z", unsavedChanges: false,
});

test.each([
  ["quotes.apply_note", { quoteId: "quote-1" }, "quotes.read"],
  ["fulfillment.record_pickup", { fulfillmentId: "fulfillment-1" }, "fulfillment.inspect"],
])("continuing %s verifies the live record and suppresses the already approved write", async (operation, args, read) => {
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>().mockResolvedValue({
    toolName: read, status: "succeeded", result: { status: "succeeded", data: { ...args, persisted: true } },
  });
  const gateway = { execute, catalog: () => [{ name: "application.dispatch", description: "Native operation" }],
    initialCatalog: async () => [
      { id: operation, kind: "preparation" as const, description: "Requires a review", input: "" },
      { id: read, kind: "read" as const, description: "Read current record", input: "" },
    ] };
  const decide = jest.fn<AssistantOperatorDecisionProvider["decide"]>()
    .mockResolvedValueOnce({ kind: "call_tools", calls: [operation, read].map(id => ({
      toolName: "application.dispatch", arguments: { operation: id, arguments: args },
    })) }).mockResolvedValueOnce({ kind: "complete", response: "Verified the saved record." });
  const goal = "Apply and verify my requested changes.";
  const result = await new CleanAssistantOperatorRuntime({ decide }, gateway).run({
    goal, taskId: "verification", approvedExecution: { operation, input: args },
    trustedContext: { scope, actor: { userId: scope.userId, email: null }, permissions: ["assistant.internal_staff"],
      context, conversationId: "chat", correlationId: "verification", goal },
  });
  expect(result.status).toBe("completed");
  expect(result.observations.map(item => [item.toolName, item.status])).toEqual([[operation, "rejected"], [read, "succeeded"]]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(decide).toHaveBeenLastCalledWith(expect.objectContaining({ goal, afterApprovedExecution: true }));
});

test("a model completion claim without a fresh record read is shown as unfinished", async () => {
  const execute = jest.fn<AssistantOperatorToolExecutor["execute"]>();
  const goal = "Apply and verify my requested changes.";
  const runtime = new CleanAssistantOperatorRuntime({ decide: async () => ({ kind: "complete", response: "Everything is done." }) },
    { execute, catalog: () => [] });
  const result = await runtime.run({ goal, taskId: "verification", approvedExecution: { operation: "orders.change", input: {} },
    trustedContext: { scope, actor: { userId: scope.userId, email: null }, permissions: [],
      context, conversationId: "chat", correlationId: "verification", goal },
  });
  expect(result).toMatchObject({status:"step_limit",response:expect.stringContaining("could not verify")});
  expect(execute).not.toHaveBeenCalled();
});
