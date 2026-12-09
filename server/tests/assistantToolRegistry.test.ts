import { describe, expect, jest, test } from "@jest/globals";
import {
  ASSISTANT_PLATFORM_MAX_TOOL_TIMEOUT_MS,
  createAssistantToolRegistry,
  validateAssistantToolResult,
} from "../services/assistant/toolRegistry";
import { AssistantOrchestrationService, AssistantToolExecutionError } from "../services/assistant/orchestration";

const capturedAt = "2026-07-21T12:00:00.000Z";
const trustedContext = {
  scope: { organizationId: "org_1", userId: "user_1" },
  actor: { userId: "user_1", email: "user@example.test" },
  permissions: ["assistant.internal_staff", "catalog.read"],
  context: {
    contextVersion: "v1" as const,
    route: "/orders/order_1",
    pageTitle: "Order",
    entityType: "order" as const,
    entityId: "order_1",
    selectedRecordIds: [],
    activeFilters: [],
    capturedAt,
    unsavedChanges: false,
  },
  correlationId: "correlation_1",
};

const successfulSearch = {
  status: "succeeded" as const,
  data: { matches: [] },
  provenance: {
    sourceLinks: [{ label: "Search", href: "/search", capturedAt }],
    freshness: { capturedAt },
  },
};

describe("assistant tool registry", () => {
  test("financial schemas reject speculative live argument shapes before adapter execution", async () => {
    const execute = jest.fn(async () => successfulSearch);
    const service = new AssistantOrchestrationService({ "analytics.invoice_activity": { execute }, "analytics.customer_uninvoiced_orders": { execute }, "analytics.customer_balance": { execute } });
    const financeContext = { ...trustedContext, permissions: ["assistant.internal_staff", "finance.read"] };
    for (const toolName of ["analytics.invoice_activity", "analytics.customer_uninvoiced_orders"]) {
      const result = await service.executeTool(toolName, { customer: { name: "Brainstorm Print" } }, financeContext);
      expect(result.status).toBe("rejected");
    }
    expect(execute).not.toHaveBeenCalled();
    const registry = createAssistantToolRegistry();
    expect(registry.get("analytics.invoice_activity")?.providerInputSchema).toMatchObject({ required: ["dateRange"], additionalProperties: false });
    expect(registry.get("analytics.customer_uninvoiced_orders")?.providerInputSchema).toMatchObject({ required: ["customer", "dateRange"] });
    expect(registry.get("analytics.customer_balance")?.inputSchema.safeParse({ customer: { name: "Brainstorm Print" }, dateRange: { start: "2026-01-01", end: "2026-12-31" } }).success).toBe(false);
    expect(service.catalog(trustedContext).map((tool) => tool.name)).not.toContain("analytics.customer_balance");
    expect((await service.executeTool("analytics.customer_balance", { customer: { name: "Brainstorm Print" } }, trustedContext)).status).toBe("permission_denied");
    expect(execute).not.toHaveBeenCalled();
  });

  test("unavailable customer A/R produces specific missing evidence rather than a zero balance", async () => {
    const service = new AssistantOrchestrationService({ "analytics.customer_balance": { execute: async () => { throw new Error("synthetic AR failure"); } } });
    const result = await service.executeTool("analytics.customer_balance", { customer: { name: "Brainstorm Print" } }, { ...trustedContext, permissions: ["assistant.internal_staff", "finance.read"] });
    expect(result).toMatchObject({ status: "failed", warning: expect.stringContaining("authoritative customer Accounts Receivable read") });
    expect(result.result).toBeUndefined();
    expect(result.warning).toContain("No balance amount is established");
  });
  test("contains only the registered read-only tools", () => {
    const registry = createAssistantToolRegistry();
    expect([...registry.keys()]).toEqual([
      "search.global",
      "investigation.search",
      "investigation.get",
      "investigation.related",
      "investigation.history",
      "quotes.search",
      "quotes.get_detail",
      "customers.get_summary",
      "orders.search",
      "orders.current_status",
      "orders.current_readiness",
      "orders.get_summary",
      "products.get_summary",
      "products.get_pricing",
      "reports.operational_summary",
      "navigation.get_current_context",
      "production.get_queue_summary",
      "production.list_jobs",
      "operations.get_attention_summary",
      "orders.get_due_summary",
      "production.get_completed_jobs",
      "analytics.resolve_customer",
      "analytics.customer_product_sales",
      "analytics.customer_uninvoiced_orders",
      "analytics.invoice_activity",
      "analytics.invoice_filter_total",
      "analytics.customer_balance",
      "vendors.search",
      "vendors.get",
      "purchase_orders.search",
      "purchase_orders.get",
    ]);
    for (const tool of registry.values()) {
      expect(tool.readOnly).toBe(true);
      expect(tool.timeoutMs).toBeGreaterThan(0);
      expect(tool.timeoutMs).toBeLessThanOrEqual(ASSISTANT_PLATFORM_MAX_TOOL_TIMEOUT_MS);
      expect(tool.maxResults).toBeGreaterThan(0);
    }
  });

  test("uses the registered five-second deadline for the multi-query order summary", () => {
    const orderSummary = createAssistantToolRegistry().get("orders.get_summary")!;
    expect(orderSummary.timeoutMs).toBe(5_000);
    expect(orderSummary.timeoutMs).toBeLessThanOrEqual(ASSISTANT_PLATFORM_MAX_TOOL_TIMEOUT_MS);
  });

  test("keeps authoritative product pricing behind finance-read permission", () => {
    const pricing = createAssistantToolRegistry().get("products.get_pricing")!;
    expect(pricing).toMatchObject({ requiredPermission: "finance_read", readOnly: true, dataClassification: "restricted_finance", timeoutMs: 5_000 });
    expect(() => pricing.inputSchema.parse({ query: "Banner", organizationId: "other-org" })).toThrow();
  });

  test("describes product reference and pricing responsibilities without prescribing a workflow", () => {
    const registry = createAssistantToolRegistry();
    expect(registry.get("search.global")?.description).toContain("trusted product reference");
    expect(registry.get("products.get_summary")?.description).toContain("not a calculated customer price");
    expect(registry.get("products.get_pricing")?.description).toContain("search.global");
  });

  test("publishes the same simple search.global contract used by runtime validation", () => {
    const search = createAssistantToolRegistry().get("search.global")!;
    expect(new AssistantOrchestrationService({}).catalog(trustedContext).find(tool => tool.name === search.name)).toEqual({
      name: search.name, description: search.description, inputSchema: search.providerInputSchema,
    });
    expect(search.providerInputSchema).toEqual(expect.objectContaining({ required: ["query"], properties: expect.objectContaining({ query: expect.any(Object), limit: expect.any(Object), entityType: expect.any(Object) }) }));
    expect(search.inputSchema.parse({ query: "banner" })).toEqual({ query: "banner" });
    expect(search.inputSchema.parse({ query: "banner", entityType: "product", limit: 5 })).toEqual({ query: "banner", entityType: "product", limit: 5 });
  });

  test("publishes a direct named-product configuration contract instead of requiring global search", () => {
    const registry = createAssistantToolRegistry();
    const pricing = registry.get("products.get_pricing")!;
    expect(pricing.description).toContain("standalone named-product request");
    expect(pricing.description).toContain("Use search.global only for genuinely unresolved broad discovery");
    expect(pricing.providerInputSchema).toEqual(expect.objectContaining({
      properties: expect.objectContaining({ query: expect.objectContaining({ type: "string" }), productId: expect.objectContaining({ type: "string" }) }),
    }));
    expect(pricing.inputSchema.parse({ query: "Translucent Vinyl - backlit with multilayer printing" })).toEqual({ query: "Translucent Vinyl - backlit with multilayer printing" });
  });

  test("passes the schema-valid order number unchanged and rejects aliases or coercion", async () => {
    const execute = jest.fn(async () => ({
      status: "not_found" as const,
      data: { reason: "not_found" },
      provenance: { sourceLinks: [], freshness: { capturedAt } },
    }));
    const audit = jest.fn();
    const service = new AssistantOrchestrationService({ "orders.get_summary": { execute } }, audit);
    await service.executeTool("orders.get_summary", { orderNumber: "ORD-1112" }, trustedContext);
    expect(execute).toHaveBeenCalledWith({ orderNumber: "ORD-1112" }, expect.objectContaining({ scope: trustedContext.scope }));
    for (const args of [{ number: "1112" }, { displayNumber: "1112" }, { order: "1112" }, { orderId: "order_1", number: "1112" }, { orderNumber: 1112 }]) {
      expect(await service.executeTool("orders.get_summary", args, trustedContext)).toMatchObject({ status: "rejected", failureCode: "invalid_arguments" });
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({
      validationDiagnostic: expect.objectContaining({ fieldPath: "orderNumber", expectedPrimitiveType: "string", receivedPrimitiveType: "number" }),
    }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain("1112");
  });

  test("validates result data and requires provenance for successful business results", () => {
    const tool = createAssistantToolRegistry().get("search.global")!;
    expect(validateAssistantToolResult(tool, successfulSearch)).toMatchObject({ status: "succeeded" });
    expect(() => validateAssistantToolResult(tool, { status: "succeeded", data: { matches: [] } })).toThrow();
    expect(() => validateAssistantToolResult(tool, { status: "not_found", data: { matches: [] } })).toThrow();
  });

  test("accepts a successful empty due-date report without inventing a source link", () => {
    const dueSummary = createAssistantToolRegistry().get("orders.get_due_summary")!;
    const emptyReport = {
      status: "succeeded" as const,
      data: {
        totalMatchingOrders: 0,
        orders: [],
        timezone: "America/New_York",
        warnings: [],
      },
      provenance: {
        sourceLinks: [],
        freshness: { capturedAt },
      },
    };

    expect(dueSummary.sourceLinkBehavior).toBe("optional");
    expect(validateAssistantToolResult(dueSummary, emptyReport)).toMatchObject({
      status: "succeeded",
      data: { totalMatchingOrders: 0, orders: [] },
    });
  });

  test("ignores model identity and authorization fields before adapter invocation", async () => {
    const execute = jest.fn(async () => successfulSearch);
    const audit = jest.fn();
    const service = new AssistantOrchestrationService({ "search.global": { execute } }, audit);

    const output = await service.executeTool("search.global", {
      query: "OTB",
      organizationId: "other_org",
      orgId: "other_org",
      tenantId: "other_tenant",
      userId: "other_user",
      permissions: ["admin"],
      roles: ["owner"],
    }, trustedContext);

    expect(output).toMatchObject({ status: "succeeded", result: { provenance: successfulSearch.provenance } });
    expect(execute).toHaveBeenCalledWith({ query: "OTB" }, expect.objectContaining({
      scope: { organizationId: "org_1", userId: "user_1" },
    }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: "succeeded", logicalCapability: "legacy.search.global", compatibilityToolName: "search.global", durationMs: expect.any(Number) }));
  });

  test("keeps a validated read result when non-critical audit persistence fails", async () => {
    const service = new AssistantOrchestrationService(
      { "search.global": { execute: jest.fn(async () => successfulSearch) } },
      async () => { throw new Error("audit store unavailable"); },
    );

    const output = await service.executeTool("search.global", { query: "OTB" }, trustedContext);

    expect(output).toMatchObject({ status: "succeeded", result: { data: { matches: [] } } });
  });

  test("records a distinct safe adapter failure category without retaining the thrown error", async () => {
    const audit = jest.fn();
    const service = new AssistantOrchestrationService(
      { "search.global": { execute: jest.fn(async () => { throw new Error("database password=not-safe-to-store"); }) } },
      audit,
    );

    const output = await service.executeTool("search.global", { query: "OTB" }, trustedContext);

    expect(output).toMatchObject({ status: "failed" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed", failureCode: "adapter_failed", failureCategory: "adapter_failed", failingStep: "adapter_execution", coreResultSucceeded: false,
    }));
  });

  test("records registered result-schema failures separately from adapter failures", async () => {
    const audit = jest.fn();
    const service = new AssistantOrchestrationService(
      { "search.global": { execute: jest.fn(async () => ({ ...successfulSearch, data: { rawRows: [] } })) } },
      audit,
    );

    await service.executeTool("search.global", { query: "OTB" }, trustedContext);

    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      status: "failed", failureCode: "result_validation_failed", failureCategory: "result_validation_failed", failingStep: "result_validation", coreResultSucceeded: false,
    }));
  });

  test("preserves an adapter's safe core-query failure classification", async () => {
    const audit = jest.fn();
    const service = new AssistantOrchestrationService(
      { "search.global": { execute: jest.fn(async () => {
        throw new AssistantToolExecutionError("core_query_failed", "core_query_failed", "core_lookup");
      }) } },
      audit,
    );

    await service.executeTool("search.global", { query: "OTB" }, trustedContext);

    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      failureCode: "core_query_failed", failureCategory: "core_query_failed", failingStep: "core_lookup", coreResultSucceeded: false,
    }));
  });

  test("uses the registered timeout rather than a shorter global deadline", async () => {
    jest.useFakeTimers();
    try {
      const audit = jest.fn();
      const service = new AssistantOrchestrationService(
        { "orders.get_summary": { execute: jest.fn(async () => new Promise(() => undefined)) } },
        audit,
      );
      const execution = service.executeTool("orders.get_summary", { orderNumber: "20002" }, trustedContext);

      await jest.advanceTimersByTimeAsync(4_999);
      expect(audit).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      await expect(execution).resolves.toMatchObject({ status: "timed_out" });
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        status: "timed_out", failureCode: "timeout", failureCategory: "timeout", failingStep: "tool_execution",
      }));
    } finally {
      jest.useRealTimers();
    }
  });

  test("enforces authorization before each call and validates adapters cannot return arbitrary rows", async () => {
    const execute = jest.fn(async () => ({ ...successfulSearch, data: { rawRows: [{ password: "no" }] } }));
    const service = new AssistantOrchestrationService({ "products.get_summary": { execute } });

    const unauthorized = await service.executeTool("products.get_summary", { productId: "product_1" }, { ...trustedContext, permissions: ["assistant.internal_staff"] });
    expect(unauthorized).toMatchObject({ status: "permission_denied" });
    expect(execute).not.toHaveBeenCalled();
  });

  test("blocks tenant-wide quote search before its adapter receives an unauthorized actor", async () => {
    const execute = jest.fn(async () => ({ ...successfulSearch, data: { totalMatchingQuotes: 0, quotes: [], appliedFilters: { recencyField: "createdAt", sentAtAvailable: false } } }));
    const service = new AssistantOrchestrationService({ "quotes.search": { execute } });
    const output = await service.executeTool("quotes.search", { lifecycle: "open" }, { ...trustedContext, permissions: [] });

    expect(output).toMatchObject({ status: "permission_denied" });
    expect(execute).not.toHaveBeenCalled();
  });

  test("rejects and audits unregistered write operations", async () => {
    const execute = jest.fn(async () => successfulSearch);
    const audit = jest.fn();
    const service = new AssistantOrchestrationService({ "search.global": { execute } }, audit);
    const output = await service.executeTool("orders.delete", {}, trustedContext);
    expect(output).toMatchObject({ status: "rejected" });
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ status: "rejected", failureCode: "unknown_tool" }));
    expect(execute).not.toHaveBeenCalled();
  });
});
