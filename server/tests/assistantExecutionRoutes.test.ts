import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { assistantExecutionPlanSchema } from "@shared/assistantContracts";

// Route composition imports storage adapters, but registration itself must not
// connect to a database. A syntactically valid inert URL keeps this test local.
process.env.DATABASE_URL ??= "postgresql://assistant_registry_test:assistant_registry_test@127.0.0.1:5432/assistant_registry_test";

jest.unstable_mockModule("../tenantContext", () => ({ DEFAULT_ORGANIZATION_ID: "org_titan_001", getRequestOrganizationId: (req: any) => req.organizationId }));

let registerAssistantExecutionRoutes: any;
let ExecutionPlanError: any;

beforeAll(async () => {
  ({ registerAssistantExecutionRoutes } = await import("../routes/assistantExecution.routes"));
  ({ ExecutionPlanError } = await import("../services/assistant/execution/types"));
});

const NOW = new Date("2026-07-21T12:00:00.000Z");
const context = {
  contextVersion: "v1", route: "/orders/order_1", pageTitle: "Order", entityType: "order", entityId: "order_1",
  selectedRecordIds: [], activeFilters: [], capturedAt: NOW.toISOString(), unsavedChanges: false,
};
const plan = {
  id: "plan_1", organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", commandName: "test.command",
  commandVersion: "v1", normalizedAction: "test.command", sanitizedArguments: {}, contextHash: "a".repeat(64), permissionSnapshot: [], environment: "test",
  preview: { title: "Preview", summary: "Preview only", sideEffects: [], affectedRecords: [] }, affectedRecords: [], riskLevel: "low",
  status: "awaiting_confirmation", version: 2, idempotencyKey: "plan:plan_1", correlationId: "correlation_1",
  expiresAt: new Date("2026-07-21T12:10:00.000Z"), createdAt: NOW, updatedAt: NOW,
};

function service(overrides: Record<string, unknown> = {}) {
  return {
    createPlan: jest.fn(),
    issueConfirmation: jest.fn(),
    getPlan: jest.fn(async () => plan),
    cancelPlan: jest.fn(async () => ({ ...plan, status: "cancelled", version: 3 })),
    confirmAndExecute: jest.fn(async () => ({ plan, result: undefined })),
    ...overrides,
  };
}

function app(executionService: any, options: { isEnabled?: (id: string) => Promise<boolean>; authenticated?: boolean; tenant?: boolean; orgId?: string; userId?: string; conversationRepository?: any; compositeService?: any; readReadinessResults?: any; readExecutingIntakeReceipt?: any } = {}) {
  const instance = express(); instance.use(express.json());
  const isAuthenticated = (req: any, res: any, next: any) => {
    if (options.authenticated === false) return res.sendStatus(401);
    req.user = { id: options.userId ?? "user_1" }; next();
  };
  const tenantContext = (req: any, res: any, next: any) => {
    if (options.tenant === false) return res.sendStatus(403);
    req.organizationId = options.orgId ?? "org_1"; req.orgRole = "member"; next();
  };
  // Route fallback must preserve a safe not-found response without reaching a
  // real composite service or its external transport during this local test.
  const compositeService = options.compositeService ?? {
    getPlan: jest.fn(async () => { throw new ExecutionPlanError("PLAN_NOT_FOUND", "hidden"); }),
    confirmAndExecute: jest.fn(async () => { throw new ExecutionPlanError("PLAN_NOT_FOUND", "hidden"); }),
  };
  registerAssistantExecutionRoutes(instance, { isAuthenticated, tenantContext }, { enablement: { isEnabled: options.isEnabled ?? (async () => true) }, service: executionService, compositeService: compositeService as any, readReadinessResults: options.readReadinessResults, readExecutingIntakeReceipt: options.readExecutingIntakeReceipt, ...(options.conversationRepository ? { conversationRepository: options.conversationRepository } : {}) });
  return instance;
}

