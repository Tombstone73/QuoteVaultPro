import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "@shared/schema";
import { db, pool } from "../db";
import { canonicalProductionOperations } from "../services/canonicalProductionOperations";
import { ensureProductionMapForOrg } from "../services/productionMapService";
import { loadProductionLineItemStatusRulesForOrganization, appendEvent } from "../routes/production.shared";
import { transitionLineItemWorkflowState } from "../services/lineItemWorkflowService";
import { previewReviewedProductionIntake, reviewedProductionIntakePreviewSchema } from "../services/productionScheduling";
import { productionIntakeBinding } from "../services/assistant/productionIntakeBinding";
import { createAssistantOperatorToolExecutor } from "../services/assistant/operatorToolExecutor";
import { AssistantOperatorRuntime, type AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { createAssistantOrderSearchTool } from "../services/assistant/orderSearchTools";
import { ProductionOperationsService } from "../services/assistant/productionOperationsService";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";

// Real disposable PostgreSQL and native scheduler/routing/ownership only.
// No provider transport, repository mocks, real tenant records or normal workers.
const org = randomUUID(), otherOrg = randomUUID(), actor = randomUUID(), otherActor = randomUUID(), customer = randomUUID();
const typeIds = { roll: randomUUID(), flatbed: randomUUID() }, productIds = { roll: randomUUID(), flatbed: randomUUID() };
let orderNumber = 991000;
type Fixture = { orderId: string; lineIds: string[]; route: "roll" | "flatbed"; orderNumber: string };

async function fixture(route: Fixture["route"], count = 1): Promise<Fixture> {
  const orderId = randomUUID(), lineIds = Array.from({ length: count }, () => randomUUID()), number = String(++orderNumber);
  await db.insert(schema.orders).values({ id: orderId, organizationId: org, customerId: customer, createdByUserId: actor,
    orderNumber: number, state: "open", status: "new", subtotal: "10.00", tax: "0.00", total: "10.00" });
  await db.insert(schema.orderLineItems).values(lineIds.map((id, index) => ({ id, orderId, productId: productIds[route], sortOrder: index,
    description: `Synthetic native intake ${index + 1}`, quantity: 1, unitPrice: "10.00", totalPrice: "10.00",
    workflowState: "new" as const, status: "new", requiresPrepress: false, requiresDesign: false, requiresProofApproval: false })));
  return { orderId, lineIds, route, orderNumber: number };
}

async function nativeIntake(f: Fixture) {
  return canonicalProductionOperations.intakeLineItems({ organizationId: org, orderId: f.orderId, lineItemIds: f.lineIds,
    actorUserId: actor, loadRoutingRules: loadProductionLineItemStatusRulesForOrganization, appendEvent });
}

async function saved(f: Fixture) {
  const jobs = await db.select().from(schema.productionJobs).where(and(eq(schema.productionJobs.organizationId, org), eq(schema.productionJobs.orderId, f.orderId)));
  const events = jobs.length ? await db.select().from(schema.productionEvents).where(and(eq(schema.productionEvents.organizationId, org), inArray(schema.productionEvents.productionJobId, jobs.map(job => job.id)))) : [];
  const lines = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, f.orderId)).orderBy(schema.orderLineItems.sortOrder);
  const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, f.orderId));
  return { jobs, events, lines, order };
}

