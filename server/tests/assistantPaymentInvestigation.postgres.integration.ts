import { randomUUID } from "node:crypto";
import https from "node:https";
import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { eq, inArray } from "drizzle-orm";
import { auditLogs, customerContacts, customerPaymentBatches, customers, invoices, orders, organizations, payments, userOrganizations, users } from "@shared/schema";
import { db } from "../db";
import { InvestigationService } from "../services/investigation/investigationService";
import { createAssistantInvestigationToolAdapters } from "../services/assistant/investigationTools";
import { AssistantOrchestrationService } from "../services/assistant/orchestration";
import type { AssistantTrustedToolContext } from "../services/assistant/toolRegistry";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";

// Only this worktree's disposable, loopback database may run this suite. The
// local PostgreSQL config validates database identity before these fixtures.
let organizationId: string, otherOrganizationId: string, actorId: string;
let employeeOrgRole: string;
let customerId: string, staleCustomerId: string, foreignCustomerId: string;
let batchId: string, invoiceIds: string[], orderIds: string[], paymentIds: string[];
const appliedAt = new Date("2026-06-15T14:30:00.000Z");
const reference = `Synthetic-reference-${randomUUID()}`;
const grants = (organizationRole: string) => resolveAssistantActorAuthority({ actorUserId: actorId, organizationId, organizationRole, authenticationSource: "authenticated_request", tenantSource: "tenant_context" }).grants;
const employeeScope = () => ({ organizationId, permissions: grants(employeeOrgRole) });
const context = (tenant = organizationId, permissions = employeeScope().permissions): Omit<AssistantTrustedToolContext, "signal"> => ({
  scope: { organizationId: tenant, userId: actorId }, actor: { userId: actorId, email: null }, permissions,
  context: { contextVersion: "v1", route: "/payments", pageTitle: "Payments", selectedRecordIds: [], activeFilters: [], capturedAt: appliedAt.toISOString(), unsavedChanges: false },
  correlationId: "synthetic-payment-investigation-pg",
});
const service = new InvestigationService();
const runtime = new AssistantOrchestrationService(createAssistantInvestigationToolAdapters(service));

beforeAll(async () => {
  [organizationId, otherOrganizationId] = (await db.insert(organizations).values([
    { name: "Synthetic investigation owner", slug: `payment-investigation-${randomUUID()}` },
    { name: "Synthetic investigation foreign tenant", slug: `payment-investigation-${randomUUID()}` },
  ]).returning()).map((row) => row.id);
  actorId = (await db.insert(users).values({ email: `${randomUUID()}@example.invalid`, role: "employee" }).returning())[0].id;
  // Employee is a global identity role. The tenant role of an ordinary
  // employee is the stored membership's `member`, used by tenantContext.
  employeeOrgRole = (await db.insert(userOrganizations).values({ userId: actorId, organizationId, role: "member" }).returning())[0].role;
  [customerId, staleCustomerId, foreignCustomerId] = (await db.insert(customers).values([
    { organizationId, companyName: "Synthetic current Order customer" },
    { organizationId, companyName: "Synthetic stale Invoice customer" },
    { organizationId: otherOrganizationId, companyName: "Synthetic foreign customer" },
  ]).returning()).map((row) => row.id);
  orderIds = (await db.insert(orders).values([0, 1, 2].map((i) => ({ organizationId, customerId, createdByUserId: actorId, orderNumber: `8810${i}`, total: "1000" }))).returning()).map((row) => row.id);
  invoiceIds = (await db.insert(invoices).values(orderIds.map((orderId, i) => ({ organizationId, customerId: staleCustomerId, orderId, invoiceNumber: 88100 + i, displayNumber: `INV-8810${i}`, createdByUserId: actorId, status: "billed", total: "1000", totalCents: 100000 }))).returning()).map((row) => row.id);
  batchId = (await db.insert(customerPaymentBatches).values({ organizationId, customerId, amountCents: 50000, method: "other", provider: "manual", status: "succeeded", allocationMode: "custom", idempotencyKey: randomUUID(), reference, appliedAt }).returning())[0].id;
  paymentIds = (await db.insert(payments).values(invoiceIds.map((invoiceId, i) => ({ organizationId, invoiceId, customerPaymentBatchId: batchId, amountCents: [20000, 17500, 12500][i], amount: ["200", "175", "125"][i], method: "other", provider: "manual", status: "succeeded", paidAt: appliedAt, appliedAt, notes: "Synthetic private note" }))).returning()).map((row) => row.id);
});

