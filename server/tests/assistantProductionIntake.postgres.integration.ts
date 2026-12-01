import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "@shared/schema";
import { assistantContextEnvelopeSchema, assistantStructuredCardSchema } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { canonicalProductionOperations } from "../services/canonicalProductionOperations";
import { ensureProductionMapForOrg } from "../services/productionMapService";
import { loadProductionLineItemStatusRulesForOrganization, appendEvent } from "../routes/production.shared";
import { registerProductionConfigRoutes } from "../routes/productionConfig.routes";
import { previewReviewedProductionIntake } from "../services/productionScheduling";
import { productionIntakeBinding } from "../services/assistant/productionIntakeBinding";
import { createApplicationOperationTools } from "../services/assistant/applicationOperationTools";
import { createAssistantOperatorToolExecutor } from "../services/assistant/operatorToolExecutor";
import type { AssistantOperatorTrustedContext, AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";
import { AssistantService } from "../services/assistant/assistantService";
import { ProductionOperationsService, productionIntakeReceiptSchema, intakeReceiptSteps } from "../services/assistant/productionOperationsService";
import { createProductionOperationExecutionCommand } from "../services/assistant/execution/productionOperationsCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { registerAssistantExecutionRoutes } from "../routes/assistantExecution.routes";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";
import { OrdersRepository } from "../storage/orders.repo";

// Real owned PostgreSQL, native scheduler and current planning HTTP routes.
// Only provider decisions and authenticated HTTP identity are synthetic. There
// are no repository/workflow/provider-transport mocks or live business workers.
// The disposable current-schema projection is not the full migration chain.
const org = randomUUID(), otherOrg = randomUUID(), actor = randomUUID(), otherActor = randomUUID(), customer = randomUUID();
const typeIds = { roll: randomUUID(), flatbed: randomUUID() }, productIds = { roll: randomUUID(), flatbed: randomUUID() };
const operation = "production.intake_line_items" as const;
const dataDirectory = `${process.cwd()}/.kilo/cache/assistant-intake-55632-20261201`;
const reader = new OrdersRepository(db);
let orderNumber = 991000;
type Fixture = { orderId: string; lineIds: string[]; route: "roll" | "flatbed"; orderNumber: string };

async function fixture(route: Fixture["route"], count = 1): Promise<Fixture> {
  const orderId = randomUUID(), lineIds = Array.from({ length: count }, () => randomUUID()), number = String(++orderNumber);
  await db.insert(schema.orders).values({ id: orderId, organizationId: org, customerId: customer, createdByUserId: actor,
    orderNumber: number, state: "open", status: "new", subtotal: (10 * count).toFixed(2), tax: "0.00", total: (10 * count).toFixed(2) });
  await db.insert(schema.orderLineItems).values(lineIds.map((id, index) => ({ id, orderId, productId: productIds[route], sortOrder: index,
    description: `Synthetic native intake ${index + 1}`, quantity: 1, width: "24", height: "18", unitPrice: "10.00", totalPrice: "10.00",
    materialUsageJson: [{ materialId: "historical-synthetic-media", materialName: "Historical media", quantityUsed: 3, unitOfMeasure: "sqft" }],
    optionSelectionsJson: { schemaVersion: 2, selected: { sides: { value: "double" } } },
    pbv2SnapshotJson: { synthetic: true, pricing: { totalCents: 1000 } },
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
async function commercial(f: Fixture) {
  const { order, lines } = await saved(f);
  return { orderNumber: order.orderNumber, customerId: order.customerId, subtotal: order.subtotal, total: order.total, tax: order.tax,
    lines: lines.map(line => ({ id: line.id, quantity: line.quantity, width: line.width, height: line.height, productId: line.productId,
      unitPrice: line.unitPrice, totalPrice: line.totalPrice, materialUsageJson: line.materialUsageJson,
      optionSelectionsJson: line.optionSelectionsJson, pbv2SnapshotJson: line.pbv2SnapshotJson })) };
}
async function snapshot() {
  const connection = await pool.connect();
  try {
    await connection.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = (await connection.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    const result: Record<string, string> = {};
    for (const { tablename } of tables) {
      const name = String(tablename).replaceAll('"', '""');
      result[tablename] = (await connection.query(`SELECT md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),'')) AS hash FROM public."${name}" t`)).rows[0].hash;
    }
    await connection.query("COMMIT"); return result;
  } catch (error) { await connection.query("ROLLBACK"); throw error; }
  finally { connection.release(); }
}
function onlyChanged(before: Record<string, string>, after: Record<string, string>, allowed: string[]) {
  expect(Object.keys(after).filter(table => before[table] !== after[table] && !allowed.includes(table))).toEqual([]);
}
const nativeTables = ["production_jobs", "production_events", "order_line_items", "orders", "order_audit_log", "audit_logs", "production_station_steps"];
const preparationTables = ["assistant_production_intake_sessions", "ai_operator_tasks", "ai_turns", "ai_messages", "ai_context_snapshots", "ai_conversations", "ai_audit_events", "ai_tool_executions"];
const executionTables = [...nativeTables, "assistant_production_intake_sessions", "ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
const inspect = (f: Fixture) => previewReviewedProductionIntake({ organizationId: org, actorUserId: actor, orderId: f.orderId, lineItemIds: f.lineIds });

function authority() {
  return resolveAssistantActorAuthority({ actorUserId: actor, organizationId: org, organizationRole: "owner",
    authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
}
async function pageContext(f: Fixture) {
  const detail = await reader.getOrderById(org, f.orderId);
  expect(detail).toBeDefined();
  const displayed = detail!.lineItems.map(line => line.id);
  expect(displayed).toEqual(f.lineIds);
  return assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: `/orders/${f.orderId}`, pageTitle: "Order",
    entityType: "order", entityId: f.orderId, displayedOrderLineIds: displayed, capturedAt: new Date().toISOString(), unsavedChanges: false });
}
async function trustedContext(f: Fixture): Promise<AssistantOperatorTrustedContext> {
  return { scope: { organizationId: org, userId: actor }, actor: { userId: actor, email: null, organizationRole: "owner" },
    conversationId: randomUUID(), permissions: authority().grants, context: await pageContext(f), correlationId: randomUUID(),
    goal: f.lineIds.length === 1 ? "Schedule this order for production." : "Schedule lines 1 and 2 on this order for production." };
}
function gateway() { return createAssistantOperatorToolExecutor(() => {}, createApplicationOperationTools([productionIntakeBinding()])); }
function call(context: AssistantOperatorTrustedContext, args: Record<string, unknown>) {
  return gateway().execute({ toolName: "application.prepare_change", arguments: { operation, arguments: args }, context });
}
function planner() {
  const command = createProductionOperationExecutionCommand(operation, new ProductionOperationsService());
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), {
    get: name => name === command.name ? command : undefined, list: () => [command],
  }, { allowProductionExecution: true });
}
function planningApp(userId = actor, organizationId = org) {
  const app = express(); app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: userId, accountType: "INTERNAL_USER" } }); next(); };
  const tenant: express.RequestHandler = async (req, res, next) => {
    const [membership] = await db.select().from(schema.userOrganizations).where(and(eq(schema.userOrganizations.organizationId, organizationId), eq(schema.userOrganizations.userId, userId)));
    if (!membership) { res.sendStatus(403); return; }
    Object.assign(req, { organizationId, orgRole: membership.role }); next();
  };
  registerAssistantExecutionRoutes(app, { isAuthenticated: auth, tenantContext: tenant }, { service: planner(),
    conversationRepository: new DrizzleAssistantRepository(), enablement: { isEnabled: async () => true } });
  return app;
}
function staffApp() {
  const app = express(); app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: actor, role: "admin", accountType: "INTERNAL_USER" }, organizationId: org, orgRole: "owner" }); next(); };
  registerProductionConfigRoutes(app, { isAuthenticated: auth, tenantContext: auth, isAdminOrOwner: auth, assertInternalUser: () => true });
  return app;
}