describe("assistant execution-plan routes", () => {
  test('terminal native receipts do not re-disclose historical row details', async () => {
    const fake = service({cancelPlan: async () => ({...plan, commandName: 'native.reviewed_operation', normalizedAction: 'native.reviewed_operation', status: 'cancelled',
      preview: {title: 'Old row', summary: 'Restricted value', sideEffects: ['Private effect'], nativeReview: {operation: 'future.update', input: {id: 'secret-id'}, details: {value: 'secret'}}, affectedRecords: []}})});
    const response = await request(app(fake)).post('/api/assistant/plans/plan_1/cancel').send({expectedPlanVersion: 2}).expect(200);
    expect(response.body.data.preview).toMatchObject({title: 'Native operation', summary: 'Reviewed operation: cancelled.', sideEffects: []});
    expect(JSON.stringify(response.body)).not.toMatch(/Restricted value|Private effect|secret/);
  });
  test("configuration outages fail closed before plan or confirmation processing", async () => {
    const fake = service();
    const instance = app(fake, { isEnabled: async () => { throw new Error("unavailable"); } });
    for (const path of ["/api/assistant/conversations/c/plans", "/api/assistant/plans/p/confirmation", "/api/assistant/plans/p/confirmations"]) {
      const r = await request(instance).post(path).send({});
      expect(r.status).toBe(503); expect(r.body.error.code).toBe("assistant_unavailable");
    }
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });
  beforeEach(() => { jest.clearAllMocks(); });

  test.each([
    ["fulfillment.adjust_physical_readiness", "failed"],
    ["purchasing.attach_vendor_document", "failed"],
    ["production.intake_line_items", "partially_failed"],
  ])("restores the stored %s %s result only for plans readable by the current actor", async (commandName, status) => {
    const terminal = { ...plan, commandName, normalizedAction: commandName, status };
    const result = status === "failed" ? { status, summary: "Adjustment outcome unknown.", steps: [{ commandName, status, summary: "Check fulfillment history." }] }
      : { status, summary: "One line scheduled; one failed.", steps: [{ commandName, status: "succeeded", summary: "Line A scheduled." }, { commandName, status: "failed", summary: "Line B failed." }] };
    const readReadinessResults = jest.fn(async () => new Map([[plan.id, result]]));
    const listConversationPlans = jest.fn(async () => [terminal]);
    const fake = service({ getPlan: jest.fn(async () => terminal), listConversationPlans });
    const instance = app(fake, { readReadinessResults, conversationRepository: { getConversation: async () => ({}) } });
    const list = "/api/assistant/conversations/conversation_1/plans";
    for (const path of [list, "/api/assistant/plans/plan_1", "/api/assistant/plans/plan_1/status"]) {
      const { body } = await request(instance).get(path).expect(200);
      expect(path === list ? body.data[0] : body.data).toMatchObject({ executionResult: result, confirmationAvailable: false });
      expect(readReadinessResults).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", userId: "user_1" }), [plan.id]);
    }
    listConversationPlans.mockResolvedValue([]);
    readReadinessResults.mockClear();
    expect((await request(instance).get(list).expect(200)).body.data).toEqual([]);
    await request(instance).get("/api/assistant/plans/plan_1").expect(404);
    expect(readReadinessResults).not.toHaveBeenCalled();
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });

  test.each(["executing", "failed", "partially_failed", "succeeded"])("reads native receipts for a %s intake without a planner receipt or new GO", async (status) => {
    const commandName = "production.intake_line_items";
    const args = { productionIntakeSessionId: "session_1", proposalFingerprint: "a".repeat(64) };
    const executing = { ...plan, status, normalizedAction: commandName, commandName, sanitizedArguments: args };
    const steps = [{ commandName, status: "succeeded", summary: "Line A: created job A." }, { commandName, status: "unknown", summary: "Line B: no verified outcome." }];
    const progress = { summary: "1 confirmed line.", steps };
    const readExecutingIntakeReceipt = jest.fn(async (): Promise<typeof progress | null> => progress);
    const listConversationPlans = jest.fn(async () => [executing]);
    const issueConfirmation = jest.fn(), readReadinessResults = jest.fn(async () => new Map());
    const fake = service({ getPlan: async () => executing, listConversationPlans, issueConfirmation });
    const instance = app(fake, { readExecutingIntakeReceipt, readReadinessResults, conversationRepository: { getConversation: async () => ({}) } });
    const list = "/api/assistant/conversations/conversation_1/plans";
    const paths = [list, "/api/assistant/plans/plan_1", "/api/assistant/plans/plan_1/status"];
    for (const path of paths) {
      const { body } = await request(instance).get(path).expect(200);
      const dto = path === list ? body.data[0] : body.data;
      expect(dto).toMatchObject({ status, confirmationAvailable: false, cancellationAvailable: false, executionResult: { status: status === "executing" ? "executing" : "observed", summary: status === "executing" ? progress.summary : `Final execution receipt unavailable. Native line receipts: ${progress.summary}`, steps } });
      expect(assistantExecutionPlanSchema.parse(dto)).toEqual(dto);
      expect(assistantExecutionPlanSchema.safeParse({ ...dto, executionResult: { ...dto.executionResult, status: "succeeded" } }).success).toBe(false);
      expect(dto).not.toHaveProperty("confirmationToken");
      expect(readExecutingIntakeReceipt).toHaveBeenCalledWith({ organizationId: "org_1", actorUserId: "user_1", planId: executing.id, ...args });
    }
    readExecutingIntakeReceipt.mockResolvedValueOnce(null);
    expect((await request(instance).get(list).expect(200)).body.data[0]).not.toHaveProperty("executionResult");
    listConversationPlans.mockResolvedValue([]);
    readExecutingIntakeReceipt.mockClear();
    expect((await request(instance).get(list).expect(200)).body.data).toEqual([]);
    await request(instance).get(paths[1]).expect(404);
    await request(instance).get(paths[2]).expect(404);
    expect(readExecutingIntakeReceipt).not.toHaveBeenCalled();
    if (status === "executing") expect(readReadinessResults).not.toHaveBeenCalled();
    expect(issueConfirmation).not.toHaveBeenCalled();
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });

  test("requires authentication and tenant context", async () => {
    const fake = service();
    await request(app(fake, { authenticated: false })).get("/api/assistant/plans/plan_1").expect(401);
    await request(app(fake, { tenant: false })).get("/api/assistant/plans/plan_1").expect(403);
    expect(fake.getPlan).not.toHaveBeenCalled();
  });

  test("constructs the complete reviewed production registry while registering routes", () => {
    const instance = express();
    const isAuthenticated = (_req: any, _res: any, next: any) => next();
    const tenantContext = (_req: any, _res: any, next: any) => next();

    expect(() => registerAssistantExecutionRoutes(instance, { isAuthenticated, tenantContext })).not.toThrow();
  });

  test("does not accept browser-supplied executable command names", async () => {
    const fake = service();
    const response = await request(app(fake)).post("/api/assistant/conversations/conversation_1/plans")
      .send({ context, commandName: "orders.update_status" }).expect(400);
    expect(response.body.error.code).toBe("context_invalid");
    expect(fake.getPlan).not.toHaveBeenCalled();
  });

  test("normal runtime requires a server-created assistant turn rather than a browser command", async () => {
    const response = await request(app(service())).post("/api/assistant/conversations/conversation_1/plans").send({ context }).expect(409);
    expect(response.body.error.message).toMatch(/proposed assistant turn/i);
  });

  test("uses the existing generic GO plan for the exact stored intake proposal", async () => {
    const action = "production.intake_line_items";
    const args = { productionIntakeSessionId: "session_1", proposalFingerprint: "a".repeat(64) };
    const intake = { ...plan, turnId: "turn_1", sanitizedArguments: args, commandName: action, normalizedAction: action };
    const createPlan = jest.fn(async () => intake);
    const fake = service({ createPlan, issueConfirmation: jest.fn(async () => ({ plan: intake, token: "token" })) });
    const conversationRepository = { getConversation: async () => ({ messages: [
      { turnId: "turn_1", role: "user", content: "Schedule reviewed lines" },
      { turnId: "turn_1", role: "assistant", structuredCards: [{ kind: "action_proposal", plan: { action, ...args } }] },
    ] }) };
    const response = await request(app(fake, { conversationRepository })).post("/api/assistant/conversations/conversation_1/plans").send({ turnId: "turn_1", context }).expect(201);
    expect(response.body.data.plan.action).toBe(action);
    expect(createPlan).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ commandName: action, arguments: args, reuseAwaitingPlan: true }));
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });

  test.each(["purchasing.attach_vendor_document","purchasing.create_draft_from_vendor_document"])("prepares %s from the owned turn, never from browser arguments", async action => {
    const args = {vendorId:"v",proposalId:"t",proposalFingerprint:"a".repeat(64),...(action === "purchasing.attach_vendor_document" ? {purchaseOrderId:"po"} : {})};
    const boundPlan = { ...plan, turnId: "turn", commandName: action, normalizedAction: action, sanitizedArguments: { conversationId: plan.conversationId, ...args } };
    const createPlan = jest.fn(async () => boundPlan);
    const fake = service({createPlan,issueConfirmation:async()=>({plan:boundPlan,token:"test-token"})});
    const conversationRepository = {getConversation:jest.fn(async()=>({messages:[{turnId:"turn",role:"user",content:"Review document"},{turnId:"turn",role:"assistant",structuredCards:[{kind:"action_proposal",plan:{action,...args}}]}]}))};
    const instance=app(fake,{conversationRepository}); const path="/api/assistant/conversations/conversation_1/plans";
    await request(instance).post(path).send({turnId:"turn",context,vendorId:"forged"}).expect(400);
    await request(instance).post(path).send({turnId:"turn",context}).expect(201);
    expect(conversationRepository.getConversation).toHaveBeenCalledWith({organizationId:"org_1",userId:"user_1",conversationId:"conversation_1"});
    expect(createPlan).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({commandName:action,arguments:{conversationId:"conversation_1",...args},reuseAwaitingPlan:true}));
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });

  test.each([null, "model_driven_v1"])("a %s turn cannot create a plan by reinterpreting old staff text", async operatorMode => {
    const fake = service({ createPlan: jest.fn(async () => plan) });
    const conversationRepository = { getConversation: async () => ({ operatorMode, messages: [
      { turnId: "turn", role: "user", content: "Add an internal note to this quote: call before delivery" },
      { turnId: "turn", role: "assistant", content: "No proposal.", structuredCards: [] },
    ] }) };
    const response = await request(app(fake, { conversationRepository })).post("/api/assistant/conversations/conversation_1/plans").send({ turnId: "turn", context });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({ code: "confirmation_expired", message: expect.stringMatching(/fresh proposal/i) });
    expect(fake.createPlan).not.toHaveBeenCalled();
  });

  test("rehydrates an existing-Product lifecycle proposal into one reusable protected plan", async () => {
    const operations = [{ op: "update_product_lifecycle", isActive: false, confirmPublishWarnings: false }];
    const lifecyclePlan = { ...plan, turnId: "turn_lifecycle", sanitizedArguments: { productId: "product_1", operations, proposalFingerprint: "a".repeat(64) }, commandName: "products.update_existing_product", normalizedAction: "products.update_existing_product", status: "preview_ready", version: 1 };
    const confirmedPlan = { ...lifecyclePlan, status: "awaiting_confirmation", version: 2 };
    const fake = service({
      createPlan: jest.fn(async () => lifecyclePlan),
      issueConfirmation: jest.fn(async () => ({ plan: confirmedPlan, token: "confirmation_token", expiresAt: confirmedPlan.expiresAt })),
    });
    const fingerprint = "a".repeat(64);
    const conversationRepository = { getConversation: jest.fn(async () => ({ messages: [
      { turnId: "turn_lifecycle", role: "user", content: "Make it inactive" },
      { turnId: "turn_lifecycle", role: "assistant", content: "Prepared", structuredCards: [{ kind: "action_proposal", plan: { action: "products.update_existing_product", productId: "product_1", operations, proposalFingerprint: fingerprint } }] },
    ] })) };
    const response = await request(app(fake, { conversationRepository })).post("/api/assistant/conversations/conversation_1/plans").send({ turnId: "turn_lifecycle", context }).expect(201);
    expect(response.body.data).toMatchObject({ plan: { action: "products.update_existing_product", status: "awaiting_confirmation" }, confirmationToken: "confirmation_token" });
    expect(fake.createPlan).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      commandName: "products.update_existing_product",
      reuseAwaitingPlan: true,
      supersedeAwaitingProposal: { proposalId: "product_1", fingerprint },
    }));
    expect(fake.issueConfirmation).toHaveBeenCalledTimes(1);
  });

  test("reuses the exact reviewed Quote plan and restores its status without exposing a token", async () => {
    const fingerprint = "b".repeat(64);
    const quotePlan = { ...plan, sanitizedArguments: { quoteIntakeSessionId: "session_qa", proposalFingerprint: fingerprint }, turnId: "turn_quote", commandName: "quotes.create_draft", normalizedAction: "quotes.create_draft" };
    const fake = service({
      createPlan: jest.fn(async () => quotePlan),
      issueConfirmation: jest.fn(async () => ({ plan: quotePlan, token: "server_confirmation_token", expiresAt: quotePlan.expiresAt })),
      listConversationPlans: jest.fn(async () => [quotePlan]),
    });
    const conversationRepository = { getConversation: jest.fn(async ({ organizationId, userId }: any) => organizationId === "org_1" && userId === "user_1" ? { messages: [
      { turnId: "turn_quote", role: "user", content: "Prepare a QA Quote" },
      { turnId: "turn_quote", role: "assistant", content: "Review", structuredCards: [{ kind: "action_proposal", plan: { action: "quotes.create_draft", quoteIntakeSessionId: "session_qa", proposalFingerprint: fingerprint } }] },
    ] } : null) };
    const instance = app(fake, { conversationRepository });
    const created = await request(instance).post("/api/assistant/conversations/conversation_1/plans").send({ turnId: "turn_quote", context }).expect(201);
    expect(created.body.data.confirmationToken).toBe("server_confirmation_token");
    expect(fake.createPlan).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      commandName: "quotes.create_draft", reuseAwaitingPlan: true,
      supersedeAwaitingProposal: { proposalId: "session_qa", fingerprint },
    }));
    const restored = await request(instance).get("/api/assistant/conversations/conversation_1/plans").expect(200);
    expect(restored.body.data).toEqual([expect.objectContaining({ id: quotePlan.id, turnId: "turn_quote", action: "quotes.create_draft", status: "awaiting_confirmation" })]);
    expect(restored.body.data[0]).not.toHaveProperty("confirmationToken");
    await request(app(fake, { conversationRepository, orgId: "other_org" })).get("/api/assistant/conversations/conversation_1/plans").expect(404);
  });

  test("uses the same safe not-found response for other user and organization plans", async () => {
    const fake = service({ getPlan: jest.fn(async () => { throw new ExecutionPlanError("PLAN_NOT_FOUND", "hidden"); }) });
    const otherUser = await request(app(fake, { userId: "user_other" })).get("/api/assistant/plans/plan_other_user").expect(404);
    const otherOrg = await request(app(fake, { orgId: "org_other" })).get("/api/assistant/plans/plan_other_org").expect(404);
    expect(otherUser.body).toEqual(otherOrg.body);
    expect(otherUser.body.error.message).toBe("Plan not found.");
  });

  test.each(["confirmation", "confirmations"])("%s rechecks the exact owned turn before passing the token to the native planner", async endpoint => {
    const action = "quotes.create_draft", args = { quoteIntakeSessionId: "s", proposalFingerprint: "a".repeat(64) };
    const bound = { ...plan, turnId: "turn", commandName: action, normalizedAction: action, sanitizedArguments: args };
    const fake = service({getPlan: async () => bound});
    const card = { kind: "action_proposal", plan: { action, ...args } };
    const stored = {turnId: "turn", role: "assistant", structuredCards: [card]};
    const conversationRepository = { getConversation: jest.fn(async () => ({ messages: [{turnId:"turn",role:"user"}, stored] })) };
    const instance = app(fake, { conversationRepository }), path = `/api/assistant/plans/plan_1/${endpoint}`;
    const body = { confirmationToken: "x".repeat(32), expectedPlanVersion: 2, context };
    await request(instance).post(path).send({ expectedPlanVersion: 2, context }).expect(400);
    for (const invalid of [[], [card, card], [{ ...card, plan: { ...card.plan, proposalFingerprint: "b".repeat(64) } }], [{ ...card, plan: { ...card.plan, extra: true } }]]) {
      stored.structuredCards = invalid;
      const rejected = await request(instance).post(path).send(body).expect(409);
      expect(rejected.body.error.code).toBe("confirmation_expired");
    }
    stored.structuredCards = [card]; stored.turnId = "some_other_turn";
    await request(instance).post(path).send(body).expect(409);
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
    stored.turnId = "turn";
    await request(instance).post(path).send(body).expect(200);
    expect(conversationRepository.getConversation).toHaveBeenCalledWith({ organizationId: "org_1", userId: "user_1", conversationId: plan.conversationId });
    expect(fake.confirmAndExecute).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", userId: "user_1" }), expect.objectContaining({ planId: "plan_1", expectedVersion: 2, context }));
  });

  test("cancellation is version-bound and server scoped", async () => {
    const fake = service();
    await request(app(fake)).post("/api/assistant/plans/plan_1/cancel").send({ expectedPlanVersion: 2 }).expect(200);
    expect(fake.cancelPlan).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", userId: "user_1" }), "plan_1", 2);
  });

  test("a stored token or reusable plan from another turn is not approval for this one", async () => {
    const action = "quotes.create_draft", args = { quoteIntakeSessionId: "s", proposalFingerprint: "c".repeat(64) };
    const historical = { ...plan, turnId: "old", commandName: action, normalizedAction: action, sanitizedArguments: args };
    const fake = service({ getPlan: async () => historical, createPlan: async () => historical, issueConfirmation: jest.fn() });
    const conversationRepository = { getConversation: async () => ({ messages: [
      { turnId: "new", role: "user" }, { turnId: "new", role: "assistant", structuredCards: [{ kind: "action_proposal", plan: { action, ...args } }] },
    ] }) };
    const instance = app(fake, { conversationRepository });
    await request(instance).post(`/api/assistant/conversations/${plan.conversationId}/plans`).send({turnId: "new", context}).expect(409);
    const status = await request(instance).get(`/api/assistant/plans/${plan.id}/status`).expect(200);
    expect(status.body.data).toMatchObject({status:"expired", executable:false, confirmationAvailable:false});
    await request(instance).post(`/api/assistant/plans/${plan.id}/confirmations`).send({confirmationToken:"x".repeat(32),expectedPlanVersion:2,context}).expect(409);
    expect(fake.issueConfirmation).not.toHaveBeenCalled();
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
  });

  test("a historical composite token without an originating turn cannot execute", async () => {
    const fake = service({getPlan: async () => { throw new ExecutionPlanError("PLAN_NOT_FOUND", "hidden"); }});
    const compositeService = { getPlan: async () => ({ ...plan, operations: [] }), confirmAndExecute: jest.fn() };
    const instance = app(fake, { compositeService });
    const path = `/api/assistant/plans/${plan.id}`;
    expect((await request(instance).get(path).expect(200)).body.data).toMatchObject({ status: "expired", executable: false });
    await request(instance).post(`${path}/confirmations`).send({ confirmationToken: "x".repeat(32), expectedPlanVersion: 2, context }).expect(409);
    expect(fake.confirmAndExecute).not.toHaveBeenCalled();
    expect(compositeService.confirmAndExecute).not.toHaveBeenCalled();
  });
});
