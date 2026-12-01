import { expect, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";
import { z } from "zod";
import { bindOrderLineTarget, resolveVerifiedOrderLine } from "../services/assistant/gatewayTargetBinding";
import type { AssistantOperatorObservation, AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";

const time = "2026-12-01T00:00:00.000Z";
const ctx = (goal: string, ...analysisObservations: AssistantOperatorObservation[]): AssistantOperatorTrustedContext => ({
  scope: { organizationId: "org", userId: "user" }, conversationId: "chat", correlationId: "corr", actor: { userId: "user", email: null },
  goal, analysisObservations, permissions: ["assistant.internal_staff"], context: assistantContextEnvelopeSchema.parse({ contextVersion: "v1", pageTitle: "Order", capturedAt: time, unsavedChanges: false, route: "/orders/o1", entityType: "order", entityId: "o1", displayedOrderLineIds: ["a", "b"] }),
});
const observed = (toolName: string, data: Record<string, unknown>): AssistantOperatorObservation => ({ toolName, step: 1, status: "succeeded", result: { status: "succeeded", data } });
const summary = (ids: string[], coverage = "complete", orderId = "o1") => observed("orders.get_summary", {
  order: { entityType: "order", recordId: orderId, label: "Order 999", sourceLink: { label: "Order 999", entityType: "order", entityId: orderId, href: `/orders/${orderId}`, capturedAt: time }, freshness: time },
  canonicalOrderNumber: "123", displayNumber: "SHOP-812", operational: { priority: "normal", statusPill: null, poNumber: null, jobLabel: null, production: null, fulfillmentStatus: "open", billingStatus: "open",
    coverage: { lineItems: coverage, production: "unavailable", invoices: "unavailable", proof: "unavailable", artwork: "unavailable", prepress: "unavailable" },
    lineItems: ids.map((lineItemId, i) => ({ lineItemId, sequence: i + 1, label: "Banner", productName: null, materialName: null, orderedPieces: 3, dimensions: null, finishedSquareFeet: null, sidedness: "unavailable", status: "open", workflowState: "open", stations: [] })) },
});
const bind = (target: string, args: Record<string, unknown>, ...obs: AssistantOperatorObservation[]) => bindOrderLineTarget(ctx(`Get ${target} into production.`, ...obs), args);

test.each(["order 123", "ORD-00123", "Order ORD 123", "#123", "order SHOP-812", "this order"])('binds %s and infers the only complete line', target => {
  expect(bind(target, {}, summary(["a"]))).toEqual({ ok: true, arguments: { orderId: "o1", lineItemIds: ["a"] } });
});
test.each(["order 12", "order 999", "order 123 and 456", "order 123 except the banner", "the first line on order 123", "this order or order 123"])('rejects %s', target => {
  expect(bind(target, { lineItemIds: ["a"] }, summary(["a"])).ok).toBe(false);
});
test("requires one unique order and complete, non-conflicting line coverage", () => {
  const one = summary(["a"]);
  for (const observations of [[one, summary(["a"], "complete", "o2")], [summary(["a"], "partial")], [one, summary(["b"])], [{ ...one, status: "partial" as const }]]) {
    expect(bind("order 123", { lineItemIds: ["a"] }, ...observations).ok).toBe(false);
  }
  expect(bind("this order", { lineItemIds: ["a"] }).ok).toBe(false);
  expect(bind("order 123", { orderId: "o2" }, one).ok).toBe(false);
  expect(bindOrderLineTarget({ ...ctx("Schedule order 123", one), permissions: [] }, {}).ok).toBe(false);
});
test("whole orders require all proven lines; visible ordinals require their exact order", () => {
  const two = summary(["a", "b"]);
  for (const selected of [undefined, [], ["a"], ["b", "b"], ["a", "other"]]) expect(bind("order 123", { lineItemIds: selected }, two).ok).toBe(false);
  expect(bind("order 123", { lineItemIds: ["b", "a"] }, two).ok).toBe(true);
  expect(bind("line 2 on this order", { lineItemIds: ["b"] }).ok).toBe(true);
  expect(bind("line 2 on this order", { lineItemIds: ["b"] }, summary(["a"])).ok).toBe(false);
  expect(bind("lines 1 and 2 on this order", { lineItemIds: ["b", "a"] }).ok).toBe(false);
});

test("fresh summaries replace stale facts; failed or partial reads cannot reuse old lines", () => {
  const old = summary(["a"]), fresh = summary(["new-a", "new-b"]);
  const failed: AssistantOperatorObservation = { toolName: "orders.get_summary", step: 2, status: "not_found" };
  for (const later of [failed, summary(["a"], "partial"), { ...old, status: "partial" as const }]) {
    expect(resolveVerifiedOrderLine(ctx("", old, later), "123", 1)).toBeUndefined();
    expect(bind("order 123", {}, old, later).ok).toBe(false);
  }
  expect(resolveVerifiedOrderLine(ctx("", old, failed, fresh), "123", 2)).toEqual({ orderId: "o1", lineItemId: "new-b" });
  expect(bind("order 123", { lineItemIds: ["new-a", "new-b"] }, old, fresh).ok).toBe(true);
  expect(bind("all lines except line 2 on this order", { lineItemIds: ["b"] }, fresh).ok).toBe(false);
});
test("released investigation and displayed records prove identity but never completeness", () => {
  const source = { type: "order", label: "Not an identifier", canonicalOrderNumber: "77", id: "o1", href: "/orders/o1" };
  const good = { resource: source, summary: "Order", match: "exact" };
  const search = (resolution: string, match: string) => observed("investigation.search", { resolution, matches: [{ ...good, match }], limit: 8 });
  const goal = "line 1 on order 77";
  expect(bind(goal, {}, search("resolved", "exact")).ok).toBe(true);
  expect(bind(goal, {}, search("resolved", "partial")).ok).toBe(false);
  expect(bind(goal, {}, search("ambiguous", "exact")).ok).toBe(false);
  expect(bind("order 77", {}, search("resolved", "exact")).ok).toBe(false);
  const groupContext = { ...ctx(`Schedule ${goal}`), task: { ...ctx("").task!, displayedOrderGroup: { source: "orders.search" as const, records: [{ orderId: "o1", orderNumber: "77" }], capturedAt: time } } };
  expect(bindOrderLineTarget(groupContext, {}).ok).toBe(true);
});

test("uses exact number fields on a complete search page, never a provenance label or an incomplete page", () => {
  const status = { status: "new", statusSource: "legacy_status", statusPillId: null, statusPillValue: null };
  const page = { orders: [{ orderId: "o1", orderNumber: "SHOP-812", canonicalOrderNumber: "123", displayNumber: "SHOP-812", customer: { name: "Acme" }, ...status, legacyStatus: "new", state: "open", total: 1, createdAt: time, priority: "normal", sourceLink: { entityType: "order", entityId: "o1", label: "999", href: "/orders/o1", capturedAt: time } }],
    statusGrouping: { scope: "returned_page", groups: [{ ...status, returnedOrders: 1, orderIds: ["o1"] }] }, appliedFilters: {}, pagination: { page: 1, pageSize: 1, totalPages: 1, hasNext: false, hasPrev: false }, returnedOrders: 1, totalMatchingOrders: 1 };
  for (const ref of ["order 123", "order SHOP-812"]) expect(bind(`line 1 on ${ref}`, {}, observed("orders.search", page)).ok).toBe(true);
  expect(bind("line 1 on order 999", {}, observed("orders.search", page)).ok).toBe(false);
  expect(bind("line 1 on order 123", {}, observed("orders.search", { ...page, totalMatchingOrders: 2 })).ok).toBe(false);
  const changed = { ...page, orders: page.orders.map(row => ({ ...row, summary: { lineItemsCount: 2 } })) };
  expect(bind("order 123", {}, summary(["a"]), observed("orders.search", changed)).ok).toBe(false);
});

test("shared prepare enforces grants and strict business schema around target binding", async () => {
  let calls = 0;
  const schema = z.object({ orderId: z.string(), lineItemIds: z.array(z.string()) }).strict();
  const [, prepare] = createApplicationOperationTools([{ name: "test.review", description: "test", action: { operation: "test.review", nativeService: "test", entityType: "order", requiredPermissions: ["can.prepare"], contextAvailable: c => Boolean(c.analysisObservations?.length), targetBinding: bindOrderLineTarget, input: schema, preview: schema, result: schema, sideEffects: [], overrides: null, validation: "test" }, execute: async () => { calls++; return { status: "succeeded" }; } }]);
  const context = { ...ctx("Schedule order 123 for production", summary(["a"])), permissions: ["assistant.internal_staff", "can.prepare"] };
  const call = (args: Record<string, unknown>, trusted = context) => prepare.execute({ arguments: { operation: "test.review", arguments: args }, context: trusted });
  expect(await call({ lineItemIds: ["wrong"] })).toMatchObject({ status: "rejected", failureCode: "target_binding_rejected" });
  expect((await call({ organizationId: "other" })).status).toBe("rejected");
  expect(await call({}, { ...context, analysisObservations: [] })).toMatchObject({ status: "rejected", failureCode: "target_binding_rejected" });
  expect((await call({}, { ...context, analysisObservations: [], permissions: [] })).failureCode).toBeUndefined();
  expect((await call({}, { ...context, permissions: ["assistant.internal_staff"] })).status).toBe("rejected");
  expect(calls).toBe(0);
  expect((await call({})).status).toBe("succeeded");
  expect(calls).toBe(1);
});
