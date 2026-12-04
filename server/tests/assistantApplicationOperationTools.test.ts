import { describe, expect, jest, test } from "@jest/globals";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";
import type { AssistantOperatorSemanticTool } from "../services/assistant/operatorToolExecutor";
import { createAssistantOperatorToolExecutor } from "../services/assistant/operatorToolExecutor";
import { existingProductEditOperationsSchema, existingProductEditProviderInputSchema, existingProductEditValidationDetails } from "../services/assistant/existingProductEditContract";
import { AssistantOperatorRuntime } from "../services/assistant/operatorRuntime";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import { createProductionCompletionTool } from "../services/assistant/productionCompletionTool";
import { createPhysicalReadinessTool } from "../services/assistant/physicalReadinessTool";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";

const context = { scope: { organizationId: "org", userId: "user" }, conversationId: "conversation",
  actor: { userId: "user", email: null }, permissions: [], context: assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/orders", pageTitle: "Orders", capturedAt: new Date().toISOString(), unsavedChanges: false }), correlationId: "correlation", goal: "Update this Product" } as AssistantOperatorTrustedContext;

describe("shared application change operations", () => {
  test("discovers a Product configuration field, reports its validation path and prepares a corrected change", async () => {
    const execute = jest.fn<AssistantOperatorSemanticTool["execute"]>(async ({ arguments: args }) => {
      const parsed = existingProductEditOperationsSchema.safeParse(args);
      if (!parsed.success) {
        const details = existingProductEditValidationDetails(parsed.error);
        return { status: "rejected", failureCategory: "argument_validation", validationIssuePaths: details.paths };
      }
      return { status: "succeeded", result: { status: "succeeded", data: parsed.data } };
    });
    const product = { name: "products.apply_existing_operations", entityType: "product", description: "Prepare an existing Product edit.", inputSchema: existingProductEditProviderInputSchema, execute };
    const executor = createAssistantOperatorToolExecutor(undefined, [product, ...createApplicationOperationTools([product])]);
    const call = (toolName: string, args: Record<string, unknown>) => executor.execute({ toolName, arguments: args, context });
    const discovery = await call("application.capabilities", { query: "product.workflowIntent" });
    expect(discovery.result?.data).toMatchObject({ capabilities: [expect.objectContaining({ name: "application.operations" })] });
    const listed = await call("application.operations", { query: "product.workflowIntent" });
    expect(listed.result?.data).toMatchObject({ operations: [{ name: product.name, preparation: { operation: product.name } }] });
    expect(execute).not.toHaveBeenCalled();
    const args = (workflowIntent: string) => ({ operations: [{ op: "update_product_configuration", changes: { workflowIntent } }] });
    const bad = await call(product.name, args("not-a-workflow"));
    expect(bad.warning).toContain("operations.0.changes.workflowIntent");
    expect(bad.warning).not.toContain("not-a-workflow");
    const corrected = await call("application.prepare_change", { operation: product.name, arguments: args("standard_production") });
    expect(corrected.result?.data).toEqual(args("standard_production"));
    expect(execute).toHaveBeenCalledTimes(2);
  });

  test("a directly registered fulfillment alias cannot bypass shared field validation", async () => {
    const tool = createPhysicalReadinessTool();
    const execute = jest.fn<typeof tool.execute>();
    const adapter = { ...tool, execute };
    const executor = createAssistantOperatorToolExecutor(undefined, [adapter, ...createApplicationOperationTools([adapter])]);
    const ctx = { ...context, permissions: [...tool.action!.requiredPermissions], context: { ...context.context, entityType: "order" as const, entityId: "one" } };
    const result = await executor.execute({ toolName: tool.name, arguments: { mode: "unknown", quantity: 1, lineNumber: 1 }, context: ctx });
    expect(result).toMatchObject({ status: "rejected", validationIssuePaths: ["mode"], warning: expect.stringContaining("target, delta") });
    expect(execute).not.toHaveBeenCalled();
  });
  test("inspection and preparation share the descriptor contract even if tool hints drift", async () => {
    const adapter = createPhysicalReadinessTool();
    const execute = jest.fn<typeof adapter.execute>();
    const [inspect, prepare] = createApplicationOperationTools([{ ...adapter, inputSchema: {}, execute }]);
    const ctx = { ...context, permissions: [...adapter.action!.requiredPermissions], context: { ...context.context, entityType: "order" as const, entityId: "one", route: "/orders/one" } };
    const operation = adapter.action!.operation;
    const inspected = await inspect.execute({ context: ctx, arguments: { operation } });
    expect(inspected.result?.data).toMatchObject({ inputSchema: { required: expect.arrayContaining(["quantity", "mode"]), additionalProperties: false } });
    const missing = await prepare.execute({ context: ctx, arguments: { operation, arguments: { lineNumber: 1 } } });
    expect(missing).toMatchObject({ status: "rejected", failureCategory: "business_validation" });
    expect(missing.warning).toContain("quantity"); expect(missing.warning).toContain("mode");
    const extra = await prepare.execute({ context: ctx, arguments: { operation, arguments: { quantity: 1, mode: "target", lineNumber: 1, organizationId: "untrusted" } } });
    expect(extra.status).toBe("rejected"); expect(extra.warning).not.toContain("untrusted");
    expect(execute).not.toHaveBeenCalled();
  });
  test("discovers and inspects two canonical contracts without invoking native operations", async () => {
    const ctx = { ...context, permissions: ["assistant.internal_staff", "assistant.production.update_job_status", "assistant.fulfillment.add_note"], context: { ...context.context, entityType: "order", entityId: "one", route: "/orders/one" } } as AssistantOperatorTrustedContext;
    const adapters = [createProductionCompletionTool(), createPhysicalReadinessTool()];
    const [list, prepare] = createApplicationOperationTools(adapters);
    const operations = (await list.execute({ context: ctx, arguments: { entityType: "order" } })).result?.data;
    expect(operations).toMatchObject({ operations: [{ name: "production.complete_job" }, { name: "fulfillment.adjust_physical_readiness" }] });
    expect(JSON.stringify(operations)).not.toContain('inputSchema');
    for (const adapter of adapters) {
      const operation = adapter.action!.operation;
      const result = await list.execute({ context: ctx, arguments: { operation } });
      expect(result.result?.data).toMatchObject({ name: operation, inputSchema: adapter.inputSchema, previewSchema: { type: "object" }, resultSchema: expect.any(Object), confirmation: "GO after review", nativeService: adapter.action!.nativeService });
      expect((await prepare.execute({ context: ctx, arguments: { operation, arguments: {} } })).status).toBe("rejected");
      const denied = { ...ctx, permissions: ["assistant.internal_staff"] };
      expect((await list.execute({ context: denied, arguments: { operation } })).status).toBe("rejected");
      expect((await prepare.execute({ context: denied, arguments: { operation, arguments: { lineNumber: 1 } } })).status).toBe("rejected");
    }
    const group = { ...ctx, goal: "Get those three New orders into production.", context: { ...ctx.context, entityId: undefined, route: "/orders" } };
    expect((await list.execute({ context: group, arguments: { entityType: "order" } })).result?.data).toMatchObject({ operations: [{ name: "production.complete_job", availability: "needs_input", missingInput: expect.stringContaining("order") }] });
    expect((await prepare.execute({ context: ctx, arguments: { operation: "production.intake_line_items", arguments: {} } })).status).toBe("rejected");
  });
  test("discovers supported business arguments without preparing or executing a change", async () => {
    let calls = 0;
    const adapter: AssistantOperatorSemanticTool = { name: "products.apply_existing_operations", entityType: "product", description: "Review a Product configuration change.",
      inputSchema: { type: "object", required: ["operations"], properties: { operations: { type: "array" } } },
      execute: async () => { calls += 1; return { status: "succeeded" }; } };
    const [discover, prepare] = createApplicationOperationTools([adapter]);
    const listing = await discover!.execute({ arguments: { query: "product", entityType: "product" }, context });
    expect(listing.status).toBe("succeeded");
    expect(listing.result?.data).toMatchObject({ operations: [{ name: adapter.name, confirmation: "GO after review" }] });
    expect(listing.result?.data).toMatchObject({ operations: [{ preparation: { nextTool: "application.prepare_change", operation: adapter.name, inputSchema: adapter.inputSchema } }] });
    expect((await discover.execute({ arguments: { operation: adapter.name }, context })).result?.data).toMatchObject({ inputSchema: adapter.inputSchema });
    expect(calls).toBe(0);
    expect((await prepare!.execute({ arguments: { operation: "orders.create", arguments: {} }, context })).status).toBe("rejected");
    expect(calls).toBe(0);
    expect((await prepare!.execute({ arguments: { operation: adapter.name, arguments: { operations: [] } }, context })).status).toBe("succeeded");
    expect(calls).toBe(1);
  });

  test("only supplied permitted adapters can be discovered or called", async () => {
    const [discover, prepare] = createApplicationOperationTools([]);
    expect((await discover!.execute({ arguments: {}, context })).result?.data).toMatchObject({ operations: [] });
    expect((await discover!.execute({ arguments: { query: "products.delete" }, context: { ...context, permissions: ["product.delete"] } })).result?.data)
      .toMatchObject({ adapterGaps: [{ operation: "products.delete", classification: "application_operation_missing_assistant_adapter" }] });
    expect((await discover!.execute({ arguments: { query: "products.delete" }, context })).result?.data).toMatchObject({ adapterGaps: [] });
    expect((await discover!.execute({ arguments: { query: "quotes" }, context: { ...context, permissions: ["assistant.quotes.update_draft"] } })).result?.data)
      .toMatchObject({ adapterGaps: [] });
    expect((await discover!.execute({ arguments: { query: "quotes" }, context })).result?.data).toMatchObject({ adapterGaps: [] });
    expect((await prepare!.execute({ arguments: { operation: "products.apply_existing_operations", arguments: {} }, context })).status).toBe("rejected");
  });

  test("composes discovery, record lookup, calculation, and a reviewed change without a request-specific workflow", async () => {
    let prepared = 0;
    const adapters = createApplicationOperationTools([{ name: "products.apply_existing_operations", description: "Prepare an existing Product change.",
      inputSchema: { type: "object", properties: { operations: { type: "array" } } },
      execute: async () => { prepared += 1; return { status: "succeeded" as const,
        result: { status: "succeeded" as const, data: { response: "Prepared rates for review.", taskDomain: "products" } },
        presentation: { cards: [{ kind: "action_proposal" as const, title: "Review rates", summary: "4mm $0.75; 10mm $1.25", sourceLinks: [], plan: { action: "products.update_existing_product" } }] } }; } }]);
    const tools = {
      catalog: () => [{ name: "products.get_summary", description: "Read one Product." }, { name: "analysis.run", description: "Calculate from trusted reads." },
        ...adapters.map((adapter) => ({ name: adapter.name, description: adapter.description, inputSchema: adapter.inputSchema }))],
      execute: async ({ toolName, arguments: args, context: trusted }: any) => {
        const adapter = adapters.find((item) => item.name === toolName);
        if (adapter) return { toolName, ...(await adapter.execute({ arguments: args, context: trusted })) };
        if (toolName === "products.get_summary") return { toolName, status: "succeeded" as const, result: { status: "succeeded" as const, data: { id: "product_1", choices: ["4mm", "10mm"] } } };
        return { toolName, status: "succeeded" as const, result: { status: "succeeded" as const, data: { prices: [0.75, 1.25] } } };
      },
    };
    const decisions = [
      { kind: "call_tools", calls: [{ toolName: "application.operations", arguments: { query: "Product" } }] },
      { kind: "call_tools", calls: [{ toolName: "products.get_summary", arguments: { productId: "product_1" } }] },
      { kind: "call_tools", calls: [{ toolName: "analysis.run", arguments: { purpose: "check rates" } }] },
      { kind: "call_tools", calls: [{ toolName: "application.prepare_change", arguments: { operation: "products.apply_existing_operations", arguments: { operations: [] } } }] },
      { kind: "complete", response: "The concrete Product pricing change is ready for GO." },
    ];
    const runtime = new AssistantOperatorRuntime({ decide: async () => decisions.shift() as never } as never, tools as never);
    const result = await runtime.run({ goal: "Review option prices", taskId: "task_1", trustedContext: context });
    expect(result.status).toBe("completed");
    expect(result.observations.map((item) => item.toolName)).toEqual(["application.operations", "products.get_summary", "analysis.run", "application.prepare_change"]);
    expect(result.observations.at(-1)?.presentation?.cards[0]).toMatchObject({ kind: "action_proposal", plan: { action: "products.update_existing_product" } });
    expect(prepared).toBe(1);
  });
});