afterAll(async () => {
  const orgs = [organizationId, otherOrganizationId].filter(Boolean);
  if (orgs.length) {
    await db.delete(payments).where(inArray(payments.organizationId, orgs));
    await db.delete(customerPaymentBatches).where(inArray(customerPaymentBatches.organizationId, orgs));
    await db.delete(auditLogs).where(inArray(auditLogs.organizationId, orgs));
    await db.delete(invoices).where(inArray(invoices.organizationId, orgs));
    await db.delete(orders).where(inArray(orders.organizationId, orgs));
    await db.delete(customers).where(inArray(customers.organizationId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  }
  if (actorId) await db.delete(users).where(eq(users.id, actorId));
});

async function financialSnapshot() {
  return {
    payments: await db.select().from(payments).where(eq(payments.organizationId, organizationId)),
    batches: await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.organizationId, organizationId)),
    invoices: await db.select().from(invoices).where(eq(invoices.organizationId, organizationId)),
    orders: await db.select().from(orders).where(eq(orders.organizationId, organizationId)),
    audit: await db.select().from(auditLogs).where(eq(auditLogs.organizationId, organizationId)),
  };
}

test("real receipt reference -> allocations -> Invoices -> Orders/current customer stays read-only under retries and concurrency", async () => {
  const before = await financialSnapshot();
  expect(employeeScope().permissions).not.toContain("finance.read");
  const outbound = jest.fn(() => { throw new Error("External provider calls forbidden in investigation tests"); });
  const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(outbound);
  const transport = jest.spyOn(https, "request").mockImplementation(outbound);
  try {
    const search = await runtime.executeTool("investigation.search", { query: reference, resourceTypes: ["payment"] }, context());
    expect(search.status).toBe("succeeded");
    expect((search.result!.data as any).matches.map((match: any) => match.resource.id)).toEqual([`batch-${batchId}`]);
    const args = { resource: { type: "payment", id: `batch-${batchId}` } };
    const reads = await Promise.all(Array.from({ length: 5 }, () => runtime.executeTool("investigation.get", args, context())));
    for (const read of reads) {
      expect(read.status).toBe("succeeded");
      expect((read.result!.data as any).snapshot).toMatchObject({ method: "other", amountCents: 50000, allocatedCents: 50000, allocationCount: 3, unappliedCents: 0, customer: { id: customerId } });
      expect(new Set((read.result!.data as any).snapshot.allocations.map((allocation: any) => allocation.paymentId))).toEqual(new Set(paymentIds));
    }
    const related = await service.related(employeeScope(), { ...args, resource: { type: "payment", id: `batch-${batchId}` }, depth: 2, limit: 20 });
    expect(new Set(related.data!.edges.filter((edge) => edge.to.type === "invoice").map((edge) => edge.to.id))).toEqual(new Set(invoiceIds));
    expect(new Set(related.data!.edges.filter((edge) => edge.to.type === "order").map((edge) => edge.to.id))).toEqual(new Set(orderIds));
    expect(related.data!.edges.filter((edge) => edge.to.type === "customer").map((edge) => edge.to.id)).toEqual([customerId]);
    for (const invoiceId of invoiceIds) {
      const invoice = await service.get(employeeScope(), { type: "invoice", id: invoiceId });
      expect(invoice.data!.snapshot).toMatchObject({ type: "invoice", customer: { id: customerId } });
      const back = await service.related(employeeScope(), { resource: { type: "invoice", id: invoiceId }, relationships: ["applies_to_invoice"], depth: 1, limit: 12 });
      expect(back.data!.edges.map((edge) => edge.to.id)).toEqual([`batch-${batchId}`]);
    }
    expect(await financialSnapshot()).toEqual(before);
    expect(outbound).not.toHaveBeenCalled();
  } finally { fetch.mockRestore(); transport.mockRestore(); }
});

test("foreign tenant and unrecognized staff authority cannot read or discover a known receipt", async () => {
  const resource = { type: "payment", id: `batch-${batchId}` };
  expect(await runtime.executeTool("investigation.get", { resource }, context(otherOrganizationId))).toMatchObject({ status: "not_found", result: { data: null } });
  expect(await runtime.executeTool("investigation.get", { resource }, context(organizationId, grants("customer")))).toMatchObject({ status: "permission_denied" });
  expect(await runtime.executeTool("investigation.search", { query: reference, resourceTypes: ["payment"] }, context(organizationId, grants("customer")))).toMatchObject({ status: "permission_denied" });
  expect(await runtime.executeTool("investigation.get", { resource }, context(organizationId, ["finance.read"]))).toMatchObject({ status: "permission_denied" });
});

