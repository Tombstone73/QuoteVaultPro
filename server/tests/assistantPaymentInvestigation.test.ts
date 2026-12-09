import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { PaymentReceipt } from "@shared/paymentReceiptHistory";
import type { InvestigationRepository } from "../services/investigation/investigationService";
import type { AssistantTrustedToolContext } from "../services/assistant/toolRegistry";

jest.unstable_mockModule("../db", () => ({ db: {} }));
const history = jest.fn<(...args: any[]) => Promise<any>>();
const detail = jest.fn<(...args: any[]) => Promise<any>>();
const links = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule("../services/paymentReceiptHistoryService", () => ({
  readPaymentReceiptHistory: history, readPaymentReceipt: detail, readInvoicePaymentReceiptLinks: links,
}));
async function createOrchestration() {
  const { createAssistantInvestigationToolAdapters } = await import("../services/assistant/investigationTools");
  const { AssistantOrchestrationService } = await import("../services/assistant/orchestration");
  return new AssistantOrchestrationService(createAssistantInvestigationToolAdapters());
}

const receipt: PaymentReceipt = {
  id: "batch-receipt_1", batchId: "receipt_1", creditId: null, paymentId: null,
  appliedAt: "2026-06-15T14:30:00.000Z", amountCents: 50000, retainedCents: 50000,
  method: "other", provider: "manual", status: "succeeded", reference: "CashApp-500-REF",
  notes: "Private note is not model evidence", customerId: "customer_1", customerName: "Synthetic Buyer",
  allocatedCents: 50000, refundedCents: 0, unappliedCents: 0, linkageWarning: null,
  allocations: [20000, 17500, 12500].map((amountCents, i) => ({
    paymentId: `allocation_${i}`, invoiceId: `invoice_${i}`, invoiceNumber: `INV-${i}`,
    amountCents, status: "succeeded", reference: null, appliedAt: "2026-06-15T14:30:00.000Z",
    orderId: `order_${i}`, orderNumber: `2054${i}`, jobName: "Private job label",
  })),
};
const finance = { organizationId: "org_1", permissions: ["assistant.internal_staff", "finance.read"] };
const restrictedSurface = { ...finance, investigationAccess: { resourceTypes: ["customer"], relationships: ["belongs_to_customer"] } as const };
const context = (permissions = finance.permissions, organizationId = "org_1"): Omit<AssistantTrustedToolContext, "signal"> => ({
  scope: { organizationId, userId: "staff_1" }, actor: { userId: "staff_1", email: null }, permissions,
  context: { contextVersion: "v1", route: "/payments", pageTitle: "Payments", selectedRecordIds: [], activeFilters: [], capturedAt: "2026-06-15T14:30:00.000Z", unsavedChanges: false },
  correlationId: "payment-investigation-test",
});

beforeEach(() => {
  history.mockReset().mockImplementation(async (input) => ({ rows: input.organizationId === "org_1" ? [structuredClone(receipt)] : [] }));
  detail.mockReset().mockImplementation(async (org, id) => org === "org_1" && id === receipt.id ? { receipt: structuredClone(receipt), timezone: "UTC" } : null);
  links.mockReset().mockResolvedValue(new Map(receipt.allocations.map((allocation) => [allocation.paymentId, { id: receipt.id, reference: receipt.reference }])));
});

