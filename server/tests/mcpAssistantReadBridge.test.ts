import { beforeAll, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../services/assistant/assistantToolAdapters", () => ({ createStage2AssistantToolAdapters: () => ({}) }));

let createMcpAssistantReadBridge: typeof import("../services/mcp/assistantReadBridge").createMcpAssistantReadBridge;
let assistantToolRegistry: typeof import("../services/assistant/toolRegistry").assistantToolRegistry;
beforeAll(async () => {
  ({ createMcpAssistantReadBridge } = await import("../services/mcp/assistantReadBridge"));
  ({ assistantToolRegistry } = await import("../services/assistant/toolRegistry"));
});

const owner = { userId: "employee_1", email: "owner@example.com", organizationId: "org_1", organizationRole: "owner" };

describe("canonical MCP read bridge", () => {
  it("automatically discovers every registered owner read that has an adapter and no page dependency", () => {
    const adapters = Object.fromEntries(Array.from(assistantToolRegistry.keys()).map((name) =>
      [name, { execute: async () => ({ status: "not_found", data: null }) }])) as any;
    const discovered = createMcpAssistantReadBridge(adapters).discover(owner, "", 0, 30);
    const expected = Array.from(assistantToolRegistry.values()).filter((tool) => !tool.requiredContext.includes("page_context"));
    expect(discovered.total).toBe(expected.length);
    expect(discovered.capabilities.map((item) => item.name)).toEqual(expected.map((tool) => tool.name));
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
