import { beforeAll, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../services/assistant/assistantToolAdapters", () => ({ createStage2AssistantToolAdapters: () => ({}) }));
jest.unstable_mockModule("../db", () => ({ db: {} }));

let createMcpAssistantReadBridge: typeof import("../services/mcp/assistantReadBridge").createMcpAssistantReadBridge;
let assistantToolRegistry: typeof import("../services/assistant/toolRegistry").assistantToolRegistry;
beforeAll(async () => {
  ({ createMcpAssistantReadBridge } = await import("../services/mcp/assistantReadBridge"));
  ({ assistantToolRegistry } = await import("../services/assistant/toolRegistry"));
});

const owner = { userId: "employee_1", email: "owner@example.com", organizationId: "org_1", organizationRole: "owner" };

describe("canonical MCP read bridge", () => {
  it("preserves the previously exposed owner reads", () => {
    const adapters = Object.fromEntries(Array.from(assistantToolRegistry.keys()).map((name) =>
      [name, { execute: async () => ({ status: "not_found", data: null }) }])) as any;
    const discovered = createMcpAssistantReadBridge(adapters).discover(owner, "", 0, 30);
    expect(discovered.capabilities.map((item) => item.name).sort()).toEqual([
      "search.global", "investigation.search", "investigation.get", "investigation.related", "investigation.history", "quotes.search", "quotes.get_detail", "customers.get_summary", "orders.get_summary", "orders.search", "products.get_summary", "products.get_pricing", "reports.operational_summary", "production.get_queue_summary", "operations.get_attention_summary", "orders.get_due_summary", "production.get_completed_jobs", "production.list_jobs", "analytics.resolve_customer", "analytics.customer_product_sales", "analytics.customer_uninvoiced_orders", "analytics.invoice_activity", "analytics.invoice_filter_total", "analytics.customer_balance", "vendors.search", "vendors.get", "purchase_orders.search", "purchase_orders.get",
    ].sort());
    expect(JSON.stringify(discovered.capabilities.filter((item) => item.name.startsWith("investigation.")))).not.toMatch(/payment|applies_to_invoice/i);
    expect(discovered.resourceTypes).toEqual(["order", "customer", "order_line", "production_job", "fulfillment", "pickup_activity", "shipment", "invoice", "contact", "quote", "artwork"]);
  });

  it("discovers actual registered adapters with schemas, pagination, and native resource types", () => {
    const bridge = createMcpAssistantReadBridge({
      "investigation.search": { execute: async () => ({ status: "not_found", data: null }) },
      "investigation.related": { execute: async () => ({ status: "not_found", data: null }) },
      "orders.search": { execute: async () => ({ status: "not_found", data: null }) },
      "products.get_pricing": { execute: async () => ({ status: "not_found", data: null }) },
    });
    const first = bridge.discover(owner, "", 0, 2);
    expect(first.total).toBe(4);
    expect(first.nextOffset).toBe(2);
    expect(first.capabilities.every((item) => item.inputSchema.type === "object")).toBe(true);
    expect(bridge.discover(owner, "", 2, 2).capabilities).toHaveLength(2);
    expect(bridge.discover(owner, "investigation").capabilities.map((item) => item.name)).toEqual(["investigation.search", "investigation.related"]);
    expect(first.resourceTypes).toContain("invoice");
    expect(bridge.discover({ ...owner, organizationRole: "unknown" }).capabilities).toEqual([]);
  });

  it("passes only the trusted owner and organization to a native investigation read", async () => {
    const execute = jest.fn(async (_input: unknown, _context: unknown) => ({ status: "not_found" as const, data: null }));
    const bridge = createMcpAssistantReadBridge({ "investigation.search": { execute } });
    expect((await bridge.read(owner, "investigation.search", { query: "Acme" })).status).toBe("not_found");
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ query: "Acme" }), expect.objectContaining({
      scope: { userId: "employee_1", organizationId: "org_1" },
    }));
    expect((await bridge.read(owner, "investigation.search", { query: "Acme", organizationId: "org_2" })).status).toBe("not_found");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("denies receipt selectors before execution, including for owners", async () => {
    const execute = jest.fn(async () => ({ status: "not_found" as const, data: null }));
    const bridge = createMcpAssistantReadBridge(Object.fromEntries(["search", "get", "related", "history"].map((op) => [`investigation.${op}`, { execute }])));
    const resource = { type: "payment", id: "batch-1" };
    for (const name of ["get", "related", "history"]) expect((await bridge.read(owner, `investigation.${name}`, { resource })).status).toBe("rejected");
    expect((await bridge.read(owner, "investigation.search", { query: "1", resourceTypes: ["invoice", "payment"] })).status).toBe("rejected");
    expect((await bridge.read(owner, "investigation.related", { resource: { type: "invoice", id: "i" }, relationships: ["applies_to_invoice"] })).status).toBe("rejected");
    expect(execute).not.toHaveBeenCalled();
  });

  it("constrains default search and every traversal hop without hiding invoices", async () => {
    const { InvestigationService } = await import("../services/investigation/investigationService");
    const { createAssistantInvestigationToolAdapters } = await import("../services/assistant/investigationTools");
    const order = { type: "order", id: "o", label: "Order", href: "/orders/o" } as const;
    const invoice = { type: "invoice", id: "i", label: "Invoice", href: "/invoices/i" } as const;
    const payment = { type: "payment", id: "batch-1", label: "Private receipt", href: "/payments?receipt=batch-1" } as const;
    const service = new InvestigationService({
      search: async (_org, _query, types) => {
        expect(types).toContain("invoice"); expect(types).not.toContain("payment");
        return [invoice, payment].map((resource) => ({ resource, match: "exact", summary: resource.label }));
      },
      get: async () => ({ type: "order", resource: order, current: {}, orderNumber: "1", state: "open", fulfillmentStatus: "waiting" }),
      related: async (_org, resource, relations) => {
        expect(relations).toContain("invoices_order"); expect(relations).not.toContain("applies_to_invoice");
        return resource.type === "order" ? [{ from: order, to: invoice, relationship: "invoices_order" }] : [{ from: invoice, to: payment, relationship: "applies_to_invoice" }];
      }, history: async () => [],
    });
    const bridge = createMcpAssistantReadBridge(createAssistantInvestigationToolAdapters(service));
    const search = await bridge.read(owner, "investigation.search", { query: "1" });
    const related = await bridge.read(owner, "investigation.related", { resource: { type: "order", id: "o" }, depth: 2 });
    expect(search).toMatchObject({ status: "succeeded", result: { data: { matches: [{ resource: invoice }] } } });
    expect(related).toMatchObject({ status: "succeeded", result: { data: { edges: [{ from: order, to: invoice, depth: 1 }] } } });
    expect(JSON.stringify([search, related])).not.toMatch(/batch-1|Private receipt|applies_to_invoice/);
  });

  it("rejects writes, page-context reads, unsupported arguments, and uncontracted sensitive fields", async () => {
    const execute = jest.fn(async () => ({ status: "succeeded" as const,
      data: { customer: { entityType: "customer", recordId: "customer_1", label: "Test", sourceLink: {
        label: "Test", href: "/customers/customer_1", entityType: "customer", entityId: "customer_1" },
        freshness: "2026-12-04T12:00:00Z" }, passwordHash: "secret" },
      provenance: { sourceLinks: [{ label: "Test", href: "/customers/customer_1" }], freshness: { capturedAt: "2026-12-04T12:00:00Z" } },
    }));
    const bridge = createMcpAssistantReadBridge({ "customers.get_summary": { execute } });
    expect((await bridge.read(owner, "orders.create", {})).status).toBe("rejected");
    expect((await bridge.read(owner, "navigation.get_current_context", {})).status).toBe("rejected");
    expect((await bridge.read(owner, "customers.get_summary", { customerId: "customer_1", sql: "select *" })).status).toBe("rejected");
    const result = await bridge.read(owner, "customers.get_summary", { customerId: "customer_1" });
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