async function preparedTurn(f: Fixture, goal?: string, expectProposal = true) {
  const context = await pageContext(f), repository = new DrizzleAssistantRepository(), scope = { organizationId: org, userId: actor };
  const conversation = await repository.createConversation({ ...scope, title: "Synthetic executable intake acceptance" });
  const message = goal ?? (f.lineIds.length === 1 ? "Schedule this order for production." : "Schedule lines 1 and 2 on this order for production.");
  const expected = [
    { toolName: "application.operations", arguments: { entityType: "order" } },
    { toolName: "application.operations", arguments: { operation } },
    { toolName: "application.prepare_change", arguments: { operation, arguments: { orderId: f.orderId, lineItemIds: f.lineIds } } },
  ];
  let decision = 0; const calls: typeof expected = [], observations: unknown[] = [];
  const provider: AssistantOperatorDecisionProvider = { async decide(input) {
    expect(input.goal).toBe(message); expect(input.observations).toHaveLength(decision);
    if (decision === 1) expect(input.observations[0].result?.data).toMatchObject({ operations: expect.arrayContaining([
      expect.objectContaining({ name: operation, confirmation: "GO after review" }),
    ]) });
    if (decision === 2) expect(input.observations[1].result?.data).toMatchObject({ name: operation, classification: "protected_change",
      confirmation: "GO after review", inputSchema: expect.any(Object), previewSchema: expect.any(Object), resultSchema: expect.any(Object) });
    const next = expected[decision++];
    return next ? { kind: "call_tools", calls: [next] } : { kind: "complete", response: expectProposal
      ? "Review the native production scheduling proposal. Nothing has been scheduled; use its dedicated GO control after review."
      : "No production change has been submitted. Review the native gate evidence before taking further action." };
  } };
  const service = new AssistantService(repository, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
    undefined, undefined, undefined, undefined, undefined, () => provider, undefined, undefined,
    (audit, semanticTools) => {
      const actual = createAssistantOperatorToolExecutor(audit, semanticTools);
      return { catalog: actual.catalog, execute: async input => {
        calls.push({ toolName: input.toolName, arguments: input.arguments } as typeof expected[number]);
        expect(input.context.context.displayedOrderLineIds).toEqual(f.lineIds); expect(input.context.scope).toEqual(scope);
        try { const observed = await actual.execute(input); observations.push(observed); return observed; }
        catch (error) { observations.push({ toolName: input.toolName, error: error instanceof Error ? error.stack : String(error) }); throw error; }
      } };
    }, { resolveProvider: async () => ({ enabled: true, provider: "openai", model: "synthetic-no-transport",
      endpoint: "https://never-called.example.invalid", apiKey: "synthetic", providerMode: "printershero_managed" }) } as any);
  const before = await snapshot(), native = await saved(f);
  const turn = await service.createTurn(scope, conversation.id, { userId: actor, email: null, ipAddress: null, userAgent: null,
    organizationRole: "owner", permissions: authority().grants }, { message, context, attachmentIds: [] });
  if (turn.status !== "responded") throw new Error(`Synthetic native gateway turn failed: ${JSON.stringify({ decision, calls,
    observations: observations.map((item: any) => ({ toolName: item.toolName, status: item.status, failureCode: item.failureCode,
      warning: item.warning, error: item.error, classification: item.result?.data?.classification, confirmation: item.result?.data?.confirmation })) })}`);
  expect(turn.status).toBe("responded"); expect(decision).toBe(4); expect(calls).toEqual(expected);
  expect(await saved(f)).toEqual(native);
  onlyChanged(before, await snapshot(), expectProposal ? preparationTables : preparationTables.filter(table => table !== "assistant_production_intake_sessions"));
  const stored = await new DrizzleAssistantRepository().getConversation({ ...scope, conversationId: conversation.id });
  const storedMessage = stored!.messages.find(item => item.id === turn.assistantMessage.id)!;
  const cards = (storedMessage.structuredCards ?? []).map(card => assistantStructuredCardSchema.parse(card));
  const proposal = cards.find(card => card.kind === "action_proposal" && card.plan?.action === operation);
  if (expectProposal) expect(proposal).toBeDefined(); else expect(proposal).toBeUndefined();
  const [storedContext] = await db.select().from(schema.aiContextSnapshots).where(eq(schema.aiContextSnapshots.turnId, turn.turnId));
  expect(storedContext.sanitizedContext.displayedOrderLineIds).toEqual(f.lineIds);
  return { conversation, context, turn, proposal };
}
async function reviewedPlan(f: Fixture, goal?: string) {
  const prepared = await preparedTurn(f, goal);
  if (!prepared.proposal || prepared.proposal.kind !== "action_proposal" || !prepared.proposal.plan) throw new Error("No actual stored native intake action card");
  const args = { productionIntakeSessionId: prepared.proposal.plan.productionIntakeSessionId,
    proposalFingerprint: prepared.proposal.plan.proposalFingerprint };
  expect(args).toMatchObject({ productionIntakeSessionId: expect.any(String), proposalFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const planned = await request(planningApp()).post(`/api/assistant/conversations/${prepared.conversation.id}/plans`).send({ turnId: prepared.turn.turnId, context: prepared.context });
  expect(planned.status).toBe(201);
  const { plan, confirmationToken } = planned.body.data;
  expect(plan).toMatchObject({ action: operation, turnId: prepared.turn.turnId, status: "awaiting_confirmation", executable: true });
  return { ...prepared, args, plan, confirm: { expectedPlanVersion: plan.planVersion, confirmationToken, context: prepared.context } };
}
type ReviewedPlan = Awaited<ReturnType<typeof reviewedPlan>>;
async function go(p: ReviewedPlan, userId = actor, organizationId = org) {
  return request(planningApp(userId, organizationId)).post(`/api/assistant/plans/${p.plan.id}/confirmations`).send(p.confirm);
}
function receiptLines(result: any): Array<{ commandName: string; status: string; summary: string }> {
  expect(result.steps).toEqual(expect.any(Array));
  expect(result.steps.length).toBeGreaterThan(0);
  expect(result.steps.every((step: any) => step.commandName === operation && typeof step.summary === "string")).toBe(true);
  return result.steps;
}
async function replay(p: ReviewedPlan, result: any) {
  const after = await snapshot(), again = await go(p);
  const visible = (value: any) => ({ status: value.status, summary: value.summary, steps: value.steps });
  if (result.status === "succeeded") {
    expect(again.status).toBe(200); expect(visible(again.body.data.result)).toEqual(visible(result));
  } else {
    // Current planning deliberately forbids another GO on terminal failed or
    // partial plans. The already-confirmed native command must still replay
    // its actual durable receipt without attempting failed lines again.
    expect(again.status).toBe(409); expect(again.body.error.code).toBe("plan_transition_invalid");
  }
  const native = productionIntakeReceiptSchema.parse(await new ProductionOperationsService().executeConfirmed({
    organizationId: org, actorUserId: actor, commandName: operation, planId: p.plan.id,
    productionIntakeSessionId: String(p.args.productionIntakeSessionId), proposalFingerprint: String(p.args.proposalFingerprint),
  }));
  expect(visible({ ...native, steps: intakeReceiptSteps(native.lines).map(step => ({ ...step, status: step.status === "unknown" ? "failed" : step.status })) })).toEqual(visible(result));
  const restored = await request(planningApp()).get(`/api/assistant/plans/${p.plan.id}`);
  expect(restored.status).toBe(200); expect(visible(restored.body.data.executionResult)).toEqual(visible(result));
  expect(await snapshot()).toEqual(after);
}
async function failIntakeEvent(lineId: string) {
  const name = `qa_intake_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.order_line_item_id='${lineId}' AND NEW.type='intake' THEN RAISE EXCEPTION 'synthetic intake event fault'; END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON production_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  return async () => { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON production_events`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); };
}
async function failFinalSessionAck(sessionId: string) {
  const name = `qa_ack_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${sessionId}' AND NEW.status='created' THEN RAISE EXCEPTION 'synthetic final session acknowledgement fault'; END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON assistant_production_intake_sessions FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  return async () => { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON assistant_production_intake_sessions`); await pool.query(`DROP FUNCTION IF EXISTS ${name}()`); };
}

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  expect(url.hostname).toBe("127.0.0.1"); expect(url.port).toBe("55632"); expect(url.pathname).toBe("/printershero_intake_test");
  const identity = (await pool.query("SELECT current_database() AS name,inet_server_port() AS port,host(inet_server_addr()) AS host,current_setting('data_directory') AS data")).rows[0];
  expect(identity).toMatchObject({ name: "printershero_intake_test", port: 55632, host: "127.0.0.1" });
  expect(identity.data.replaceAll("\\", "/").toLowerCase()).toBe(dataDirectory.replaceAll("\\", "/").toLowerCase());
  await db.insert(schema.organizations).values([org, otherOrg].map(id => ({ id, name: "Synthetic executable intake", slug: id, prepressDefaultEnabled: false })));
  await db.insert(schema.users).values([actor, otherActor].map(id => ({ id, email: `${id}@example.invalid`, role: "admin", accountType: "INTERNAL_USER" as const })));
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner", isDefault: true },
    { organizationId: otherOrg, userId: otherActor, role: "owner", isDefault: true }, { organizationId: org, userId: otherActor, role: "owner" }]);
  await db.insert(schema.customers).values({ id: customer, organizationId: org, companyName: "Synthetic intake buyer", creditLimit: "1000000.00", creditLimitConfiguredAt: new Date() });
  expect((await ensureProductionMapForOrg(org)).failed).toEqual([]);
  await db.insert(schema.productTypes).values((Object.keys(typeIds) as Fixture["route"][]).map((route, index) => ({ id: typeIds[route], organizationId: org,
    name: `Synthetic Type ${index + 1}`, defaultStationKey: route, defaultStepKey: "queued", requiresPrepressOverride: false })));
  await db.insert(schema.products).values((Object.keys(productIds) as Fixture["route"][]).map((route, index) => ({ id: productIds[route], organizationId: org,
    productTypeId: typeIds[route], name: `Synthetic Product ${index + 1}`, description: "QA only", requiresProductionJob: true, isActive: true })));
  // The real postcommit hook skips before notifications when no mapping exists.
  expect(await db.select().from(schema.workflowStatusPillMappings)).toHaveLength(0);
}, 120000);
afterAll(async () => { await pool.end(); });