async function snapshot() {
  const tables = (await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
  const result: Record<string, string> = {};
  for (const { tablename } of tables) {
    const name = String(tablename).replaceAll('"', '""');
    result[tablename] = (await pool.query(`SELECT md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),'')) AS hash FROM public."${name}" t`)).rows[0].hash;
  }
  return result;
}

function onlyChanged(before: Record<string, string>, after: Record<string, string>, allowed: string[]) {
  expect(Object.keys(after).filter(table => before[table] !== after[table] && !allowed.includes(table))).toEqual([]);
}
const nativeTables = ["production_jobs", "production_events", "order_line_items", "orders", "order_audit_log", "audit_logs"];
const inspect = (f: Fixture) => previewReviewedProductionIntake({ organizationId: org, actorUserId: actor, orderId: f.orderId, lineItemIds: f.lineIds });

async function gatewayContext(f: Fixture, companions: Fixture[] = []): Promise<AssistantOperatorTrustedContext> {
  const permissions = resolveAssistantActorAuthority({ actorUserId: actor, organizationId: org, organizationRole: "owner",
    authenticationSource: "authenticated_request", tenantSource: "tenant_context" }).grants;
  const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: `/orders/${f.orderId}`, pageTitle: "Order",
    entityType: "order", entityId: f.orderId, displayedOrderLineIds: f.lineIds, capturedAt: new Date().toISOString(), unsavedChanges: false });
  // Actual native read adapter resolves the displayed identity references. The
  // record IDs/numbers below are never supplied by the scripted decision maker.
  const records: Array<{ orderId: string; orderNumber: string }> = [];
  for (const target of [f, ...companions]) {
    const result = await createAssistantOrderSearchTool().execute({ query: target.orderNumber, sort: "newest", page: 1, limit: 20 }, { scope: { organizationId: org, userId: actor },
      actor: { userId: actor, email: null }, permissions, context, correlationId: randomUUID(), signal: new AbortController().signal });
    expect(result.status).toBe("succeeded");
    const row = (result.data as { orders: Array<{ orderId: string; orderNumber: string }> }).orders.find(row => row.orderId === target.orderId);
    expect(row).toBeDefined(); if (!row) throw new Error("Native order lookup did not resolve the synthetic target");
    records.push({ orderId: row.orderId, orderNumber: row.orderNumber });
  }
  return { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" },
    conversationId: randomUUID(), permissions, context, correlationId: randomUUID(), goal: `Schedule order ${f.orderNumber} for production.`,
    task: { id: randomUUID(), domain: "orders", canonicalProductIntentProposalId: null, entityReferences: [],
      displayedOrderGroup: { source: "orders.search", capturedAt: new Date().toISOString(), records } } };
}
function gateway() { return createAssistantOperatorToolExecutor(() => {}, createApplicationOperationTools([productionIntakeBinding()])); }
function call(context: AssistantOperatorTrustedContext, args: Record<string, unknown>) {
  return gateway().execute({ toolName: "application.prepare_change", arguments: { operation: "production.intake_line_items", arguments: args }, context });
}

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  expect(url.hostname).toBe("127.0.0.1"); expect(url.port).toBe("55632"); expect(url.pathname).toBe("/printershero_intake_test");
  const identity = (await pool.query("SELECT current_database() AS name,inet_server_port() AS port,host(inet_server_addr()) AS host,current_setting('data_directory') AS data")).rows[0];
  expect(identity).toMatchObject({ name: "printershero_intake_test", port: 55632, host: "127.0.0.1" });
  expect(identity.data.replaceAll("\\", "/").toLowerCase()).toBe(`${process.cwd()}/.kilo/cache/assistant-intake-55632-7248-20261130`.replaceAll("\\", "/").toLowerCase());
  await db.insert(schema.organizations).values([org, otherOrg].map(id => ({ id, name: "Synthetic native intake", slug: id, prepressDefaultEnabled: false })));
  await db.insert(schema.users).values([actor, otherActor].map(id => ({ id, email: `${id}@example.invalid`, role: "admin" })));
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner", isDefault: true }, { organizationId: otherOrg, userId: otherActor, role: "owner", isDefault: true }]);
  await db.insert(schema.customers).values({ id: customer, organizationId: org, companyName: "Synthetic intake buyer",
    creditLimit: "1000000.00", creditLimitConfiguredAt: new Date() });
  // Route keys are explicit configured Product Type defaults, never inferred
  // from product/order names. The native map owns station/step identities.
  expect((await ensureProductionMapForOrg(org)).failed).toEqual([]);
  await db.insert(schema.productTypes).values((Object.keys(typeIds) as Fixture["route"][]).map((route, index) => ({ id: typeIds[route], organizationId: org,
    name: `Synthetic Type ${index + 1}`, defaultStationKey: route, defaultStepKey: "queued", requiresPrepressOverride: false })));
  await db.insert(schema.products).values((Object.keys(productIds) as Fixture["route"][]).map((route, index) => ({ id: productIds[route], organizationId: org,
    productTypeId: typeIds[route], name: `Synthetic Product ${index + 1}`, description: "QA only", requiresProductionJob: true, isActive: true })));
}, 120000);
afterAll(async () => { await pool.end(); });

