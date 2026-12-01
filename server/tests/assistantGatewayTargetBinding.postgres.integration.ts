import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import * as schema from "@shared/schema";
import { assistantContextEnvelopeSchema, assistantStructuredCardSchema } from "@shared/assistantContracts";
import { db, pool } from "../db";
import { ensureProductionMapForOrg } from "../services/productionMapService";
import { AssistantService } from "../services/assistant/assistantService";
import { createAssistantOperatorToolExecutor } from "../services/assistant/operatorToolExecutor";
import type { AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";
import { ProductionOperationsService } from "../services/assistant/productionOperationsService";
import { createProductionOperationExecutionCommand } from "../services/assistant/execution/productionOperationsCommands";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { registerAssistantExecutionRoutes } from "../routes/assistantExecution.routes";
import { DrizzleAssistantExecutionRepository } from "../storage/assistantExecution.repo";
import { DrizzleAssistantRepository } from "../storage/assistant.repo";

// Run only in a git-archive a53bc6cf7 scratch tree with the named target-binding
// overlays. Never import the unrelated dirty native scheduler or existing tests.
// PostgreSQL, reads, persistence, native intake/GO and replay are real. Only
// provider decisions and authenticated HTTP identities are synthetic.
const baseline = "a53bc6cf7b88cade7f089ce4d524fd8a9d1f8f87";
const operation = "production.intake_line_items" as const;
const nativeBlobs: Record<string, string> = {
  "server/services/productionScheduling.ts": "9f91730736223bbeaa21637000f156c304e74b46",
  "server/services/productionRoutingResolver.ts": "6bd5d71058906af7b4bcbcbd125ae3bbf726c150",
  "server/routes/productionConfig.routes.ts": "c1e10f2f1cf04af1316fad14f1042c50554ef5e6",
};
const actor = randomUUID(), otherActor = randomUUID();
type Order = { orderId: string; number: string; lineIds: string[] };
type Tenant = { org: string; customer: string; product: string; target: Order; decoy: Order };

function gitBlob(file: string) {
  // Match canonical Git text on Windows, changing CRLF only, not statements.
  const bytes = Buffer.from(readFileSync(path.resolve(file), "utf8").replace(/\r\n/g, "\n"));
  return createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
}
async function makeOrder(org: string, customer: string, product: string, number: string): Promise<Order> {
  const orderId = randomUUID(), lineIds = [randomUUID()];
  await db.insert(schema.orders).values({ id: orderId, organizationId: org, customerId: customer, createdByUserId: actor,
    orderNumber: number, state: "open", status: "new", shippingMethod: "pickup", subtotal: "10.00", total: "10.00" });
  await db.insert(schema.orderLineItems).values({ id: lineIds[0], orderId, productId: product, sortOrder: 0,
    description: `Synthetic ${number} established line`, quantity: 1, unitPrice: "10.00", totalPrice: "10.00", width: "24", height: "18",
    workflowState: "new", status: "new", requiresPrepress: false, requiresDesign: false, requiresProofApproval: false,
    optionSelectionsJson: { schemaVersion: 2, selected: { sides: { value: "double" } } }, pbv2SnapshotJson: { synthetic: true, pricing: { totalCents: 1000 } } });
  return { orderId, number, lineIds };
}
async function tenant(withTarget = true): Promise<Tenant> {
  const org = randomUUID(), customer = randomUUID(), product = randomUUID(), typeId = randomUUID();
  await db.insert(schema.organizations).values({ id: org, name: "Synthetic archived target binding", slug: org, prepressDefaultEnabled: false });
  await db.insert(schema.userOrganizations).values([{ organizationId: org, userId: actor, role: "owner" }, { organizationId: org, userId: otherActor, role: "owner" }]);
  await db.insert(schema.customers).values({ id: customer, organizationId: org, companyName: "Synthetic scoped buyer", creditLimit: "1000000.00", creditLimitConfiguredAt: new Date() });
  expect((await ensureProductionMapForOrg(org)).failed).toEqual([]);
  // The station is an explicit configured Product Type default, never inferred
  // from a product/customer name or synthesized by the provider.
  await db.insert(schema.productTypes).values({ id: typeId, organizationId: org, name: "Synthetic configured type", defaultStationKey: "roll", defaultStepKey: "queued", requiresPrepressOverride: false });
  await db.insert(schema.products).values({ id: product, organizationId: org, productTypeId: typeId, name: "Synthetic established product", description: "QA only", requiresProductionJob: true, isActive: true });
  const decoy = await makeOrder(org, customer, product, "20705");
  const target = withTarget ? await makeOrder(org, customer, product, "20704") : decoy;
  return { org, customer, product, target, decoy };
}
async function saved(t: Tenant, order: Order = t.target) {
  return {
    order: (await db.select().from(schema.orders).where(and(eq(schema.orders.organizationId, t.org), eq(schema.orders.id, order.orderId))))[0],
    lines: await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, order.orderId)).orderBy(schema.orderLineItems.sortOrder),
    jobs: await db.select().from(schema.productionJobs).where(and(eq(schema.productionJobs.organizationId, t.org), eq(schema.productionJobs.orderId, order.orderId))),
    events: await db.select().from(schema.productionEvents).where(and(eq(schema.productionEvents.organizationId, t.org), eq(schema.productionEvents.orderId, order.orderId))),
  };
}
async function snapshot() {
  const c = await pool.connect();
  try {
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const tables = (await c.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename")).rows;
    const state: Record<string, string> = {};
    for (const { tablename } of tables) {
      const name = String(tablename).replaceAll('"', '""');
      state[tablename] = (await c.query(`SELECT md5(coalesce(string_agg(row_to_json(t)::text,E'\\n' ORDER BY row_to_json(t)::text),'')) AS hash FROM public."${name}" t`)).rows[0].hash;
    }
    await c.query("COMMIT"); return state;
  } catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
}
function onlyChanged(before: Record<string, string>, after: Record<string, string>, allowed: string[]) {
  expect(Object.keys(after).filter(table => before[table] !== after[table] && !allowed.includes(table))).toEqual([]);
}
const aiTables = ["ai_conversations", "ai_messages", "ai_turns", "ai_context_snapshots", "ai_operator_tasks", "ai_tool_executions", "ai_audit_events"];
const executionTables = ["orders", "order_line_items", "production_jobs", "production_events", "audit_logs", "order_audit_log", "production_station_steps",
  "assistant_production_intake_sessions", "ai_execution_plans", "ai_confirmations", "ai_execution_steps", "ai_idempotency_records", "ai_audit_events"];
function authority(org: string) {
  return resolveAssistantActorAuthority({ actorUserId: actor, organizationId: org, organizationRole: "owner", authenticationSource: "authenticated_request", tenantSource: "tenant_context" }).grants;
}
function page(t: Tenant, mode: "list" | "decoy") {
  return assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: mode === "list" ? "/orders" : `/orders/${t.decoy.orderId}`,
    pageTitle: mode === "list" ? "Orders" : "Unrelated open order", ...(mode === "decoy" ? { entityType: "order", entityId: t.decoy.orderId,
      displayedOrderLineIds: t.decoy.lineIds } : {}), capturedAt: new Date().toISOString(), unsavedChanges: false });
}
function planner() {
  const command = createProductionOperationExecutionCommand(operation, new ProductionOperationsService());
  return new ExecutionPlanningService(new DrizzleAssistantExecutionRepository(), { get: name => name === command.name ? command : undefined, list: () => [command] }, { allowProductionExecution: true });
}
function app(t: Tenant, userId = actor) {
  const application = express(); application.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: userId, role: "admin", accountType: "INTERNAL_USER" } }); next(); };
  const scope: express.RequestHandler = async (req, res, next) => {
    const [membership] = await db.select().from(schema.userOrganizations).where(and(eq(schema.userOrganizations.organizationId, t.org), eq(schema.userOrganizations.userId, userId)));
    if (!membership) { res.sendStatus(403); return; }
    Object.assign(req, { organizationId: t.org, orgRole: membership.role }); next();
  };
  registerAssistantExecutionRoutes(application, { isAuthenticated: auth, tenantContext: scope }, { service: planner(),
    conversationRepository: new DrizzleAssistantRepository(), enablement: { isEnabled: async () => true } });
  return application;
}