test("staff reviewed preview and execution use the same native configured multi-line scheduler without commercial or fulfillment effects", async () => {
  const f = await fixture("roll", 2), history = await commercial(f);
  await db.update(schema.orderLineItems).set({ productId: productIds.flatbed }).where(eq(schema.orderLineItems.id, f.lineIds[1]));
  const commercialBefore = await commercial(f), beforeReview = await snapshot();
  const preview = await request(staffApp()).post(`/api/orders/${f.orderId}/production/intake/preview`).send({ lineItemIds: f.lineIds });
  expect(preview.status).toBe(200); expect(preview.body.data.executionAvailable).toBe(true);
  expect(await snapshot()).toEqual(beforeReview);
  const result = await request(staffApp()).post(`/api/orders/${f.orderId}/production/intake/execute`).send({ reviewed: preview.body.data });
  expect(result.status).toBe(200); expect(result.body.data.failed).toEqual([]); expect(result.body.data.createdJobCount).toBe(2);
  const state = await saved(f);
  expect(state.jobs).toHaveLength(2); expect(state.jobs.find(job => job.lineItemId === f.lineIds[0])?.stationKey).toBe("roll");
  expect(state.jobs.find(job => job.lineItemId === f.lineIds[1])?.stationKey).toBe("flatbed");
  expect(state.events.filter(event => event.type === "intake")).toHaveLength(2);
  expect(state.order).toMatchObject({ state: "open", productionCompletedAt: null });
  expect(await commercial(f)).toEqual(commercialBefore); expect(history.total).toBe(commercialBefore.total);
  onlyChanged(beforeReview, await snapshot(), nativeTables);
});

