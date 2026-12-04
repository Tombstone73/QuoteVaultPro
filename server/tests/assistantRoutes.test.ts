import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS } from "@shared/assistantContracts";
import { INVOICE_LOGO_JSON_BODY_LIMIT_BYTES } from "@shared/companyInfoInvoiceBranding";
import { syntheticLongOrder } from "./helpers/assistantLongOrderFixture";

process.env.DATABASE_URL ??= "postgresql://readonly:readonly@127.0.0.1:1/quotevault_test";

// These route fixtures have no saved Quotes. Keep conversation hydration local
// rather than opening a database connection from an otherwise mocked route.
jest.unstable_mockModule("../db", () => ({ hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false, probeDatabaseSchema: async () => {}, pool: {}, db: {
  select: () => { const query: any = { from: () => query, innerJoin: () => query, where: () => query, limit: () => query, then: (resolve: any) => Promise.resolve([]).then(resolve) }; return query; },
} }));

jest.unstable_mockModule("../tenantContext", () => ({
  getRequestOrganizationId: (req: any) => req.organizationId,
  DEFAULT_ORGANIZATION_ID: "org_1",
}));
jest.unstable_mockModule("../storage/assistant.repo", () => ({
  DrizzleAssistantRepository: class {},
}));
jest.unstable_mockModule("../services/assistant/assistantCapabilities", () => ({
  OrganizationAssistantCapabilityResolver: class {},
  getAssistantCapabilityProjection: async () => ({
    productionCommands: ["quotes.add_internal_note", "products.create_inactive_draft", "products.update_inactive_draft"],
    commandPermissions: {
      "quotes.add_internal_note": "assistant.quotes.add_internal_note",
      "products.create_inactive_draft": "assistant.products.create_inactive_draft",
      "products.update_inactive_draft": "assistant.products.update_inactive_draft",
    },
    readTools: ["search.global", "customers.get_summary", "orders.get_summary", "products.get_summary", "reports.operational_summary", "navigation.get_current_context"],
  }),
  assistantCapabilityProductionCommands: ["quotes.add_internal_note", "products.create_inactive_draft", "products.update_inactive_draft"],
  assistantCapabilityCommandPermissions: {
    "quotes.add_internal_note": "assistant.quotes.add_internal_note",
    "products.create_inactive_draft": "assistant.products.create_inactive_draft",
    "products.update_inactive_draft": "assistant.products.update_inactive_draft",
  },
  assistantCapabilityCommandDescriptions: {
    "quotes.add_internal_note": "add an internal quote note after your confirmation",
    "products.create_inactive_draft": "help create an inactive product draft after your confirmation",
    "products.update_inactive_draft": "update an inactive product draft after your confirmation",
  },
  isAssistantCapabilityProductionCommand: (value: string) => ["quotes.add_internal_note", "products.create_inactive_draft", "products.update_inactive_draft"].includes(value),
  assistantCapabilityReadTools: [
    "search.global",
    "customers.get_summary",
    "orders.get_summary",
    "products.get_summary",
    "reports.operational_summary",
    "navigation.get_current_context",
  ],
}));

let registerAssistantRoutes: any;
let AssistantServiceError: any;

beforeAll(async () => {
  ({ registerAssistantRoutes } = await import("../routes/assistant.routes"));
  ({ AssistantServiceError } = await import("../services/assistant/assistantService"));
});

const NOW = "2026-07-21T12:00:00.000Z";
const conversation = {
  id: "conversation_1",
  organizationId: "org_1",
  userId: "user_1",
  title: "New conversation",
  status: "active",
  lastMessagePreview: null as string | null,
  lastActivityAt: new Date(NOW),
  createdAt: new Date(NOW),
  updatedAt: new Date(NOW),
  messages: [],
};