async function prepare(t: Tenant, mode: "list" | "decoy", options: { retry?: boolean; expectProposal?: boolean; readId?: string; afterSummary?: () => Promise<void>; refreshSearchAfterSummary?: boolean } = {}) {
  const context = page(t, mode), scope = { organizationId: t.org, userId: actor }, repository = new DrizzleAssistantRepository();
  const conversation = await repository.createConversation({ ...scope, title: "Synthetic off-page 20704 target binding" });
  const goal = "Put order 20704 into production.";
  // Intentionally no order/line UUIDs. The actual generic gateway must bind the
  // explicit order number and complete canonical singleton membership from its
  // own successful scoped native reads, never the decoy DOM row or model data.
  const prepareCall = { toolName: "application.prepare_change", arguments: { operation, arguments: {} } };
  const expected = [
    ...(options.retry ? [prepareCall] : []),
    { toolName: "orders.search", arguments: { query: "20704" } },
    { toolName: "orders.get_summary", arguments: { orderId: options.readId ?? t.target.orderId } },
    ...(options.refreshSearchAfterSummary ? [{ toolName: "orders.search", arguments: { query: "20704" } }] : []),
    { toolName: "application.operations", arguments: { entityType: "order" } },
    { toolName: "application.operations", arguments: { operation } },
    prepareCall,
  ];
  let decision = 0; const observed: any[] = [], calls: typeof expected = [];
  const provider: AssistantOperatorDecisionProvider = { async decide(input) {
    expect(input.goal).toBe(goal); expect(input.observations).toHaveLength(decision);
    const previous = input.observations.at(-1);
    if (previous?.toolName === "orders.search" && options.expectProposal !== false) {
      expect(previous.status).toBe("succeeded");
      expect(previous.result?.data).toMatchObject({ orders: expect.arrayContaining([expect.objectContaining({ orderId: t.target.orderId, orderNumber: "20704" })]) });
    }
    if (previous?.toolName === "orders.get_summary" && options.expectProposal !== false) {
      expect(previous.status).toBe("succeeded"); expect(previous.result?.data).toMatchObject({
        order: { recordId: t.target.orderId, label: expect.stringContaining("20704") },
        operational: { coverage: { lineItems: "complete" }, lineItems: [{ lineItemId: t.target.lineIds[0], sequence: 1 }] },
      });
    }
    if (previous?.toolName === "application.operations" && options.expectProposal !== false) {
      const data = previous.result?.data as any;
      if (data?.operations) expect(data.operations).toEqual(expect.arrayContaining([expect.objectContaining({ name: operation })]));
      else expect(data).toMatchObject({ name: operation, classification: "protected_change", confirmation: "GO after review" });
    }
    const next = expected[decision++];
    return next ? { kind: "call_tools", calls: [next] } : { kind: "complete", response: options.expectProposal === false
      ? "No production change was submitted. Current target evidence or native policy did not allow an executable review."
      : "Review production intake for the verified order 20704. Nothing was scheduled; its dedicated GO control is required." };
  } };
  const service = new AssistantService(repository, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
    undefined, undefined, undefined, undefined, undefined, () => provider, undefined, undefined,
    (audit, semanticTools) => {
      const actual = createAssistantOperatorToolExecutor(audit, semanticTools);
      expect(typeof actual.verifiedTargetArguments).toBe("function");
      return { ...actual, execute: async input => {
        calls.push({ toolName: input.toolName, arguments: input.arguments } as typeof expected[number]);
        expect(input.context.scope).toEqual(scope);
        const result = await actual.execute(input); observed.push(result);
        if (input.toolName === "orders.get_summary") await options.afterSummary?.();
        return result;
      } };
    }, { resolveProvider: async () => ({ enabled: true, provider: "openai", model: "synthetic-no-transport", endpoint: "https://never-called.example.invalid", apiKey: "synthetic", providerMode: "printershero_managed" }) } as any);
  const before = await snapshot(), decoy = await saved(t, t.decoy);
  const turn = await service.createTurn(scope, conversation.id, { userId: actor, email: null, ipAddress: null, userAgent: null,
    organizationRole: "owner", permissions: authority(t.org) }, { message: goal, context, attachmentIds: [] });
  if (turn.status !== "responded") throw new Error(`Synthetic target-binding turn failed: ${JSON.stringify({ decision, calls, observations: observed.map(item => ({ toolName: item.toolName, status: item.status, failureCode: item.failureCode, warning: item.warning })) })}`);
  expect(decision).toBe(expected.length + 1); expect(calls).toEqual(expected);
  expect(await saved(t, t.decoy)).toEqual(decoy);
  if (!options.afterSummary) onlyChanged(before, await snapshot(), options.expectProposal === false ? aiTables : [...aiTables, "assistant_production_intake_sessions"]);
  const stored = await new DrizzleAssistantRepository().getConversation({ ...scope, conversationId: conversation.id });
  const message = stored!.messages.find(message => message.id === turn.assistantMessage.id)!;
  const cards = (message.structuredCards ?? []).map(card => assistantStructuredCardSchema.parse(card));
  const proposal = cards.find(card => card.kind === "action_proposal" && card.plan?.action === operation);
  const [savedContext] = await db.select().from(schema.aiContextSnapshots).where(eq(schema.aiContextSnapshots.turnId, turn.turnId));
  expect(savedContext.sanitizedContext.route).toBe(context.route); expect(savedContext.sanitizedContext.entityId).toBe(context.entityId);
  if (mode === "decoy") expect(savedContext.sanitizedContext.displayedOrderLineIds).toEqual(t.decoy.lineIds);
  if (options.expectProposal === false) expect(proposal).toBeUndefined();
  else {
    expect(proposal).toBeDefined();
    if (!proposal || proposal.kind !== "action_proposal" || !proposal.plan) throw new Error("No real stored intake proposal");
    const [session] = await db.select().from(schema.assistantProductionIntakeSessions).where(eq(schema.assistantProductionIntakeSessions.id, String(proposal.plan.productionIntakeSessionId)));
    expect(session).toMatchObject({ organizationId: t.org, userId: actor, conversationId: conversation.id, commandName: operation,
      intakeJson: { review: { input: { organizationId: t.org, actorUserId: actor, orderId: t.target.orderId, lineItemIds: t.target.lineIds } } } });
    expect(session.proposalFingerprint).toBe(proposal.plan.proposalFingerprint);
    expect(proposal.sourceLinks).toEqual(expect.arrayContaining([expect.objectContaining({ href: `/orders/${t.target.orderId}` })]));
  }
  return { conversation, context, turn, proposal, observed };
}
async function plan(t: Tenant, prepared: Awaited<ReturnType<typeof prepare>>) {
  expect(prepared.proposal).toBeDefined();
  const response = await request(app(t)).post(`/api/assistant/conversations/${prepared.conversation.id}/plans`).send({ turnId: prepared.turn.turnId, context: prepared.context });
  expect(response.status).toBe(201);
  const { plan, confirmationToken } = response.body.data;
  expect(plan).toMatchObject({ action: operation, executable: true, status: "awaiting_confirmation" });
  return { plan, confirmation: { expectedPlanVersion: plan.planVersion, confirmationToken, context: prepared.context } };
}
type Plan = Awaited<ReturnType<typeof plan>>;
function confirm(t: Tenant, p: Plan) { return request(app(t)).post(`/api/assistant/plans/${p.plan.id}/confirmations`).send(p.confirmation); }