test.each(["roll", "flatbed"] as const)("generic discovery -> persisted action card -> current plan/GO schedules native %s work once", async route => {
  const f = await fixture(route), history = await commercial(f), p = await reviewedPlan(f), before = await snapshot();
  const response = await go(p);
  expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("succeeded"); expect(response.body.data.plan.status).toBe("succeeded");
  const lines = receiptLines(response.body.data.result);
  expect(lines).toHaveLength(1); expect(lines[0].summary).toContain(f.lineIds[0]); expect(lines[0].summary).toContain(route);
  const state = await saved(f);
  expect(state.jobs).toEqual([expect.objectContaining({ organizationId: org, orderId: f.orderId, lineItemId: f.lineIds[0], stationKey: route, status: "queued", completedAt: null })]);
  expect(state.events.filter(event => event.type === "intake")).toHaveLength(1); expect(state.events.every(event => event.actorUserId === actor)).toBe(true);
  expect(state.lines[0]).toMatchObject({ workflowState: "ready_for_production", status: "in_production", standaloneProductionCompletedQuantity: 0 });
  expect(state.order).toMatchObject({ state: "open", status: "in_production", productionCompletedAt: null });
  onlyChanged(before, await snapshot(), executionTables); expect(await commercial(f)).toEqual(history);
  await replay(p, response.body.data.result);
});