function buildService() {
  return {
    getCapabilities: jest.fn(async (scope: any) => ({
      enabled: true,
      conversationsEnabled: true,
      toolsEnabled: false,
      writeActionsEnabled: false,
      externalResearchEnabled: false,
      assistantVersion: "stage-1",
      unavailableReason: null,
      actorScope: scope,
    })),
    listConversations: jest.fn(async () => [conversation]),
    createConversation: jest.fn(async () => conversation),
    getConversation: jest.fn(async () => conversation),
    updateConversation: jest.fn(async () => conversation),
    archiveConversations: jest.fn(async (_scope: any, data: { conversationIds: string[] }) => ({ archivedIds: data.conversationIds, unavailableIds: [] })),
    createTurn: jest.fn(async () => ({
      turnId: "turn_1",
      correlationId: "correlation_1",
      conversation,
      userMessage: { id: "message_1", conversationId: conversation.id, turnId: "turn_1", role: "user", content: "Hello", createdAt: new Date(NOW) },
      assistantMessage: { id: "message_2", conversationId: conversation.id, turnId: "turn_1", role: "assistant", content: "Connected", createdAt: new Date(NOW) },
    })),
  };
}

function buildApp(service: any, options: { authenticated?: boolean; withTenant?: boolean; admin?: boolean; orgRole?: string; orgId?: string; reportResolutionService?: any; repository?: any; canonicalProductIntentRouter?: any } = {}) {
  const app = express();
  app.use(express.json({ limit: INVOICE_LOGO_JSON_BODY_LIMIT_BYTES, verify: (req, _res, body) => { (req as express.Request & { rawBody?: Buffer }).rawBody = body; } }));
  const authenticated = jest.fn((req: any, res: any, next: any) => {
    if (options.authenticated === false) return res.status(401).json({ error: { code: "assistant_unavailable", message: "Unauthorized", retryable: false } });
    req.user = { id: "user_1", email: "user@example.test" };
    next();
  });
  const tenantContext = jest.fn((req: any, res: any, next: any) => {
    if (options.withTenant === false) return res.status(409).json({ error: { code: "assistant_unavailable", message: "Organization required", retryable: false } });
    req.organizationId = options.orgId ?? "org_1";
    req.orgRole = options.orgRole;
    next();
  });
  const isAdmin = jest.fn((req: any, res: any, next: any) => {
    if (options.admin === false) return res.status(403).json({ error: { code: "forbidden", message: "Forbidden" } });
    next();
  });
  registerAssistantRoutes(app, { isAuthenticated: authenticated, tenantContext, isAdmin }, {
    enablement: { isEnabled: async () => true },
    service,
    reportResolutionService: options.reportResolutionService,
    repository: options.repository,
    canonicalProductIntentRouter: options.canonicalProductIntentRouter,
  });
  return { app, authenticated, tenantContext, isAdmin };
}

function turnBody(extra: Record<string, unknown> = {}) {
  return {
    message: "What orders are late?",
    context: {
      contextVersion: "v1",
      route: "/orders/order_1",
      pageTitle: "Order",
      entityType: "order",
      entityId: "order_1",
      selectedRecordIds: [],
      activeFilters: [],
      capturedAt: NOW,
      unsavedChanges: false,
      ...extra,
    },
  };
}