test("native scheduler uses configured routing for two distinct Orders without completion or fulfillment effects", async () => {
  const first = await fixture("roll"), second = await fixture("flatbed");
  const before = await snapshot();
  for (const f of [first, second]) {
    const result = await nativeIntake(f);
    expect(result.success).toBe(true); expect(result.data.failed).toEqual([]);
    expect(result.data.createdJobCount).toBe(1);
    expect(result.data.scheduled).toMatchObject([{ lineItemId: f.lineIds[0], stationKey: f.route, stepKey: "queued", routingReason: "product_type_default_station" }]);
    const state = await saved(f);
    expect(state.jobs).toHaveLength(1); expect(state.jobs[0]).toMatchObject({ organizationId: org, orderId: f.orderId, lineItemId: f.lineIds[0], stationKey: f.route, status: "queued", completedAt: null });
    expect(state.lines[0]).toMatchObject({ workflowState: "ready_for_production", status: "in_production", standaloneProductionCompletedQuantity: 0 });
    expect(state.order).toMatchObject({ state: "open", status: "in_production", productionCompletedAt: null, total: "10.00" });
    expect(state.events.some(event => event.type === "intake")).toBe(true);
    expect(state.events.some(event => event.type === "timer_started" || event.type === "timer_stopped")).toBe(false);
  }
  onlyChanged(before, await snapshot(), nativeTables);
});

test("exact native blocker: ordinary scheduling is not a substitute for the canonical workflow transition validator", async () => {
  const held = await fixture("roll");
  await db.update(schema.orderLineItems).set({ workflowState: "on_hold" }).where(eq(schema.orderLineItems.id, held.lineIds[0]));
  const before = await snapshot();
  await expect(db.transaction(tx => transitionLineItemWorkflowState(tx, { organizationId: org, lineItemId: held.lineIds[0],
    toState: "ready_for_production", actorUserId: actor }))).rejects.toThrow(/transition|hold/i);
  expect(await snapshot()).toEqual(before);
  // This is deliberately the ordinary native scheduler, not a gateway fallback.
  // Its direct workflow writes demonstrate why a reviewed GO must remain closed
  // until the existing policy validator and all native effects can be shared.
  const legacy = await nativeIntake(held);
  expect(legacy.data.failed).toEqual([]); expect(legacy.data.createdJobCount).toBe(1);
  expect((await saved(held)).lines[0].workflowState).toBe("ready_for_production");
});

test("native per-line failures retain their actual credit blocker instead of becoming fabricated success", async () => {
  const f = await fixture("flatbed"), heldCustomer = randomUUID();
  await db.insert(schema.customers).values({ id: heldCustomer, organizationId: org, companyName: "Synthetic no-credit buyer", creditLimit: "0.00", creditLimitConfiguredAt: new Date() });
  await db.update(schema.orders).set({ customerId: heldCustomer }).where(eq(schema.orders.id, f.orderId));
  const before = await snapshot(), result = await nativeIntake(f);
  // The current scheduler envelope says success even when every item failed.
  // Protected intake must use native verified outcomes, never this bit alone.
  expect(result.success).toBe(true); expect(result.data.createdJobCount).toBe(0);
  expect(result.data.failed).toMatchObject([{ lineItemId: f.lineIds[0], code: "PRODUCTION_CREDIT_HOLD", step: "route_line_item_to_production" }]);
  expect((await saved(f)).jobs).toEqual([]); expect(await snapshot()).toEqual(before);
});