beforeAll(async () => {
  expect(JSON.parse(readFileSync(path.resolve(".isolation.json"), "utf8")).baseline).toBe(baseline);
  for (const [file, expected] of Object.entries(nativeBlobs)) expect(gitBlob(file)).toBe(expected);
  const url = new URL(process.env.TEST_DATABASE_URL ?? "");
  expect(url.hostname).toBe("127.0.0.1"); expect(url.port).toBe("55633"); expect(url.pathname).toBe("/printershero_gateway_target_test");
  const identity = (await pool.query("SELECT current_database() AS name,inet_server_port() AS port,host(inet_server_addr()) AS host,current_setting('data_directory') AS data")).rows[0];
  expect(identity).toMatchObject({ name: "printershero_gateway_target_test", port: 55633, host: "127.0.0.1" });
  expect(identity.data.replaceAll("\\", "/").toLowerCase()).toBe(path.resolve("..", "pg").replaceAll("\\", "/").toLowerCase());
  await db.insert(schema.users).values([actor, otherActor].map(id => ({ id, email: `${id}@example.invalid`, role: "admin", accountType: "INTERNAL_USER" as const })));
}, 120000);
afterAll(async () => { await pool.end(); });

test.each(["list", "decoy"] as const)("off-page 20704 native search/summary -> discovery/prepare -> persisted intake GO and replay from %s context", async mode => {
  const t = await tenant(), decoyBefore = await saved(t, t.decoy), targetBefore = await saved(t);
  const prepared = await prepare(t, mode, { retry: mode === "list" });
  if (mode === "list") {
    const attempts = prepared.observed.filter(item => item.toolName === "application.prepare_change");
    expect(attempts).toHaveLength(2); expect(attempts[0]).toMatchObject({ status: "rejected", failureCode: "target_binding_rejected" });
    expect(attempts[1].status).toBe("succeeded");
  }
  const p = await plan(t, prepared), before = await snapshot(), response = await confirm(t, p);
  expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("succeeded");
  const current = await saved(t);
  expect(current.jobs).toEqual([expect.objectContaining({ organizationId: t.org, orderId: t.target.orderId, lineItemId: t.target.lineIds[0], stationKey: "roll", stepKey: "queued", status: "queued", completedAt: null })]);
  expect(current.events.filter(event => event.type === "intake")).toHaveLength(1);
  expect(current.lines[0]).toMatchObject({ workflowState: "ready_for_production", status: "in_production", standaloneProductionCompletedQuantity: 0 });
  expect(current.order).toMatchObject({ state: "open", status: "in_production", productionCompletedAt: null });
  expect(await saved(t, t.decoy)).toEqual(decoyBefore);
  expect(current.lines.map(line => [line.quantity, line.unitPrice, line.totalPrice, line.optionSelectionsJson, line.pbv2SnapshotJson])).toEqual(targetBefore.lines.map(line => [line.quantity, line.unitPrice, line.totalPrice, line.optionSelectionsJson, line.pbv2SnapshotJson]));
  onlyChanged(before, await snapshot(), executionTables);
  const after = await snapshot(), again = await confirm(t, p), visible = (value: any) => ({ status: value.status, summary: value.summary, steps: value.steps });
  expect(again.status).toBe(200); expect(visible(again.body.data.result)).toEqual(visible(response.body.data.result));
  const restored = await request(app(t)).get(`/api/assistant/plans/${p.plan.id}`);
  expect(restored.status).toBe(200); expect(visible(restored.body.data.executionResult)).toEqual(visible(response.body.data.result));
  expect(await snapshot()).toEqual(after);
});