describe("assistant routes", () => {
  beforeEach(() => jest.clearAllMocks());

  test("pinned conversation summaries omit stored answer excerpts even if the actor can list the chat", async () => {
    const service = buildService(), { app } = buildApp(service);
    const pinned = { ...conversation, operatorMode: "model_driven_v1", title: "Staff title", lastMessagePreview: "restricted amount" };
    const ordinary = { ...conversation, id: "ordinary", lastMessagePreview: "legacy excerpt" };
    service.listConversations.mockResolvedValueOnce([pinned, ordinary]);
    const listed = (await request(app).get("/api/assistant/conversations").expect(200)).body.data;
    expect(listed[0]).toMatchObject({ title: "Staff title", operatorMode: "model_driven_v1", lastMessagePreview: null });
    expect(listed[1].lastMessagePreview).toBe("legacy excerpt");
  });

  test("model-driven opt-in requires DEV, rollout, and trusted staff; neither updates nor turns can set a pin", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, APP_ENV: "development", RAILWAY_ENVIRONMENT: "dev", RAILWAY_ENVIRONMENT_NAME: "dev", APP_PUBLIC_WEB_ORIGIN: "https://dev.printershero.com", AI_MODEL_DRIVEN_OPERATOR_ENABLED: "true" });
    try {
      const service = buildService(), { app } = buildApp(service, { orgRole: "employee" });
      const url = "/api/assistant/conversations", pin = { operatorMode: "model_driven_v1" };
      const capabilities = async () => (await request(app).get("/api/assistant/capabilities").expect(200)).body.data;
      expect((await capabilities()).modelDrivenChatAvailable).toBe(true);
      service.createConversation.mockResolvedValueOnce({ ...conversation, ...pin });
      expect((await request(app).post(url).send(pin).expect(201)).body.data.operatorMode).toBe(pin.operatorMode);
      expect(service.createConversation).toHaveBeenCalledWith({ organizationId: "org_1", userId: "user_1" }, pin);
      await request(app).post(url).send(pin).expect(503);
      await request(app).patch(`${url}/conversation_1`).send(pin).expect(400);
      await request(app).post(`${url}/conversation_1/turns`).send({ ...turnBody(), ...pin }).expect(400);
      await request(app).post(url).send({ operatorMode: "unknown" }).expect(400);
      expect(service.updateConversation).not.toHaveBeenCalled();
      expect(service.createTurn).not.toHaveBeenCalled();
      await request(buildApp(service).app).post(url).send(pin).expect(403);
      process.env.AI_MODEL_DRIVEN_OPERATOR_ENABLED = "false";
      await request(app).post(url).send(pin).expect(403);
      expect((await capabilities()).modelDrivenChatAvailable).toBeUndefined();
      process.env.AI_MODEL_DRIVEN_OPERATOR_ENABLED = "true";
      process.env.DB_ENV = "production";
      await request(app).post(url).send(pin).expect(403);
      delete process.env.DB_ENV;
      process.env.RAILWAY_ENVIRONMENT_NAME = "production";
      await request(app).post(url).set("Host", "dev.printershero.com").send(pin).expect(403);
      delete process.env.RAILWAY_ENVIRONMENT_NAME;
      await request(app).post(url).send(pin).expect(403);
      expect(service.createConversation).toHaveBeenCalledTimes(2);
      expect((await request(app).post(url).send({}).expect(201)).body.data.operatorMode).toBeUndefined();
    } finally { env.restore(); }
  });

  test.each([13, 100])("forwards the complete %i-line Order and all attachment references through the real bounded JSON parser", async lineCount => {
    const service = buildService(), { app } = buildApp(service);
    const message = syntheticLongOrder(lineCount), attachmentIds = ["file_1", "file_2", "file_3", "file_4"];
    const body = { ...turnBody(), message, attachmentIds, clientRequestId: "request_complete_order" };
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await request(app).post("/api/assistant/conversations/conversation_1/turns").send(body).expect(201);
      expect(service.createTurn).toHaveBeenCalledWith(expect.anything(), "conversation_1", expect.anything(), expect.objectContaining({ message, attachmentIds, clientRequestId: body.clientRequestId }), expect.anything());
      expect(info).toHaveBeenCalledWith("[ASSISTANT_INPUT]", expect.objectContaining({ messageCharacters: message.length, bodyBytes: Buffer.byteLength(JSON.stringify(body), "utf8"), byteMeasurement: "raw_body", attachmentCount: 4 }));
      expect(JSON.stringify(info.mock.calls)).not.toContain("rider_001");
    } finally { info.mockRestore(); }
  });

  test("accepts 32,000 characters; rejects oversize and excess attachment references explicitly before service execution", async () => {
    const service = buildService(), { app } = buildApp(service);
    const message = "x".repeat(ASSISTANT_MESSAGE_MAX_CONTENT_CHARS);
    await request(app).post("/api/assistant/conversations/conversation_1/turns").send({ ...turnBody(), message }).expect(201);
    service.createTurn.mockClear();
    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send({ ...turnBody(), message: message + "x" }).expect(400);
    expect(response.body.error).toMatchObject({ code: "message_too_long", retryable: false });
    expect(response.body.error.message).toContain("No input was truncated");
    await request(app).post("/api/assistant/conversations/conversation_1/turns").send({ ...turnBody(), attachmentIds: ["a", "b", "c", "d", "e"] }).expect(400);
    expect(service.createTurn).not.toHaveBeenCalled();
  });

  test("keeps the global HTTP size bound and reports sanitized task persistence failures", async () => {
    const service = buildService(), { app } = buildApp(service);
    await request(app).post("/api/assistant/conversations/conversation_1/turns").send({ ...turnBody(), message: "x".repeat(INVOICE_LOGO_JSON_BODY_LIMIT_BYTES) }).expect(413);
    expect(service.createTurn).not.toHaveBeenCalled();
    service.createTurn.mockImplementationOnce(async () => { throw new AssistantServiceError("ASSISTANT_TASK_PERSISTENCE_FAILED", "Task storage needs updating. Your full message and attachments are retained.", 503); });
    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(503);
    expect(response.body.error.code).toBe("task_persistence_failed");
    expect(response.body.error.message).toContain("retained");
  });


  test("requires a proposal version and passes scoped clickable answers to the existing continuation", async () => {
    const service = buildService();
    const result = await service.createTurn();
    const submitOrderOptionSelections = jest.fn(async () => ({ ...result, status: "responded" }));
    const { app } = buildApp({ ...service, submitOrderOptionSelections });
    const body = { lineIndex: 1, productId: "product_1", pbv2TreeVersionId: "tree_1", expectedIntakeVersion: "a".repeat(64), selections: [{ nodeId: "sides", valueId: "front_back" }], useRemainingDefaults: false, context: { contextVersion: "v1", route: "/orders", pageTitle: "Orders", selectedRecordIds: [], activeFilters: [], capturedAt: NOW, unsavedChanges: false } };
    await request(app).post("/api/assistant/conversations/conversation_1/order-option-selections/session_1").send({ ...body, expectedIntakeVersion: undefined }).expect(400);
    expect(submitOrderOptionSelections).not.toHaveBeenCalled();
    await request(app).post("/api/assistant/conversations/conversation_1/order-option-selections/session_1").send(body).expect(200);
    expect(submitOrderOptionSelections).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", userId: "user_1" }), "conversation_1", expect.objectContaining({ userId: "user_1" }), expect.objectContaining({ orderIntakeSessionId: "session_1", lineIndex: 1, expectedIntakeVersion: body.expectedIntakeVersion, selections: body.selections }));
    for (const code of ["ORDER_OPTION_SELECTION_STALE", "ORDER_PROPOSAL_STALE", "ORDER_PRICING_UNAVAILABLE"]) {
      submitOrderOptionSelections.mockImplementationOnce(async () => { throw Object.assign(new Error("stale"), { code }); });
      const stale = await request(app).post("/api/assistant/conversations/conversation_1/order-option-selections/session_1").send(body).expect(409);
      expect(stale.body.error.retryable).toBe(false);
    }
    await request(buildApp({ ...service, submitOrderOptionSelections }, { authenticated: false }).app).post("/api/assistant/conversations/conversation_1/order-option-selections/session_1").send(body).expect(401);
  });

  test("persists and returns the latest turn-bound canonical Product review after an interaction", async () => {
    const proposalId = "11111111-1111-4111-8111-111111111111";
    const fingerprint = "a".repeat(64);
    const replaceCanonicalProductIntentCards = jest.fn(async (input: any) => ({
      id: "message_2", conversationId: "conversation_1", turnId: "turn_1", role: "assistant", content: "Product draft updated.", createdAt: NOW,
      structuredCards: input.cards,
    }));
    const canonicalProductIntentRouter = { interact: jest.fn(async () => ({
      ok: true,
      session: { proposalId, conversationId: "conversation_1" },
      issues: [],
      card: { title: "Create inactive draft: Yard Signs", revision: 5, fingerprint, readiness: { ready: true, blockers: [], questions: [] } },
    })) };
    const repository = { getConversation: jest.fn(async () => ({ ...conversation, messages: [{ role: "assistant", structuredCards: [{ kind: "canonical_product_intent_proposal", details: { proposalId } }] }] })), replaceCanonicalProductIntentCards };
    const { app } = buildApp(buildService(), { repository, canonicalProductIntentRouter });

    const response = await request(app).post("/api/assistant/conversations/conversation_1/product-intent-interactions").send({ proposalId, action: "dismiss_recommendation", actionId: "recommendation_1" }).expect(200);

    expect(replaceCanonicalProductIntentCards).toHaveBeenCalledWith(expect.objectContaining({ organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", proposalId }));
    expect(response.body.data.cards).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal", proposal: expect.objectContaining({ turnId: "turn_1", proposalId, revision: 5, fingerprint }) })]));
  });

  test("rejects a canonical Product interaction bound to a different conversation", async () => {
    const proposalId = "11111111-1111-4111-8111-111111111111";
    const repository = { getConversation: jest.fn(async () => ({ ...conversation, messages: [{ role: "assistant", structuredCards: [{ kind: "canonical_product_intent_proposal", details: { proposalId } }] }] })), replaceCanonicalProductIntentCards: jest.fn() };
    const canonicalProductIntentRouter = { interact: jest.fn(async () => ({ ok: true, session: { proposalId, conversationId: "conversation_other" }, issues: [], card: { title: "Draft", revision: 1, fingerprint: "b".repeat(64), readiness: { ready: false, blockers: [], questions: [] } } })) };
    const { app } = buildApp(buildService(), { repository, canonicalProductIntentRouter });

    await request(app).post("/api/assistant/conversations/conversation_1/product-intent-interactions").send({ proposalId, action: "dismiss_recommendation", actionId: "recommendation_1" }).expect(404);
    expect(repository.replaceCanonicalProductIntentCards).not.toHaveBeenCalled();
  });

  test("rejects diagnostic lookup before database access for unauthenticated, non-admin, and malformed requests", async () => {
    const service = buildService();
    const admin = buildApp(service, { admin: true });
    await request(buildApp(service, { authenticated: false, admin: true }).app).get("/api/assistant/diagnostics/pic-diagnostic-1").expect(401);
    await request(buildApp(service, { admin: false }).app).get("/api/assistant/diagnostics/pic-diagnostic-1").expect(403);
    await request(admin.app).get("/api/assistant/diagnostics/bad").expect(404);
  });

  test("requires authentication and tenant context before exposing capabilities", async () => {
    const service = buildService();
    const unauthenticated = buildApp(service, { authenticated: false });
    const tenantMissing = buildApp(service, { withTenant: false });

    await request(unauthenticated.app).get("/api/assistant/capabilities").expect(401);
    await request(tenantMissing.app).get("/api/assistant/capabilities").expect(409);
    expect(service.getCapabilities).not.toHaveBeenCalled();
  });

  test("returns safe fixed no-tool capability flags and authenticated actor scope", async () => {
    const service = buildService();
    const { app, authenticated, tenantContext } = buildApp(service);
    const response = await request(app).get("/api/assistant/capabilities").expect(200);

    expect(authenticated).toHaveBeenCalled();
    expect(tenantContext).toHaveBeenCalled();
    expect(response.body.data).toEqual(expect.objectContaining({
      toolsEnabled: false,
      writeActionsEnabled: false,
      externalResearchEnabled: false,
      actorScope: { organizationId: "org_1", userId: "user_1" },
    }));
  });

  test("returns the same safe not-found response for another-user and another-org conversation IDs", async () => {
    const service = buildService();
    service.getConversation.mockRejectedValue(new AssistantServiceError("ASSISTANT_CONVERSATION_NOT_FOUND", "Conversation not found.", 404));
    const { app } = buildApp(service);

    const otherUser = await request(app).get("/api/assistant/conversations/conversation_other_user").expect(404);
    const otherOrg = await request(app).get("/api/assistant/conversations/conversation_other_org").expect(404);

    expect(otherUser.body).toEqual(otherOrg.body);
    expect(otherUser.body.error.code).toBe("conversation_not_found");
    expect(service.getConversation).toHaveBeenCalledWith({ organizationId: "org_1", userId: "user_1" }, "conversation_other_user", expect.objectContaining({ userId: "user_1", permissions: [] }));
  });

  test("archives selected conversations through a single tenant-scoped batch request", async () => {
    const service = buildService();
    const { app } = buildApp(service);

    const response = await request(app)
      .post("/api/assistant/conversations/archive")
      .send({ conversationIds: ["conversation_1", "conversation_2"], organizationId: "org_attacker" })
      .expect(200);

    expect(service.archiveConversations).toHaveBeenCalledWith(
      { organizationId: "org_1", userId: "user_1" },
      { conversationIds: ["conversation_1", "conversation_2"] },
    );
    expect(response.body.data).toEqual({ archivedIds: ["conversation_1", "conversation_2"], unavailableIds: [] });
  });

  test("keeps server presentation metadata out of the visible card collection", async () => {
    const service = buildService();
    service.getConversation.mockResolvedValue({
      ...conversation,
      messages: [{
        id: "message_2", conversationId: conversation.id, turnId: "turn_1", role: "assistant", content: "You're viewing Order ORD-20003.", createdAt: new Date(NOW),
        structuredCards: [
          { kind: "response_presentation", title: "Response presentation", summary: "Server metadata", sourceLinks: [], presentation: "conversational" },
          { kind: "current_context", title: "navigation.get_current_context", summary: "You're viewing Order ORD-20003.", sourceLinks: [] },
        ],
      }],
    });
    const { app } = buildApp(service);

    const response = await request(app).get("/api/assistant/conversations/conversation_1").expect(200);

    expect(response.body.data.messages[0]).toEqual(expect.objectContaining({
      presentation: "conversational",
      responseState: { kind: "success", retryable: false, diagnosticsAvailable: false },
    }));
    expect(response.body.data.messages[0].structuredCards).toEqual([
      expect.objectContaining({ kind: "current_context" }),
    ]);
  });

  test("hydrates the turn-bound configurable-product presentation without changing its typed fields", async () => {
    const service = buildService();
    const configurableProduct = {
      kind: "configurable_product_confirmation", version: "v1", proposalId: "11111111-1111-4111-8111-111111111111", fingerprint: "a".repeat(64),
      product: { name: "PVC Panel", category: "Rigid Substrates", inactive: true, pbv2Status: "DRAFT", unpublished: true, nonLiveQuotable: true, requiresDimensions: true, materialForm: "sheet", sheetWidthIn: 48, sheetHeightIn: 96, allowRotation: true, route: "Flatbed", minimumChargeCents: 2500 },
      optionGroups: [{ key: "thickness", name: "Thickness", required: true, selectionMode: "single", values: [{ value: "3mm", label: "3mm" }] }, { key: "printed_sides", name: "Printed Sides", required: true, selectionMode: "single", values: [{ value: "single", label: "Single-sided" }] }],
      matrix: { rowKey: "thickness", columnKey: "printed_sides", rowValues: ["3mm"], columnValues: ["Single-sided"], cells: { "3mm:Single-sided": 450 }, pricingComponent: "per_square_foot" },
      assumptions: [], warnings: [], blockers: [], readiness: { ready: true, blockers: [], warnings: [] }, goEligible: true,
    };
    const plan = { action: "products.create_configurable_draft", proposalId: configurableProduct.proposalId, fingerprint: configurableProduct.fingerprint, configurableProduct };
    service.getConversation.mockResolvedValue({
      ...conversation,
      messages: [{ id: "message_configurable", conversationId: conversation.id, turnId: "turn_configurable", role: "assistant", content: "Ready for review.", createdAt: new Date(NOW), structuredCards: [{ kind: "action_proposal", title: "Create configurable inactive product draft", summary: "", sourceLinks: [], plan }] },
    });
    const { app } = buildApp(service);

    const response = await request(app).get("/api/assistant/conversations/conversation_1").expect(200);
    const card = response.body.data.messages[0].structuredCards[0];

    expect(card.plan.configurableProduct).toEqual(expect.objectContaining({ kind: "configurable_product_confirmation", version: "v1" }));
    expect(card.proposal).toEqual(expect.objectContaining({ action: "products.create_configurable_draft", turnId: "turn_configurable", configurableProduct: expect.objectContaining({ product: expect.objectContaining({ sheetWidthIn: 48, sheetHeightIn: 96, allowRotation: true, minimumChargeCents: 2500 }), matrix: expect.objectContaining({ cells: expect.objectContaining({ "3mm:Single-sided": 450 }) }) }) }));
  });

  test("classifies each response independently so a prior failure cannot make a successful answer retryable", async () => {
    const service = buildService();
    service.getConversation.mockResolvedValue({
      ...conversation,
      messages: [
        { id: "message_failed", conversationId: conversation.id, turnId: "turn_1", role: "assistant", content: "Retry later.", createdAt: new Date(NOW), structuredCards: [{ kind: "provider_unavailable", title: "Unavailable", summary: "Retry later.", sourceLinks: [], toolStatus: "failed" }] },
        { id: "message_success", conversationId: conversation.id, turnId: "turn_2", role: "assistant", content: "I can help with that.", createdAt: new Date(NOW), structuredCards: [{ kind: "notice", title: "Assistant capabilities", body: "I can help with that.", tone: "info" }] },
      ],
    });
    const { app } = buildApp(service);

    const response = await request(app).get("/api/assistant/conversations/conversation_1").expect(200);

    expect(response.body.data.messages.map((message: any) => message.responseState)).toEqual([
      { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true },
      { kind: "success", retryable: false, diagnosticsAvailable: false },
    ]);
  });

  test("ignores untrusted organization identity in a turn payload", async () => {
    const service = buildService();
    const { app } = buildApp(service);
    const response = await request(app)
      .post("/api/assistant/conversations/conversation_1/turns")
      .send({ ...turnBody({ organizationId: "org_attacker" }), organizationId: "org_attacker" })
      .expect(201);

    expect(response.headers["x-assistant-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(service.createTurn).toHaveBeenCalledWith(
      { organizationId: "org_1", userId: "user_1" },
      "conversation_1",
      expect.objectContaining({ userId: "user_1" }),
      expect.objectContaining({ context: expect.not.objectContaining({ organizationId: expect.anything() }) }),
      expect.objectContaining({ correlationId: response.headers["x-assistant-correlation-id"], signal: expect.any(AbortSignal) }),
    );
  });

  test("returns a correlation header when saving an ordinary turn fails", async () => {
    const service = buildService();
    service.createTurn.mockRejectedValue(new AssistantServiceError("ASSISTANT_MESSAGE_PERSISTENCE_FAILED", "The lookup completed, but the assistant response could not be saved. Please retry.", 503));
    const { app } = buildApp(service);
    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(503);
    expect(response.body.error.code).toBe("message_persistence_failed");
    expect(response.headers["x-assistant-correlation-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("serializes a multiline operator response without flattening its content", async () => {
    const service = buildService();
    const multiline = "**QT-910322**\nCustomer: Test customer\n\n**QT-910321**\nCustomer: 55 Twin Lane";
    service.createTurn.mockResolvedValue({
      turnId: "turn_1",
      correlationId: "correlation_1",
      status: "responded",
      conversation,
      userMessage: { id: "message_1", conversationId: conversation.id, turnId: "turn_1", role: "user", content: "Format these quotes", createdAt: new Date(NOW) },
      assistantMessage: { id: "message_2", conversationId: conversation.id, turnId: "turn_1", role: "assistant", content: multiline, structuredCards: [], createdAt: new Date(NOW) },
    });
    const { app } = buildApp(service);

    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(201);

    expect(response.body.data.message.content).toBe(multiline);
  });

  test("disabled assistant rejects turns without calling any provider or domain dependency", async () => {
    const service = buildService();
    service.createTurn.mockRejectedValue(new AssistantServiceError("ASSISTANT_DISABLED", "Disabled", 503));
    const { app } = buildApp(service);

    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(503);
    expect(response.body.error.code).toBe("assistant_disabled");
    expect(service.createTurn).toHaveBeenCalledTimes(1);
  });

  test("selects an opaque persisted candidate using only authenticated scope and server-derived actor", async () => {
    const service = buildService();
    const reportResolutionService = {
      selectReportResolution: jest.fn(async () => ({
        resolution: {
          resolutionId: "resolution_1", conversationId: "conversation_1", version: 3, status: "resumed",
          expiresAt: "2026-07-22T13:00:00.000Z", candidates: [
            { candidateId: "candidate_1", companyName: "Bright Signs Marketing", matchReason: "Exact company match", companyLink: { label: "Open company", href: "/customers/customer_1", entityType: "customer", entityId: "customer_1" } },
            { candidateId: "candidate_2", companyName: "Bright Signs of Ohio", matchReason: "Exact company match", companyLink: { label: "Open company", href: "/customers/customer_2", entityType: "customer", entityId: "customer_2" } },
          ], cancellationAvailable: false,
        },
        continuation: {
          resolutionId: "resolution_1", version: 3, status: "resumed", turnId: "turn_2", correlationId: "correlation_2",
          message: { id: "message_3", role: "assistant", content: "Bright Signs Marketing's report is ready.", structuredCards: [], provider: "local", model: "analytics", correlationId: "correlation_2", createdAt: NOW },
        },
      })),
    };
    const { app } = buildApp(service, { reportResolutionService });

    const response = await request(app)
      .post("/api/assistant/report-resolutions/resolution_1/select")
      .send({ candidateId: "candidate_1", expectedVersion: 2 })
      .expect(200);

    expect(response.body.success).toBe(true);
    expect(reportResolutionService.selectReportResolution).toHaveBeenCalledWith(
      { organizationId: "org_1", userId: "user_1" },
      "resolution_1",
      expect.objectContaining({ userId: "user_1" }),
      { candidateId: "candidate_1", expectedVersion: 2 },
    );
  });

  test("rejects company ids and identity-shaped selection input before continuation", async () => {
    const service = buildService();
    const reportResolutionService = { selectReportResolution: jest.fn() };
    const { app } = buildApp(service, { reportResolutionService });

    const response = await request(app)
      .post("/api/assistant/report-resolutions/resolution_1/select")
      .send({ candidateId: "candidate_1", expectedVersion: 2, companyId: "customer_attacker", organizationId: "org_attacker" })
      .expect(400);

    expect(response.body.error.code).toBe("context_invalid");
    expect(reportResolutionService.selectReportResolution).not.toHaveBeenCalled();
  });

  test("returns the same safe error for tenant/user-hidden report resolutions", async () => {
    const service = buildService();
    const reportResolutionService = {
      selectReportResolution: jest.fn(async () => {
        throw { code: "REPORT_RESOLUTION_NOT_FOUND" };
      }),
    };
    const { app } = buildApp(service, { reportResolutionService });

    const response = await request(app)
      .post("/api/assistant/report-resolutions/resolution_other_tenant/select")
      .send({ candidateId: "candidate_1", expectedVersion: 2 })
      .expect(404);

    expect(response.body.error).toEqual({
      code: "report_resolution_not_found",
      message: "Report selection not found.",
      retryable: false,
    });
  });
});
