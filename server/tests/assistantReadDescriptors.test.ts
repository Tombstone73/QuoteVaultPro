import { beforeAll, describe, expect, jest, test } from "@jest/globals";
import { z } from "zod";
import { assistantOrderSearchInputSchema, assistantOrderSearchResultSchema, investigationGetInputSchema, investigationGetResultSchema, analyticsResolveCustomerInputSchema, analyticsResolveCustomerResultSchema } from "@shared/assistantContracts";
import { defineAssistantReadTool, readInputJsonSchema } from "../services/assistant/readToolDescriptor";
import { orderSearchReadDescriptor, investigationGetReadDescriptor, customerResolutionReadDescriptor } from "../services/assistant/readToolDescriptors";
import { createAssistantToolRegistry, type AssistantTrustedToolContext } from "../services/assistant/toolRegistry";
import { AssistantOrchestrationService } from "../services/assistant/orchestration";

jest.unstable_mockModule("../db", () => ({ db: {}, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
let createAssistantOrderSearchTool: typeof import("../services/assistant/orderSearchTools").createAssistantOrderSearchTool;
let createAssistantInvestigationGetTool: typeof import("../services/assistant/investigationTools").createAssistantInvestigationGetTool;
let InvestigationService: typeof import("../services/investigation/investigationService").InvestigationService;
let createAssistantCustomerResolutionTool: typeof import("../services/assistant/analyticsReportingTools").createAssistantCustomerResolutionTool;
let createStage2AssistantToolAdapters: typeof import("../services/assistant/assistantToolAdapters").createStage2AssistantToolAdapters;
beforeAll(async () => {
  ({ createAssistantOrderSearchTool } = await import("../services/assistant/orderSearchTools"));
  ({ createAssistantInvestigationGetTool } = await import("../services/assistant/investigationTools"));
  ({ InvestigationService } = await import("../services/investigation/investigationService"));
  ({ createAssistantCustomerResolutionTool } = await import("../services/assistant/analyticsReportingTools"));
  ({ createStage2AssistantToolAdapters } = await import("../services/assistant/assistantToolAdapters"));
});

const capturedAt = "2026-11-30T12:00:00.000Z";
const context: Omit<AssistantTrustedToolContext, "signal"> = {
  scope: { organizationId: "synthetic-org-a", userId: "synthetic-user" },
  actor: { userId: "synthetic-user", email: null },
  permissions: ["assistant.internal_staff", "finance.read"],
  context: { contextVersion: "v1", route: "/orders", pageTitle: "Orders", selectedRecordIds: [], activeFilters: [], capturedAt, unsavedChanges: false },
  correlationId: "synthetic-correlation",
};

describe("co-located read descriptors", () => {
  test("keeps the original allowlist and authoritative input/output schemas in the single registry", () => {
    const registry = createAssistantToolRegistry();
    const cases = [
      [orderSearchReadDescriptor, assistantOrderSearchInputSchema, assistantOrderSearchResultSchema],
      [investigationGetReadDescriptor, investigationGetInputSchema, investigationGetResultSchema],
      [customerResolutionReadDescriptor, analyticsResolveCustomerInputSchema, analyticsResolveCustomerResultSchema],
    ] as const;
    for (const [descriptor, input, output] of cases) {
      const entry = registry.get(descriptor.name)!;
      expect(entry.inputSchema).toBe(input);
      expect(entry.resultSchema).toBe(output);
      expect(entry.providerInputSchema).toBe(descriptor.providerInputSchema);
      expect(entry.readSemantics).toEqual(expect.objectContaining({ classification: "read", sideEffects: ["execution_audit"] }));
      expect(entry.maxResults).toBe(descriptor.maxResults);
    }
    expect(registry.size).toBe(31);
    expect(Array.from(registry.keys())).not.toContain("investigation.get_snapshot");
  });

  test("derives defaults, identifier constraints and lookup query directly from runtime Zod", () => {
    const orderSchema = orderSearchReadDescriptor.providerInputSchema as any;
    expect(orderSchema.properties.page).toEqual({ type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER, default: 1 });
    expect(orderSchema.properties.limit).toEqual({ type: "integer", minimum: 1, maximum: 20, default: 5 });
    expect(orderSchema["x-runtime-refinement"]).toBe(true);
    expect(orderSchema.properties.customerId).toMatchObject({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9:_-]+$" });
    expect(orderSchema.properties.statusPillIds.items).toEqual(orderSchema.properties.statusPillId);
    expect((investigationGetReadDescriptor.providerInputSchema as any).properties.resource.properties.id).toMatchObject({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9:_-]+$" });
    expect(customerResolutionReadDescriptor.providerInputSchema).toMatchObject({ required: ["query"], additionalProperties: false, properties: { query: { type: "string", minLength: 1, maxLength: 240, "x-runtime-normalization": "trim" } } });
    const evolved = z.object({ query: z.string().max(37), limit: z.number().int().min(2).max(7).default(3) }).strict();
    expect(readInputJsonSchema(evolved)).toMatchObject({ required: ["query"], properties: { query: { maxLength: 37 }, limit: { minimum: 2, maximum: 7, default: 3 } } });
  });

  test.each([
    z.object({ query: z.string() }), z.object({ query: z.string().transform((s) => s.length) }).strict(),
    z.object({ query: z.coerce.string() }).strict(), z.object({ query: z.date() }).strict(),
  ])("fails closed when a runtime input construct cannot be safely projected", (schema) => {
    expect(() => readInputJsonSchema(schema)).toThrow();
  });

  test("marks runtime-only regex flags and unknown record values without inventing constraints", () => {
    expect(readInputJsonSchema(z.object({ query: z.string().regex(/test/i), options: z.record(z.unknown()) }).strict()))
      .toMatchObject({ properties: { query: { "x-runtime-refinement": true }, options: { type: "object", additionalProperties: {} } } });
  });

  test("production composition uses descriptor factories rather than independently selected adapters", () => {
    const descriptors = [orderSearchReadDescriptor, investigationGetReadDescriptor, customerResolutionReadDescriptor];
    const spies = descriptors.map((descriptor) => jest.spyOn(descriptor, "createAdapter"));
    try {
      const adapters = createStage2AssistantToolAdapters();
      descriptors.forEach((descriptor, index) => {
        expect(spies[index]).toHaveBeenCalledTimes(1);
        expect(adapters[descriptor.name]).toBe(spies[index].mock.results[0].value);
      });
    } finally { spies.forEach((spy) => spy.mockRestore()); }
  });

  test.each<["orders.search" | "investigation.get" | "analytics.resolve_customer", Record<string, unknown>]>([
    ["orders.search", {}],
    ["investigation.get", { resource: { type: "production_job", id: "synthetic-job" } }],
    ["analytics.resolve_customer", { query: "Synthetic" }],
  ])("%s retains authoritative output validation rather than releasing an arbitrary handler DTO", async (name, args) => {
    const execute = jest.fn(async () => ({ status: "succeeded" as const, data: { arbitraryRow: "must not escape" }, provenance: { sourceLinks: [{ label: "Synthetic", href: "/orders/synthetic-order" }], freshness: { capturedAt } } }));
    const audit = jest.fn(async () => undefined);
    const service = new AssistantOrchestrationService({ [name]: { execute } }, audit);
    const result = await service.executeTool(name, args, context);
    expect(result).toMatchObject({ status: "failed", failureCategory: "result_validation_failed" });
    expect(result.result).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ toolName: name, failureCategory: "result_validation_failed" }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain("must not escape");
  });

  test("lazy factory construction is shared concurrently, failed initialization retries, and results never cache", async () => {
    let constructionCount = 0;
    const execute = jest.fn(async (_input: { query: string }) => ({ status: "not_found" as const, data: null }));
    const descriptor = defineAssistantReadTool({ ...customerResolutionReadDescriptor, createHandler: async () => {
      constructionCount++;
      if (constructionCount === 1) throw new Error("synthetic initialization failure");
      return { execute };
    } });
    const adapter = descriptor.createAdapter();
    const trusted = { ...context, signal: new AbortController().signal };
    await expect(adapter.execute({ query: "Synthetic" }, trusted)).rejects.toThrow("synthetic initialization failure");
    await Promise.all([adapter.execute({ query: "Synthetic A" }, trusted), adapter.execute({ query: "Synthetic B" }, trusted)]);
    await adapter.execute({ query: "Synthetic A" }, trusted);
    expect(constructionCount).toBe(2);
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute.mock.calls.map(([input]) => input)).toEqual([{ query: "Synthetic A" }, { query: "Synthetic B" }, { query: "Synthetic A" }]);
  });

  test("native Orders pagination remains successful bounded-page evidence, including an exhausted later page", async () => {
    const getAllOrdersPaginated = jest.fn(async (_tenant: string, opts: any) => ({ items: [], totalCount: 23, page: opts.page, pageSize: opts.pageSize, totalPages: 12, hasNext: false, hasPrev: true }));
    const audit = jest.fn(async () => undefined);
    const service = new AssistantOrchestrationService({ "orders.search": createAssistantOrderSearchTool({ getAllOrdersPaginated } as any) }, audit);
    const result = await service.executeTool("orders.search", { page: 14, limit: 2, statusPillIds: [] }, context);
    expect(result).toMatchObject({ status: "succeeded", result: { data: { totalMatchingOrders: 23, orders: [], pagination: { page: 14, hasNext: false, hasPrev: true } }, warning: expect.stringContaining("not the complete matching population") } });
    expect(getAllOrdersPaginated).toHaveBeenCalledWith(context.scope.organizationId, expect.objectContaining({ page: 14, pageSize: 2, statusPillIds: [] }));
    await service.executeTool("orders.search", { page: 14, limit: 21 }, context);
    await service.executeTool("orders.search", { page: 14 }, { ...context, permissions: [] });
    expect(getAllOrdersPaginated).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ failureCode: "unauthorized", status: "permission_denied" }));
  });

  test("production inspection delegates to the same Investigation service, tenant and current grants", async () => {
    const resource = { type: "production_job" as const, id: "synthetic-job", label: "Synthetic job", href: "/production?jobId=synthetic-job" };
    const order = { type: "order" as const, id: "synthetic-order", label: "Synthetic order", href: "/orders/synthetic-order" };
    const get = jest.fn(async (tenant: string) => tenant === context.scope.organizationId ? { type: "production_job" as const, resource, current: { status: "paused" }, order, line: null, station: "Print", step: "Print", status: "paused" } : null);
    const nativeService = new InvestigationService({ get, search: jest.fn(async () => []), related: jest.fn(async () => []), history: jest.fn(async () => []) });
    const adapter = createAssistantInvestigationGetTool(nativeService);
    const orchestration = new AssistantOrchestrationService({ "investigation.get": adapter });
    const input = { resource: { type: "production_job", id: resource.id } };
    expect(await orchestration.executeTool("investigation.get", input, context)).toMatchObject({ status: "succeeded", result: { data: { snapshot: { status: "paused", order } } } });
    expect(await orchestration.executeTool("investigation.get", input, { ...context, scope: { ...context.scope, organizationId: "synthetic-other" } })).toMatchObject({ status: "not_found" });
    expect(await orchestration.executeTool("investigation.get", input, { ...context, permissions: [] })).toMatchObject({ status: "permission_denied" });
    expect(await orchestration.executeTool("investigation.get", { resource: { type: "production_job", id: "bad/id" } }, context)).toMatchObject({ status: "rejected" });
    expect(get).toHaveBeenCalledTimes(2);
    // Native service independently denies direct callers without internal staff.
    await expect(nativeService.get({ organizationId: context.scope.organizationId, permissions: [] }, input.resource as any)).rejects.toThrow("permission_denied");
    expect(get).toHaveBeenCalledTimes(2);
  });

  test.each<[number, number]>([
    [20, 0], [0, 20], [20, 20], [19, 19], [19, 0], [0, 19], [0, 0],
  ])("fulfillment snapshot with %i shipments and %i pickup activities reports native cap coverage without invented totals", async (shipmentCount, pickupCount) => {
    const order = { type: "order" as const, id: "synthetic-order", label: "Synthetic order", href: "/orders/synthetic-order" };
    const snapshot = investigationGetResultSchema.parse({ snapshot: {
      type: "fulfillment",
      resource: { type: "fulfillment", id: order.id, label: "Synthetic fulfillment", href: `/fulfillment/orders/${order.id}` },
      current: { status: "IN_PROGRESS" }, order, status: "IN_PROGRESS", fulfillmentType: "SHIP",
      quantities: { physicalLineCount: 1, orderedQuantity: 50, fulfilledQuantity: 5, shippedQuantity: 5, recordedPickupQuantity: 0, reversedPickupQuantity: 0, pickedUpQuantity: 0, readyWaitingQuantity: 10, notReadyQuantity: 35, remainingQuantity: 45 },
      pickup: null,
      shipments: Array.from({ length: shipmentCount }, (_, index) => ({ type: "shipment", id: `synthetic-shipment-${index}`, label: `Synthetic shipment ${index}`, href: `/fulfillment/orders/${order.id}` })),
      pickupActivities: Array.from({ length: pickupCount }, (_, index) => ({ type: "pickup_activity", id: `synthetic-pickup-${index}`, label: `Synthetic pickup ${index}`, href: `/fulfillment/orders/${order.id}` })),
    } }).snapshot;
    const get = jest.fn(async () => snapshot);
    const nativeService = new InvestigationService({ get, search: jest.fn(async () => []), related: jest.fn(async () => []), history: jest.fn(async () => []) });
    const service = new AssistantOrchestrationService({ "investigation.get": createAssistantInvestigationGetTool(nativeService) });
    const result = await service.executeTool("investigation.get", { resource: { type: "fulfillment", id: order.id } }, context);
    const capped = shipmentCount === 20 || pickupCount === 20;
    expect(result.status).toBe(capped ? "partial" : "succeeded");
    expect(result.result?.status).toBe(capped ? "partial" : "succeeded");
    expect(result.result?.data).toEqual({ snapshot });
    expect(result.result?.provenance?.sourceLinks[0].entityId).toBe(order.id);
    if (capped) {
      expect(result.result?.warning).toContain("native cap of 20");
      expect(result.result?.warning).toContain("may be incomplete");
      expect(result.result?.warning).toContain("total matching record counts are not established");
    } else {
      expect(result.result?.warning).toBeUndefined();
    }
    expect(get).toHaveBeenCalledTimes(1);
  });

  test("customer lookup preserves ambiguous partial evidence and rechecks finance authority without reading", async () => {
    const candidate = { id: "synthetic-customer", displayName: "Synthetic Customer", updatedAt: capturedAt, resolutionType: "company" as const, contactId: null, contactName: null, explanation: "Synthetic candidate" };
    const resolveCustomer = jest.fn(async (_tenant: string, query: string) => query === "unknown" ? { customer: null, alternatives: [], confidence: "none" as const } : { customer: null, alternatives: [candidate], confidence: "ambiguous" as const });
    const service = new AssistantOrchestrationService({ "analytics.resolve_customer": createAssistantCustomerResolutionTool({ repository: { resolveCustomer }, now: () => new Date(capturedAt) }) });
    expect(await service.executeTool("analytics.resolve_customer", { query: "Synthetic" }, context)).toMatchObject({ status: "partial", result: { data: { customer: null, confidence: "ambiguous", alternatives: [{ id: candidate.id }] } } });
    expect(await service.executeTool("analytics.resolve_customer", { query: "unknown" }, context)).toMatchObject({ status: "not_found", result: { data: null } });
    expect(await service.executeTool("analytics.resolve_customer", { query: "Synthetic" }, { ...context, permissions: ["assistant.internal_staff"] })).toMatchObject({ status: "permission_denied" });
    expect(await service.executeTool("analytics.resolve_customer", { query: "Synthetic", page: 2 }, context)).toMatchObject({ status: "rejected" });
    expect(resolveCustomer).toHaveBeenCalledTimes(2);
    expect(resolveCustomer).toHaveBeenCalledWith(context.scope.organizationId, "Synthetic");
  });
});