test("natural same-Order multi-line GO preserves each configured destination and original displayed selection", async () => {
  const f = await fixture("roll", 2);
  await db.update(schema.orderLineItems).set({ productId: productIds.flatbed }).where(eq(schema.orderLineItems.id, f.lineIds[1]));
  const context = await trustedContext(f), before = await snapshot();
  expect((await call(context, { orderId: f.orderId, lineItemIds: [...f.lineIds].reverse() })).status).toBe("rejected");
  expect((await call(context, { orderId: f.orderId, lineItemIds: [f.lineIds[0]] })).status).toBe("rejected");
  expect(await snapshot()).toEqual(before);
  const p = await reviewedPlan(f), history = await commercial(f), response = await go(p);
  expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("succeeded");
  expect(receiptLines(response.body.data.result)).toHaveLength(2);
  f.lineIds.forEach((id, index) => expect(receiptLines(response.body.data.result)[index].summary).toContain(id));
  const state = await saved(f);
  expect(state.jobs).toHaveLength(2);
  expect(state.jobs.find(job => job.lineItemId === f.lineIds[0])?.stationKey).toBe("roll");
  expect(state.jobs.find(job => job.lineItemId === f.lineIds[1])?.stationKey).toBe("flatbed");
  expect(state.events.filter(event => event.type === "intake")).toHaveLength(2);
  expect(await commercial(f)).toEqual(history); await replay(p, response.body.data.result);
});