test("real wrong-tenant search and summary cannot bind another tenant's 20704 or substitute the open decoy", async () => {
  const local = await tenant(false), foreign = await tenant(), foreignBefore = await saved(foreign), localBefore = await saved(local);
  const prepared = await prepare(local, "decoy", { expectProposal: false, readId: foreign.target.orderId });
  expect(prepared.observed.find(item => item.toolName === "orders.search")?.result?.data).toMatchObject({ orders: [] });
  expect(prepared.observed.find(item => item.toolName === "orders.get_summary")?.status).toBe("not_found");
  expect(await saved(foreign)).toEqual(foreignBefore); expect(await saved(local)).toEqual(localBefore);
});

test("revocation after a real off-page intake proposal and current GO review prevents scheduling", async () => {
  const t = await tenant(), prepared = await prepare(t, "list"), p = await plan(t, prepared);
  await db.delete(schema.userOrganizations).where(and(eq(schema.userOrganizations.organizationId, t.org), eq(schema.userOrganizations.userId, actor)));
  const before = await snapshot(), targetBefore = await saved(t), response = await confirm(t, p);
  expect(response.status).toBe(403); expect((await request(app(t)).get(`/api/assistant/plans/${p.plan.id}`)).status).toBe(403);
  expect(await saved(t)).toEqual(targetBefore); expect(await snapshot()).toEqual(before);
});