test("ordinary native scheduling can partially commit, so its envelope cannot authorize protected all-or-nothing intake", async () => {
  const f = await fixture("roll", 2), invalidType = randomUUID(), invalidProduct = randomUUID();
  await db.insert(schema.productTypes).values({ id: invalidType, organizationId: org, name: "Synthetic invalid configuration",
    defaultStationKey: "missing_fixture_station", defaultStepKey: "queued", requiresPrepressOverride: false });
  await db.insert(schema.products).values({ id: invalidProduct, organizationId: org, productTypeId: invalidType,
    name: "Synthetic unavailable destination", description: "QA negative fixture", requiresProductionJob: true, isActive: true });
  await db.update(schema.orderLineItems).set({ productId: invalidProduct }).where(eq(schema.orderLineItems.id, f.lineIds[1]));
  const result = await nativeIntake(f);
  expect(result.success).toBe(true); expect(result.data.createdJobCount).toBe(1);
  expect(result.data.failed).toHaveLength(1); expect(result.data.failed[0]).toMatchObject({ lineItemId: f.lineIds[1] });
  expect(result.data.failed[0].message).toContain("station row not found");
  const state = await saved(f);
  expect(state.jobs).toHaveLength(1); expect(state.jobs[0].lineItemId).toBe(f.lineIds[0]);
  expect(state.lines[0].workflowState).toBe("ready_for_production"); expect(state.lines[1].workflowState).toBe("new");
});