describe("authorized payment investigation through the existing read registry", () => {
  test("ordinary employee membership can read its receipt, not finance analytics; unresolved authority reads neither", async () => {
    const { resolveAssistantActorAuthority } = await import("../services/assistant/actorAuthorityResolver");
    const runtime = await createOrchestration();
    const input = { resource: { type: "payment", id: receipt.id } };
    for (const role of ["member", "employee", "customer"]) {
      const grants = resolveAssistantActorAuthority({ actorUserId: "staff_1", organizationId: "org_1", organizationRole: role, authenticationSource: "authenticated_request", tenantSource: "tenant_context" }).grants;
      expect(grants).not.toContain("finance.read");
      const actor = context([...grants]);
      expect((await runtime.executeTool("investigation.get", input, actor)).status).toBe(role === "customer" ? "permission_denied" : "succeeded");
      expect((await runtime.executeTool("analytics.customer_balance", { customer: { name: "Synthetic Buyer" } }, actor)).status).toBe("permission_denied");
    }
    expect(detail).toHaveBeenCalledTimes(2);
  });

  test("finds one native receipt by reference and preserves canonical allocation/order/customer identity", async () => {
    const { InvestigationService } = await import("../services/investigation/investigationService");
    const { investigationSnapshotSchema } = await import("@shared/investigationContracts");
    const service = new InvestigationService();
    const search = await service.search(finance, { query: receipt.reference!, resourceTypes: ["payment"], limit: 8 });
    expect(history).toHaveBeenCalledWith({ organizationId: "org_1", search: receipt.reference, page: 1, pageSize: 8 });
    expect(search).toEqual({ status: "succeeded", data: { resolution: "resolved", limit: 8, matches: [{ resource: { type: "payment", id: receipt.id, label: receipt.reference, href: `/payments?receipt=${receipt.id}` }, summary: "succeeded · other", match: "exact" }] } });
    const result = await service.get(finance, { type: "payment", id: receipt.id });
    expect(detail).toHaveBeenCalledWith("org_1", receipt.id);
    expect(result).toMatchObject({ status: "succeeded", data: { snapshot: { type: "payment", method: "other", amountCents: 50000, allocatedCents: 50000, unappliedCents: 0, allocationCount: 3, allocationsTruncated: false, customer: { type: "customer", id: "customer_1" }, allocations: receipt.allocations.map((allocation) => ({ paymentId: allocation.paymentId, amountCents: allocation.amountCents, invoice: { id: allocation.invoiceId }, order: { id: allocation.orderId } })) } } });
    expect(JSON.stringify(result)).not.toMatch(/Private|notes|jobName|providerEvidence|metadata|stripeAccountId/);
    expect(investigationSnapshotSchema.safeParse(result.data!.snapshot).success).toBe(true);
  });

  test("uses receipt-grain totals unchanged for partial allocation, refunds, change and uncertain linkage", async () => {
    const { toPaymentInvestigationSnapshot } = await import("../services/investigation/paymentInvestigationRead");
    const { investigationSnapshotSchema } = await import("@shared/investigationContracts");
    for (const value of [
      { ...receipt, allocatedCents: 40000, unappliedCents: 10000 },
      { ...receipt, amountCents: 60000, retainedCents: 50000 },
      { ...receipt, status: "partially_refunded", refundedCents: 5000, allocations: [...receipt.allocations, { ...receipt.allocations[0], paymentId: "refund_1", amountCents: 5000, status: "refunded", originalPaymentId: "allocation_0" }] },
      { ...receipt, unappliedCents: null, linkageWarning: "Requires original record review" },
    ]) {
      const projected = toPaymentInvestigationSnapshot(value);
      expect(projected).toMatchObject({ amountCents: value.amountCents, retainedCents: value.retainedCents, allocatedCents: value.allocatedCents, refundedCents: value.refundedCents, unappliedCents: value.unappliedCents, linkageWarning: value.linkageWarning });
      expect(investigationSnapshotSchema.safeParse(projected).success).toBe(true);
      if (value.allocations.length === 4) expect(projected.allocations[3]).toMatchObject({ paymentId: "refund_1", originalPaymentId: "allocation_0", status: "refunded" });
    }
  });

  test("denies excluded or untrusted reads before lookup and filters default discovery on a restricted surface", async () => {
    const { InvestigationService, InvestigationAccessError } = await import("../services/investigation/investigationService");
    const repository: InvestigationRepository = { search: jest.fn(async () => []), get: jest.fn(async () => null), related: jest.fn(async () => []), history: jest.fn(async () => []) };
    const service = new InvestigationService(repository);
    for (const scope of [restrictedSurface, { ...finance, permissions: ["finance.read"] }, { ...finance, permissions: [] }]) {
      await expect(service.search(scope, { query: "receipt", resourceTypes: ["payment"], limit: 8 })).rejects.toBeInstanceOf(InvestigationAccessError);
      await expect(service.get(scope, { type: "payment", id: receipt.id })).rejects.toBeInstanceOf(InvestigationAccessError);
      await expect(service.related(scope, { resource: { type: "payment", id: receipt.id }, depth: 1, limit: 12 })).rejects.toBeInstanceOf(InvestigationAccessError);
      await expect(service.history(scope, { resource: { type: "payment", id: receipt.id }, limit: 12 })).rejects.toBeInstanceOf(InvestigationAccessError);
    }
    expect(repository.search).not.toHaveBeenCalled(); expect(repository.get).not.toHaveBeenCalled();
    await service.search(restrictedSurface, { query: "unresolved", limit: 8 });
    expect((repository.search as any).mock.calls[0][2]).not.toContain("payment");
    await service.search(finance, { query: "20540", limit: 1 });
    const defaultTypes = (repository.search as any).mock.calls[1][2];
    expect(defaultTypes).toContain("order");
    expect(defaultTypes).not.toContain("payment");
  });

  test("retains permission_denied as an audited native-tool result, not an adapter failure", async () => {
    const { createAssistantInvestigationToolAdapters } = await import("../services/assistant/investigationTools");
    const { AssistantOrchestrationService } = await import("../services/assistant/orchestration");
    const audit = jest.fn(async () => {});
    const orchestration = new AssistantOrchestrationService(createAssistantInvestigationToolAdapters(), audit);
    const result = await orchestration.executeTool("investigation.get", { resource: { type: "payment", id: receipt.id } }, { ...context(), investigationAccess: restrictedSurface.investigationAccess });
    expect(result).toMatchObject({ status: "permission_denied", result: { status: "permission_denied", data: null } });
    expect(detail).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ toolName: "investigation.get", status: "permission_denied" }));
  });

  test("traverses payment to Invoices, then Orders/customer using IDs rather than semantic matching", async () => {
    const { InvestigationService, DrizzleInvestigationRepository } = await import("../services/investigation/investigationService");
    const { toPaymentInvestigationSnapshot, getInvoiceInvestigationReceiptReferences } = await import("../services/investigation/paymentInvestigationRead");
    const snapshot = toPaymentInvestigationSnapshot(receipt);
    const native = new DrizzleInvestigationRepository();
    const paymentEdges = await native.related("org_1", { type: "payment", id: receipt.id });
    expect(paymentEdges).toHaveLength(4);
    const repository: InvestigationRepository = {
      search: async () => [], history: async () => [],
      get: async () => snapshot,
      related: async (org, resource) => {
        expect(org).toBe("org_1");
        if (resource.type === "payment") return paymentEdges;
        if (resource.type === "invoice") {
          const allocation = snapshot.allocations.find((entry) => entry.invoice.id === resource.id)!;
          return [{ from: allocation.invoice, to: allocation.order!, relationship: "invoices_order" }, { from: allocation.invoice, to: snapshot.customer!, relationship: "belongs_to_customer" }];
        }
        return [];
      },
    };
    const result = await new InvestigationService(repository).related(finance, { resource: { type: "payment", id: receipt.id }, depth: 2, limit: 20 });
    expect(result.data?.edges.filter((edge) => edge.relationship === "applies_to_invoice").map((edge) => edge.to.id)).toEqual(["invoice_0", "invoice_1", "invoice_2"]);
    expect(result.data?.edges.filter((edge) => edge.relationship === "invoices_order").map((edge) => edge.to.id)).toEqual(["order_0", "order_1", "order_2"]);
    expect(result.data?.edges.filter((edge) => edge.to.type === "customer")).toHaveLength(1);
    expect(await getInvoiceInvestigationReceiptReferences("org_1", "invoice_0")).toEqual([snapshot.resource]);
    expect(links).toHaveBeenCalledWith("org_1", "invoice_0");
  });

  test("never traverses a payment edge returned by an injected repository on a restricted surface", async () => {
    const { InvestigationService } = await import("../services/investigation/investigationService");
    const { toPaymentInvestigationSnapshot } = await import("../services/investigation/paymentInvestigationRead");
    const snapshot = toPaymentInvestigationSnapshot(receipt);
    const repository: InvestigationRepository = { search: async () => [], history: async () => [], get: async () => ({ type: "customer", resource: snapshot.customer!, current: {}, companyName: "Synthetic Buyer", active: true }), related: jest.fn(async () => [{ from: snapshot.customer!, to: snapshot.resource, relationship: "belongs_to_customer" as const }]) };
    const result = await new InvestigationService(repository).related(restrictedSurface, { resource: { type: "customer", id: "customer_1" }, depth: 2, limit: 12 });
    expect(result.data?.edges).toEqual([]);
    expect(repository.related).toHaveBeenCalledTimes(1);
  });

  test("bounds allocation disclosure while retaining full native totals and original-payment lineage", async () => {
    detail.mockResolvedValue({ receipt: { ...receipt, allocations: Array.from({ length: 21 }, (_, i) => ({ ...receipt.allocations[0], paymentId: `allocation_${i}` })) } });
    const runtime = await createOrchestration();
    const result = await runtime.executeTool("investigation.get", { resource: { type: "payment", id: receipt.id } }, context());
    expect(result).toMatchObject({ status: "partial", result: { data: { snapshot: { amountCents: 50000, allocationCount: 21, allocationsTruncated: true } } } });
    expect((result.result!.data as any).snapshot.allocations).toHaveLength(20);
  });

  test("related includes a distinct Invoice beyond the detail preview and reports the actual edge limit", async () => {
    const { InvestigationService } = await import("../services/investigation/investigationService");
    const service = new InvestigationService();
    const allocations = Array.from({ length: 21 }, (_, i) => ({ ...receipt.allocations[i === 20 ? 1 : 0], paymentId: `allocation_${i}` }));
    detail.mockResolvedValue({ receipt: { ...receipt, allocations } });
    const input = { resource: { type: "payment" as const, id: receipt.id }, relationships: ["applies_to_invoice" as const], depth: 1 };
    const full = await service.related(finance, { ...input, limit: 2 });
    expect(full.data?.edges.map(edge => edge.to.id)).toEqual(["invoice_0", "invoice_1"]);
    expect(full.data?.truncated).toBe(false);
    expect(await service.related(finance, { ...input, limit: 1 })).toMatchObject({ status: "partial", data: { truncated: true } });
  });

  test("missing, foreign, malformed and unavailable native reads never fabricate zero amounts or settlement", async () => {
    const { InvestigationService } = await import("../services/investigation/investigationService");
    const service = new InvestigationService();
    expect(await service.get({ ...finance, organizationId: "org_2" }, { type: "payment", id: receipt.id })).toEqual({ status: "not_found", data: null });
    expect(await service.get(finance, { type: "payment", id: "raw_unprefixed" })).toEqual({ status: "not_found", data: null });
    expect(detail).toHaveBeenCalledTimes(1);
    detail.mockRejectedValueOnce(new Error("Synthetic native read unavailable"));
    const runtime = await createOrchestration();
    const args = { resource: { type: "payment", id: receipt.id } };
    expect(await runtime.executeTool("investigation.get", args, context())).toMatchObject({ status: "failed" });
    expect(await runtime.executeTool("investigation.get", args, context())).toMatchObject({ status: "succeeded" });
    const historyResult = await service.history(finance, { resource: args.resource as any, limit: 12 });
    expect(historyResult.data?.events).toEqual([]); // no fictional provider settlement/reversal events
  });

  test("concurrent scoped reads do not cache another tenant's result; retries repeat only the native read", async () => {
    const runtime = await createOrchestration();
    const args = { resource: { type: "payment", id: receipt.id } };
    const result = await Promise.all([runtime.executeTool("investigation.get", args, context()), runtime.executeTool("investigation.get", args, context(finance.permissions, "org_2")), runtime.executeTool("investigation.get", args, context())]);
    expect(result.map((entry) => entry.status)).toEqual(["succeeded", "not_found", "succeeded"]);
    expect(detail.mock.calls).toEqual([["org_1", receipt.id], ["org_2", receipt.id], ["org_1", receipt.id]]);
    expect(links).not.toHaveBeenCalled(); expect(history).not.toHaveBeenCalled();
  });

  test("registers the same strict read capabilities without adding commands or accepting identity/SQL arguments", async () => {
    const { assistantToolRegistry } = await import("../services/assistant/toolRegistry");
    const { investigationGetInputSchema } = await import("@shared/investigationContracts");
    const search = assistantToolRegistry.get("investigation.search")!;
    expect((search.providerInputSchema as any).properties.resourceTypes.items.enum).toContain("payment");
    expect((assistantToolRegistry.get("investigation.related")!.providerInputSchema as any).properties.relationships.items.enum).toContain("applies_to_invoice");
    expect(search.inputSchema.safeParse({ query: "receipt", resourceTypes: ["payment"], organizationId: "org_2" }).success).toBe(false);
    expect(investigationGetInputSchema.safeParse({ resource: { type: "payment", id: receipt.id, sql: "select anything" } }).success).toBe(false);
    expect(Array.from(assistantToolRegistry.values()).every((tool) => tool.readOnly)).toBe(true);
  });
});