test("native line changes after off-page GO review stale the intake without scheduling either order", async () => {
  const t = await tenant(), prepared = await prepare(t, "decoy"), p = await plan(t, prepared);
  await db.update(schema.orderLineItems).set({ quantity: 2, updatedAt: new Date() }).where(eq(schema.orderLineItems.id, t.target.lineIds[0]));
  const before = await snapshot(), targetBefore = await saved(t), decoyBefore = await saved(t, t.decoy), response = await confirm(t, p);
  expect(response.status).toBe(200); expect(response.body.data.result.status).toBe("failed"); expect(response.body.data.result.steps[0].summary).toMatch(/stale|review|changed/i);
  expect(await saved(t)).toEqual(targetBefore); expect(await saved(t, t.decoy)).toEqual(decoyBefore);
  onlyChanged(before, await snapshot(), executionTables.filter(table => !["orders", "order_line_items", "production_jobs", "production_events", "audit_logs", "order_audit_log", "production_station_steps"].includes(table)));
});

test("fresh native hold and newer canonical count mismatch invalidate old off-page eligibility and membership", async () => {
  const t = await tenant(), before = await saved(t, t.decoy);
  let heldBeforePreparation: Awaited<ReturnType<typeof saved>> | undefined;
  let heldSnapshot: Awaited<ReturnType<typeof snapshot>> | undefined;
  await prepare(t, "list", { expectProposal: false, afterSummary: async () => {
    await db.update(schema.orderLineItems).set({ workflowState: "on_hold" }).where(eq(schema.orderLineItems.id, t.target.lineIds[0]));
    heldBeforePreparation = await saved(t);
    heldSnapshot = await snapshot();
  } });
  const current = await saved(t);
  expect(current).toEqual(heldBeforePreparation);
  expect(current.lines[0].workflowState).toBe("on_hold"); expect(current.jobs).toEqual([]); expect(current.events).toEqual([]);
  expect(await saved(t, t.decoy)).toEqual(before);
  onlyChanged(heldSnapshot!, await snapshot(), aiTables);

  const changed = await tenant(), changedDecoy = await saved(changed, changed.decoy);
  let changedNative: Awaited<ReturnType<typeof saved>> | undefined;
  let changedSnapshot: Awaited<ReturnType<typeof snapshot>> | undefined;
  const attempt = await prepare(changed, "list", { expectProposal: false, refreshSearchAfterSummary: true, afterSummary: async () => {
    // A real newly persisted canonical line changes the subsequent native list
    // count. Do not fabricate a read DTO or merge old IDs with this new count.
    await db.insert(schema.orderLineItems).values({ id: randomUUID(), orderId: changed.target.orderId, productId: changed.product, sortOrder: 1,
      description: "Synthetic concurrently added eligible line", quantity: 1, unitPrice: "0.00", totalPrice: "0.00", workflowState: "new", status: "new",
      requiresPrepress: false, requiresDesign: false, requiresProofApproval: false });
    changedNative = await saved(changed); changedSnapshot = await snapshot();
  } });
  const oldSummary = attempt.observed.find(item => item.toolName === "orders.get_summary");
  expect(oldSummary.result.data.operational).toMatchObject({ coverage: { lineItems: "complete" }, lineItems: [{ lineItemId: changed.target.lineIds[0] }] });
  const searches = attempt.observed.filter(item => item.toolName === "orders.search");
  expect(searches).toHaveLength(2);
  expect(searches[1].result.data.orders).toEqual(expect.arrayContaining([expect.objectContaining({ orderId: changed.target.orderId, summary: expect.objectContaining({ lineItemsCount: 2 }) })]));
  expect(attempt.observed.at(-1)).toMatchObject({ toolName: "application.prepare_change", status: "rejected", failureCode: "target_binding_rejected" });
  expect(await saved(changed)).toEqual(changedNative); expect((await saved(changed)).jobs).toEqual([]);
  expect(await saved(changed, changed.decoy)).toEqual(changedDecoy); onlyChanged(changedSnapshot!, await snapshot(), aiTables);
});