test("native diagnostic preview resolves two configured Orders exactly, repeats read-only, and never certifies a GO", async () => {
  const fixtures = [await fixture("roll"), await fixture("flatbed")];
  const before = await snapshot();
  for (const f of fixtures) {
    const review = reviewedProductionIntakePreviewSchema.parse(await inspect(f));
    expect(review).toMatchObject({ status: "inspection_only", readOnly: true, executionAvailable: false,
      input: { organizationId: org, actorUserId: actor, orderId: f.orderId, lineItemIds: f.lineIds },
      lines: [{ lineItemId: f.lineIds[0], currentWorkflowState: "new", productionEligible: true, activeOwnerJobIds: [], historicalJobCount: 0,
        initialRoute: { stationKey: f.route, stepKey: "queued", reason: "product_type_default_station" }, routingMode: "initial_route",
        targetWorkflowState: "ready_for_production", credit: { held: false }, expectedEffects: null, blockers: ["NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] }] });
    expect(review.limitations.join(" ")).toMatch(/no read-only effect planner|not transaction-bound/i);
    expect(await inspect(f)).toEqual(review);
    expect((await saved(f)).jobs).toEqual([]);
  }
  expect(await snapshot()).toEqual(before);
});

test("a stale routing inspection changes its fingerprint and remains non-executable rather than replaying old destinations", async () => {
  const f = await fixture("roll"), old = await inspect(f);
  await db.update(schema.productTypes).set({ defaultStationKey: "flatbed" }).where(eq(schema.productTypes.id, typeIds.roll));
  try {
    const before = await snapshot(), fresh = await inspect(f);
    expect(fresh.fingerprint).not.toBe(old.fingerprint);
    expect(old.lines[0].initialRoute?.stationKey).toBe("roll"); expect(fresh.lines[0].initialRoute?.stationKey).toBe("flatbed");
    expect(old.executionAvailable).toBe(false); expect(fresh.executionAvailable).toBe(false);
    expect(await snapshot()).toEqual(before); expect((await saved(f)).jobs).toEqual([]);
  } finally {
    await db.update(schema.productTypes).set({ defaultStationKey: "roll" }).where(eq(schema.productTypes.id, typeIds.roll));
  }
});

test("mixed-Order and cross-tenant selections cannot obtain another parent's job identity or an executable partial review", async () => {
  const first = await fixture("roll"), second = await fixture("flatbed");
  await nativeIntake(second);
  const before = await snapshot();
  const mixed = await previewReviewedProductionIntake({ organizationId: org, actorUserId: actor, orderId: first.orderId, lineItemIds: [...first.lineIds, ...second.lineIds] });
  expect(mixed.executionAvailable).toBe(false);
  expect(mixed.lines[1]).toMatchObject({ lineItemId: second.lineIds[0], activeOwnerJobIds: [], historicalJobCount: 0,
    initialRoute: null, productionEligible: null, expectedEffects: null,
    blockers: ["LINE_ITEM_UNAVAILABLE_IN_ORDER", "NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] });
  const foreignJobs = (await saved(second)).jobs.map(job => job.id);
  expect(foreignJobs.every(id => !JSON.stringify(mixed).includes(id))).toBe(true);
  await expect(previewReviewedProductionIntake({ organizationId: otherOrg, actorUserId: otherActor, orderId: first.orderId, lineItemIds: first.lineIds })).rejects.toMatchObject({ code: "ORDER_NOT_FOUND" });
  expect(await snapshot()).toEqual(before); expect((await saved(first)).jobs).toEqual([]);
});

test("real gateway discovery -> inspection -> candidate preview reports the native blocker for two Orders, not fictional GO success", async () => {
  const fixtures = [await fixture("roll"), await fixture("flatbed")];
  for (const f of fixtures) {
    const context = await gatewayContext(f, fixtures.filter(other => other !== f));
    const before = await snapshot();
    const expected = [
      { toolName: "application.operations", arguments: { entityType: "order" } },
      { toolName: "application.operations", arguments: { operation: "production.intake_line_items" } },
      { toolName: "application.prepare_change", arguments: { operation: "production.intake_line_items", arguments: { orderId: f.orderId, lineItemIds: f.lineIds } } },
    ];
    let decision = 0;
    const native = gateway(), calls: Array<{ toolName: string; arguments: Record<string, unknown> }> = [];
    const runtime = new AssistantOperatorRuntime({ decide: async input => {
      expect(input.goal).toBe(context.goal); expect(input.observations).toHaveLength(decision);
      const last = input.observations.at(-1);
      if (last) expect(last.status).toBe("succeeded");
      if (decision === 1) expect(last!.result!.data).toMatchObject({ operations: expect.arrayContaining([
        expect.objectContaining({ name: "production.intake_line_items", confirmation: "unavailable" }),
      ]) });
      if (decision === 2) expect(last!.result!.data).toMatchObject({ name: "production.intake_line_items", classification: "inspection_only",
        nativeService: "previewReviewedProductionIntake", confirmation: "unavailable", inputSchema: expect.any(Object), previewSchema: expect.any(Object), resultSchema: expect.any(Object) });
      const next = expected[decision++];
      return next ? { kind: "call_tools", calls: [next] }
        : { kind: "complete", response: "PrintersHero inspected the routing candidates only. No jobs were scheduled. Reviewed GO is unavailable because native workflow effects are not verified; use the staff scheduling action." };
    } }, { catalog: native.catalog, execute: async input => {
      calls.push({ toolName: input.toolName, arguments: input.arguments }); return native.execute(input);
    } });
    const result = await runtime.run({ goal: context.goal, taskId: context.task!.id, trustedContext: context });
    expect(decision).toBe(4); expect(calls).toEqual(expected);
    const preview = result.observations[2].result!.data;
    expect(preview).toMatchObject({ status: "inspection_only", readOnly: true, executionAvailable: false, executable: false,
      lines: [{ lineItemId: f.lineIds[0], initialRoute: { stationKey: f.route, stepKey: "queued", reason: "product_type_default_station" },
        expectedEffects: null, blockers: ["NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] }] });
    for (const key of ["input", "fingerprint", "proposalFingerprint", "productionIntakeSessionId", "plan", "confirmationToken"]) expect(preview).not.toHaveProperty(key);
    expect(result.observations.some(observation => observation.presentation?.cards.some(card => card.kind === "action_proposal"))).toBe(false);
    expect(await snapshot()).toEqual(before); expect((await saved(f)).jobs).toEqual([]);
  }
});

test("gateway inspection replay is read-only and never mints a proposal, session, confirmation, job or event", async () => {
  const f = await fixture("roll"), context = await gatewayContext(f);
  const before = await snapshot(), first = await call(context, { orderId: f.orderId, lineItemIds: f.lineIds });
  const replay = await call(context, { orderId: f.orderId, lineItemIds: f.lineIds });
  expect(first.status).toBe("succeeded"); expect(first.result?.data).toMatchObject({ executable: false, executionAvailable: false });
  expect(first.presentation).toBeUndefined(); expect(replay.result).toEqual(first.result); expect(replay.presentation).toBeUndefined();
  expect(await snapshot()).toEqual(before);
});

test("gateway refuses ambiguous/multi-Order and malformed partial-action requests; unavailable lines cannot become applied partial work", async () => {
  const first = await fixture("roll"), second = await fixture("flatbed"), context = await gatewayContext(first, [second]);
  const before = await snapshot();
  const multi = await call({ ...context, goal: `Schedule order ${first.orderNumber} and order ${second.orderNumber} for production.` }, { orderId: first.orderId, lineItemIds: first.lineIds });
  expect(multi.status).toBe("rejected");
  expect((await call({ ...context, goal: `Schedule order ${second.orderNumber} for production.` }, { orderId: first.orderId, lineItemIds: first.lineIds })).status).toBe("rejected");
  for (const args of [
    { orderId: first.orderId, lineItemIds: [] }, { orderId: first.orderId, lineItemIds: [first.lineIds[0], first.lineIds[0]] },
    { orderIds: [first.orderId, second.orderId], lineItemIds: [...first.lineIds, ...second.lineIds] },
    { orderId: first.orderId, lineItemIds: first.lineIds, stationKey: "flatbed" },
    { orderId: first.orderId, lineItemIds: first.lineIds, organizationId: otherOrg },
  ]) expect((await call(context, args)).status).toBe("rejected");
  const mixed = await call(context, { orderId: first.orderId, lineItemIds: [...first.lineIds, ...second.lineIds] });
  expect(mixed.result?.data).toMatchObject({ executable: false, executionAvailable: false,
    lines: [{ expectedEffects: null }, { initialRoute: null, activeOwnerJobIds: [], blockers: ["LINE_ITEM_UNAVAILABLE_IN_ORDER", "NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] }] });
  expect(mixed.presentation).toBeUndefined(); expect(await snapshot()).toEqual(before);
});

test("current intake grants govern discovery and preparation; wrong-tenant references cannot produce facts or a proposal", async () => {
  const f = await fixture("flatbed"), context = await gatewayContext(f);
  const before = await snapshot(), denied = { ...context, permissions: ["assistant.internal_staff"] };
  const list = await gateway().execute({ toolName: "application.operations", arguments: { entityType: "order" }, context: denied });
  expect((list.result?.data as { operations: unknown[] }).operations).toEqual([]);
  expect((await call(denied, { orderId: f.orderId, lineItemIds: f.lineIds })).status).toBe("rejected");
  expect((await productionIntakeBinding().execute({ arguments: { orderId: f.orderId, lineItemIds: f.lineIds }, context: denied })).status).toBe("permission_denied");
  const foreign = await call({ ...context, scope: { organizationId: otherOrg, userId: otherActor }, actor: { userId: otherActor, email: null, organizationRole: "owner" } }, { orderId: f.orderId, lineItemIds: f.lineIds });
  expect(foreign.status).toBe("rejected"); expect(foreign.result).toBeUndefined(); expect(foreign.presentation).toBeUndefined();
  expect(await snapshot()).toEqual(before);
});

test("legacy text cannot turn an inspection-only intake into a stored actionable review or GO", async () => {
  const f = await fixture("roll"), service = new ProductionOperationsService(), before = await snapshot();
  const response = await service.respond({ organizationId: org, userId: actor, conversationId: randomUUID(), message: `schedule line items ${f.lineIds.join(",")}` });
  expect(response.handled).toBe(true); expect(response.cards.some(card => card.kind === "action_proposal")).toBe(false);
  expect(response.response).toMatch(/no reviewed native route|unavailable/i);
  expect(await snapshot()).toEqual(before); expect((await saved(f)).jobs).toEqual([]);
});

test("real concurrent inspections isolate an uncommitted revision and never treat either observation as execution authority", async () => {
  const first = await fixture("roll"), second = await fixture("flatbed"), writer = await pool.connect();
  let committed = false;
  try {
    await writer.query("BEGIN");
    await writer.query("UPDATE order_line_items SET workflow_state='on_hold',updated_at=clock_timestamp() WHERE id=$1", [first.lineIds[0]]);
    const during = await Promise.all([inspect(first), inspect(second)]);
    expect(during[0].lines[0].currentWorkflowState).toBe("new");
    expect(during[1].lines[0].initialRoute?.stationKey).toBe("flatbed");
    expect(during.every(review => review.executionAvailable === false)).toBe(true);
    await writer.query("COMMIT"); committed = true;
    const before = await snapshot(), after = await inspect(first);
    expect(after.lines[0].currentWorkflowState).toBe("on_hold"); expect(after.fingerprint).not.toBe(during[0].fingerprint);
    expect(after.executionAvailable).toBe(false); expect(await snapshot()).toEqual(before);
    expect((await saved(first)).jobs).toEqual([]); expect((await saved(second)).jobs).toEqual([]);
  } finally {
    if (!committed) await writer.query("ROLLBACK"); writer.release();
  }
});

test.each([
  "Send both lines on this order to production.",
  "Schedule lines 1 and 2 on this order for production.",
])("natural same-Order multi-line inspection has no complete or partial GO: %s", async goal => {
  const f = await fixture("roll", 2);
  await db.update(schema.orderLineItems).set({ productId: productIds.flatbed }).where(eq(schema.orderLineItems.id, f.lineIds[1]));
  const context = { ...await gatewayContext(f), goal }, before = await snapshot();
  const discovery = await gateway().execute({ toolName: "application.operations", arguments: { entityType: "order" }, context });
  expect(discovery.result?.data).toMatchObject({ operations: expect.arrayContaining([
    expect.objectContaining({ name: "production.intake_line_items", confirmation: "unavailable" }),
  ]) });
  const metadata = await gateway().execute({ toolName: "application.operations", arguments: { operation: "production.intake_line_items" }, context });
  expect(metadata.result?.data).toMatchObject({ classification: "inspection_only", confirmation: "unavailable" });
  if (goal.includes("lines 1 and 2")) {
    expect((await call(context, { orderId: f.orderId, lineItemIds: [...f.lineIds].reverse() })).status).toBe("rejected");
    expect((await call(context, { orderId: f.orderId, lineItemIds: [f.lineIds[0]] })).status).toBe("rejected");
  }
  const completeSelection = await call(context, { orderId: f.orderId, lineItemIds: f.lineIds });
  expect(completeSelection.status).toBe("succeeded");
  expect(completeSelection.result?.data).toMatchObject({ executable: false, executionAvailable: false, lines: [
    { lineItemId: f.lineIds[0], productionEligible: true, initialRoute: { stationKey: "roll" }, expectedEffects: null },
    { lineItemId: f.lineIds[1], productionEligible: true, initialRoute: { stationKey: "flatbed" }, expectedEffects: null },
  ] });
  expect(completeSelection.presentation).toBeUndefined(); expect(await snapshot()).toEqual(before);

  // A changed second line must not turn the first eligible line into a partial
  // applied action. This is diagnostic evidence only, not a prepared batch GO.
  await db.update(schema.orderLineItems).set({ productionBypassed: true }).where(eq(schema.orderLineItems.id, f.lineIds[1]));
  const changed = await snapshot();
  const partial = await call(context, { orderId: f.orderId, lineItemIds: f.lineIds });
  expect(partial.result?.data).toMatchObject({ executable: false, executionAvailable: false, lines: [
    { lineItemId: f.lineIds[0], productionEligible: true, expectedEffects: null },
    { lineItemId: f.lineIds[1], productionEligible: false, initialRoute: null, expectedEffects: null,
      blockers: ["LINE_ITEM_NON_PRODUCTION_OR_BYPASSED", "NATIVE_WORKFLOW_EFFECTS_NOT_VERIFIED"] },
  ] });
  expect(partial.presentation).toBeUndefined();
  for (const key of ["plan", "confirmationToken", "productionIntakeSessionId", "proposalFingerprint"]) expect(partial.result?.data).not.toHaveProperty(key);
  expect((await call(context, { orderId: f.orderId, lineItemIds: f.lineIds })).result).toEqual(partial.result);
  expect(await snapshot()).toEqual(changed);
  const state = await saved(f);
  expect(state.jobs).toEqual([]); expect(state.events).toEqual([]);
  expect(state.lines.every(line => line.workflowState === "new" && line.status === "new")).toBe(true);
  expect(state.order).toMatchObject({ state: "open", status: "new", productionCompletedAt: null });
});