test.each([1, 2])("real per-line transaction fault for %i selected lines persists actual outcomes and replay never retries failed work", async count => {
  const f = await fixture("roll", count), p = await reviewedPlan(f), history = await commercial(f);
  const remove = await failIntakeEvent(f.lineIds[count - 1]);
  let response: Awaited<ReturnType<typeof go>>;
  try { response = await go(p); } finally { await remove(); }
  expect(response!.status).toBe(200);
  expect(response!.body.data.result.status).toBe(count === 1 ? "failed" : "partially_failed");
  expect(response!.body.data.plan.status).toBe(count === 1 ? "failed" : "partially_failed");
  const outcomes = receiptLines(response!.body.data.result);
  expect(outcomes).toHaveLength(count); expect(outcomes[count - 1].summary).toMatch(/fault|failed|unverified|not.*verified/i);
  const state = await saved(f);
  expect(state.jobs).toHaveLength(count - 1); expect(state.events.filter(event => event.type === "intake")).toHaveLength(count - 1);
  expect(state.lines[count - 1]).toMatchObject({ workflowState: "new", status: "new" });
  if (count === 2) expect(state.lines[0]).toMatchObject({ workflowState: "ready_for_production", status: "in_production" });
  expect(state.order.productionCompletedAt).toBeNull(); expect(await commercial(f)).toEqual(history);
  await replay(p, response!.body.data.result);
  expect((await saved(f)).jobs).toHaveLength(count - 1);
});

test.each([1, 2])("%i committed native line receipts survive a final assistant-session acknowledgement failure without retrying production", async count => {
  const f = await fixture("roll", count), p = await reviewedPlan(f), remove = await failFinalSessionAck(String(p.args.productionIntakeSessionId));
  let response: Awaited<ReturnType<typeof go>>;
  try { response = await go(p); } finally { await remove(); }
  expect(response!.status).toBe(200); expect(response!.body.data.result.status).toBe("succeeded");
  expect(response!.body.data.plan.status).toBe("succeeded"); expect(response!.body.data.result.summary).toMatch(/unverified/i);
  expect(receiptLines(response!.body.data.result)).toHaveLength(count);
  const state = await saved(f); expect(state.jobs).toHaveLength(count); expect(state.events.filter(event => event.type === "intake")).toHaveLength(count);
  const [session] = await db.select().from(schema.assistantProductionIntakeSessions).where(eq(schema.assistantProductionIntakeSessions.id, String(p.args.productionIntakeSessionId)));
  expect(session.status).toBe("preview_ready");
  expect(session.intakeJson.lines).toEqual(f.lineIds.map(lineItemId => expect.objectContaining({ lineItemId, status: "succeeded", job: expect.objectContaining({ id: expect.any(String) }) })));
  const before = await snapshot(), service = new ProductionOperationsService();
  const receiptInput = { organizationId: org, actorUserId: actor, planId: p.plan.id,
    productionIntakeSessionId: String(p.args.productionIntakeSessionId), proposalFingerprint: String(p.args.proposalFingerprint) };
  expect(await service.readExecutingIntakeReceipt(receiptInput)).toMatchObject({ summary: response!.body.data.result.summary, steps: response!.body.data.result.steps });
  expect(await service.readExecutingIntakeReceipt({ ...receiptInput, actorUserId: otherActor })).toBeNull();
  expect(await service.readExecutingIntakeReceipt({ ...receiptInput, organizationId: otherOrg })).toBeNull();
  expect(await service.readExecutingIntakeReceipt({ ...receiptInput, planId: randomUUID() })).toBeNull();
  expect(await snapshot()).toEqual(before); await replay(p, response!.body.data.result);
  expect((await saved(f)).jobs.map(job => job.id).sort()).toEqual(state.jobs.map(job => job.id).sort());
});

test("existing active owner is reused, never duplicated or replaced by a fabricated intermediate success", async () => {
  const f = await fixture("roll"); await nativeIntake(f);
  const [owner] = (await saved(f)).jobs, p = await reviewedPlan(f), response = await go(p);
  expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("succeeded");
  const state = await saved(f); expect(state.jobs).toHaveLength(1); expect(state.jobs[0].id).toBe(owner.id);
  expect(receiptLines(response.body.data.result)[0].summary).toMatch(/reus|existing/i);
  await replay(p, response.body.data.result);
});