test("neither a fallback contact nor an unjoined customer ID creates a receipt customer link", async () => {
  const { readPaymentReceipt } = await import("../services/paymentReceiptHistoryService");
  const [contact] = await db.insert(customerContacts).values({ organizationId, firstName: "Fallback", lastName: "Contact" }).returning();
  for (const owner of [{ contactId: contact.id, invoiceNumber: 99102 }, { customerId: foreignCustomerId, invoiceNumber: 99103 }]) {
    const reference = String(owner.invoiceNumber).padEnd(255, "R");
    const [invoice] = await db.insert(invoices).values({ organizationId, ...owner, createdByUserId: actorId }).returning();
    const [payment] = await db.insert(payments).values({ organizationId, invoiceId: invoice.id, amount: "10", amountCents: 1000, method: "cash", status: "succeeded", providerTransactionId: reference }).returning();
    const resource = { type: "payment" as const, id: `payment-${payment.id}` };
    const native = await readPaymentReceipt(organizationId, resource.id);
    expect(native?.receipt).toMatchObject({ customerId: null, customerName: owner.contactId ? "Fallback Contact" : null });
    const detail = await runtime.executeTool("investigation.get", { resource }, context());
    expect(detail).toMatchObject({ status: "succeeded", result: { data: { snapshot: { customer: null, reference } } } });
    const related = await service.related(employeeScope(), { resource, relationships: ["belongs_to_customer"], depth: 1, limit: 12 });
    expect(related.data?.edges).toEqual([]);
  }
});

test("a receipt matching an Order number cannot displace that Order in default search", async () => {
  const result = await service.search(employeeScope(), { query: "88100", limit: 1 });
  expect(result.data?.matches.map(match => match.resource.id)).toEqual([orderIds[0]]);
});

test("stored refund lineage and canonical unapplied totals are not promoted to new collections or settlement events", async () => {
  await db.insert(payments).values({ organizationId, invoiceId: invoiceIds[0], amount: "10", amountCents: 1000, method: "other", provider: "stripe", status: "refunded", refundedAt: appliedAt, metadata: { stripeRefund: { originalPaymentId: paymentIds[0] } } });
  // This deliberately mismatched provider lineage must not be guessed into the
  // original manual batch. The canonical receipt service shows it separately.
  const detail = await service.get(employeeScope(), { type: "payment", id: `batch-${batchId}` });
  expect(detail.data!.snapshot).toMatchObject({ type: "payment", allocationCount: 3, refundedCents: 0, allocatedCents: 50000 });
  const history = await service.history(employeeScope(), { resource: { type: "payment", id: `batch-${batchId}` }, limit: 12 });
  expect(history.data!.events).toEqual([]);
});

test("malformed cross-tenant persisted membership cannot expose a foreign Invoice or Order", async () => {
  const [foreignOrder] = await db.insert(orders).values({ organizationId: otherOrganizationId, customerId: foreignCustomerId, createdByUserId: actorId, orderNumber: "99100" }).returning();
  const [foreignInvoice] = await db.insert(invoices).values({ organizationId: otherOrganizationId, customerId: foreignCustomerId, orderId: foreignOrder.id, invoiceNumber: 99100, createdByUserId: actorId }).returning();
  const [badBatch] = await db.insert(customerPaymentBatches).values({ organizationId, customerId, amountCents: 1000, method: "cash", provider: "manual", allocationMode: "custom", idempotencyKey: randomUUID(), appliedAt }).returning();
  await db.insert(payments).values({ organizationId, invoiceId: foreignInvoice.id, customerPaymentBatchId: badBatch.id, amount: "10", amountCents: 1000, method: "cash" });
  expect(await service.get(employeeScope(), { type: "payment", id: `batch-${badBatch.id}` })).toEqual({ status: "not_found", data: null });
  const [badInvoice] = await db.insert(invoices).values({ organizationId, customerId, orderId: foreignOrder.id, invoiceNumber: 99101, createdByUserId: actorId }).returning();
  const read = await service.get(employeeScope(), { type: "invoice", id: badInvoice.id });
  expect(read.data!.snapshot).toMatchObject({ type: "invoice", order: null });
  expect(JSON.stringify(read)).not.toContain(foreignOrder.id);
});