test("progressed ownership that cannot certify canonical scheduler reuse is declined without reverting or replacing it", async () => {
  const f = await fixture("roll"); await nativeIntake(f);
  const [owner] = (await saved(f)).jobs;
  const [station] = await db.select().from(schema.stations).where(and(eq(schema.stations.organizationId, org), eq(schema.stations.key, "cutting")));
  expect(station).toBeDefined();
  await pool.query("UPDATE production_jobs SET station_key='cutting',station_id=$1,step_key='queued',status='in_progress',updated_at=clock_timestamp() WHERE id=$2", [station.id, owner.id]);
  const before = await snapshot(), previous = await saved(f), review = await inspect(f);
  expect(review.lines[0].expectedEffects).toBeNull(); expect(review.lines[0].blockers).toContain("NATIVE_EXACT_REUSE_UNVERIFIABLE");
  expect(review.lines[0].activeOwnerJobIds).toEqual([owner.id]); expect(await snapshot()).toEqual(before);
  await preparedTurn(f, undefined, false);
  const state = await saved(f); expect(state.jobs).toHaveLength(1);
  expect(state.jobs[0]).toMatchObject({ id: owner.id, stationKey: "cutting", stepKey: "queued", status: "in_progress", completedAt: null });
  expect(state).toEqual(previous);
});

test.each(["quantity", "routing", "hold", "proof", "credit"] as const)("%s changes after review stale the existing GO instead of applying different effects", async changed => {
  const f = await fixture("roll"), p = await reviewedPlan(f);
  if (changed === "quantity") await db.update(schema.orderLineItems).set({ quantity: 2, updatedAt: new Date() }).where(eq(schema.orderLineItems.id, f.lineIds[0]));
  if (changed === "routing") await db.update(schema.productTypes).set({ defaultStationKey: "flatbed" }).where(eq(schema.productTypes.id, typeIds.roll));
  if (changed === "hold") await db.update(schema.orderLineItems).set({ workflowState: "on_hold" }).where(eq(schema.orderLineItems.id, f.lineIds[0]));
  if (changed === "proof") await db.update(schema.orders).set({ proofApprovalPolicyOverride: "force_required" }).where(eq(schema.orders.id, f.orderId));
  if (changed === "credit") await db.update(schema.customers).set({ creditLimit: "0.00" }).where(eq(schema.customers.id, customer));
  try {
    const before = await snapshot(), response = await go(p);
    expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("failed"); expect(response.body.data.plan.status).toBe("failed");
    expect(receiptLines(response.body.data.result)[0].summary).toMatch(/stale|review|hold|proof|credit|changed/i);
    expect((await saved(f)).jobs).toEqual([]);
    onlyChanged(before, await snapshot(), executionTables.filter(table => !nativeTables.includes(table)));
    await replay(p, response.body.data.result);
  } finally {
    if (changed === "routing") await db.update(schema.productTypes).set({ defaultStationKey: "roll" }).where(eq(schema.productTypes.id, typeIds.roll));
    if (changed === "credit") await db.update(schema.customers).set({ creditLimit: "1000000.00" }).where(eq(schema.customers.id, customer));
  }
});

test.each(["hold", "proof", "credit"] as const)("native staff scheduling and assistant preparation both honor current %s denial", async gate => {
  const f = await fixture("roll");
  if (gate === "hold") await db.update(schema.orderLineItems).set({ workflowState: "on_hold" }).where(eq(schema.orderLineItems.id, f.lineIds[0]));
  if (gate === "proof") await db.update(schema.orders).set({ proofApprovalPolicyOverride: "force_required" }).where(eq(schema.orders.id, f.orderId));
  if (gate === "credit") {
    const heldCustomer = randomUUID(); await db.insert(schema.customers).values({ id: heldCustomer, organizationId: org, companyName: "Synthetic no-credit buyer", creditLimit: "0.00", creditLimitConfiguredAt: new Date() });
    await db.update(schema.orders).set({ customerId: heldCustomer }).where(eq(schema.orders.id, f.orderId));
  }
  const before = await snapshot();
  const staff = await request(staffApp()).post(`/api/orders/${f.orderId}/production/schedule`).send({ lineItemIds: f.lineIds });
  expect(staff.status).toBe(200); expect(staff.body.data.failed).toHaveLength(1); expect(staff.body.data.createdJobCount).toBe(0);
  expect(staff.body.data.failed[0].code).toMatch(gate === "hold" ? /HOLD/ : gate === "proof" ? /PROOF/ : /CREDIT/);
  const single = await request(staffApp()).post(`/api/production/intake/from-line-item/${f.lineIds[0]}`).send({});
  if (gate === "hold") { expect(single.status).toBe(409); expect(single.body.code).toMatch(/HOLD/); }
  else {
    // Preserve the existing single-line endpoint's legacy error serialization;
    // only the held-line staff restriction is newly approved. Both forms deny
    // the same native gate and neither may partially mutate business records.
    expect([409, 500]).toContain(single.status);
    if (single.status === 409) expect(single.body.code).toMatch(gate === "proof" ? /PROOF/ : /CREDIT/);
    else expect(single.body.error).toEqual(expect.any(String));
  }
  expect(await snapshot()).toEqual(before);
  await preparedTurn(f, undefined, false); expect((await saved(f)).jobs).toEqual([]);
});

test("a read-only inquiry has native evidence but no stored action card, intake session or GO", async () => {
  const f = await fixture("flatbed"), count = (await db.select().from(schema.assistantProductionIntakeSessions)).length;
  await preparedTurn(f, "What would happen if this order were scheduled for production? Do not schedule anything.", false);
  expect(await db.select().from(schema.assistantProductionIntakeSessions)).toHaveLength(count);
  expect((await saved(f)).jobs).toEqual([]);
});

test("tenant, actor, current permission and malformed or multi-Order inputs cannot borrow an executable proposal", async () => {
  const f = await fixture("roll"), other = await fixture("flatbed"), context = await trustedContext(f), before = await snapshot();
  const denied = { ...context, permissions: ["assistant.internal_staff"] };
  expect((await productionIntakeBinding().execute({ arguments: { orderId: f.orderId, lineItemIds: f.lineIds }, context: denied })).status).toBe("permission_denied");
  for (const args of [
    { orderId: f.orderId, lineItemIds: [] }, { orderId: f.orderId, lineItemIds: [f.lineIds[0], f.lineIds[0]] },
    { orderIds: [f.orderId, other.orderId], lineItemIds: [...f.lineIds, ...other.lineIds] },
    { orderId: f.orderId, lineItemIds: f.lineIds, stationKey: "flatbed" }, { orderId: f.orderId, lineItemIds: f.lineIds, organizationId: otherOrg },
  ]) expect((await call(context, args)).status).toBe("rejected");
  const unavailable = await call(context, { orderId: f.orderId, lineItemIds: other.lineIds });
  expect(unavailable.presentation?.cards.some(card => card.kind === "action_proposal") ?? false).toBe(false);
  expect(unavailable.result?.data).toMatchObject({ readOnly: true, lines: [
    { lineItemId: other.lineIds[0], expectedEffects: null, initialRoute: null, activeOwnerJobIds: [], blockers: ["LINE_ITEM_UNAVAILABLE_IN_ORDER"] },
  ] });
  expect(unavailable.result?.data).not.toHaveProperty("proposal");
  const foreign = await call({ ...context, scope: { organizationId: otherOrg, userId: otherActor }, actor: { userId: otherActor, email: null, organizationRole: "owner" } }, { orderId: f.orderId, lineItemIds: f.lineIds });
  expect(foreign.status).toBe("rejected"); expect(await snapshot()).toEqual(before);
  const p = await reviewedPlan(f), beforeGO = await snapshot();
  const wrongActor = await go(p, otherActor, org), wrongTenant = await go(p, otherActor, otherOrg);
  expect([403, 404, 409]).toContain(wrongActor.status); expect([403, 404, 409]).toContain(wrongTenant.status);
  expect(wrongActor.body).not.toHaveProperty("data.result"); expect(wrongTenant.body).not.toHaveProperty("data.result");
  expect((await saved(f)).jobs).toEqual([]); onlyChanged(beforeGO, await snapshot(), ["ai_audit_events"]);
});

test("concurrent confirmations return one durable result and one native owner/history, not competing active jobs", async () => {
  const f = await fixture("flatbed"), p = await reviewedPlan(f);
  const responses = await Promise.all([go(p), go(p)]);
  expect(responses.every(response => [200, 409].includes(response.status))).toBe(true);
  const successes = responses.filter(response => response.status === 200);
  expect(successes.length).toBeGreaterThan(0);
  for (const response of successes) expect(response.body.data.result).toEqual(successes[0].body.data.result);
  for (const response of responses.filter(response => response.status === 409)) expect(response.body.error.code).toBe("plan_transition_invalid");
  const state = await saved(f); expect(state.jobs).toHaveLength(1); expect(state.events.filter(event => event.type === "intake")).toHaveLength(1);
  await replay(p, successes[0].body.data.result);
});
