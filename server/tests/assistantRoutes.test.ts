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
  getAssistantCapabilityProjection: async () => ({ readTools: [], preparationTools: [] }),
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

function buildApp(service: any, options: { authenticated?: boolean; withTenant?: boolean; admin?: boolean; orgRole?: string; orgId?: string } = {}) {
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
    expect(listed[0]).toMatchObject({ title: "Staff title", lastMessagePreview: null });
    expect(listed[1].lastMessagePreview).toBeNull();
  });

  test("ordinary creation needs no mode and rejects client opt-in", async () => {
    const service = buildService(), { app } = buildApp(service);
    await request(app).post("/api/assistant/conversations").send({ operatorMode: "model_driven_v1" }).expect(400);
    await request(app).post("/api/assistant/conversations").send({}).expect(201);
    expect(service.createConversation).toHaveBeenCalledTimes(1);
  });

  test("historical turns tell the client to start a new chat", async () => {
    const service = buildService(), { app } = buildApp(service);
    service.createTurn.mockRejectedValueOnce(new AssistantServiceError("ASSISTANT_NEW_CHAT_REQUIRED", "Historical conversation", 409));
    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(409);
    expect(response.body.error).toMatchObject({ code: "new_chat_required", retryable: false });
  });

  test.each([
    ["ASSISTANT_TURN_BUSY", 409, "turn_busy", true],
    ["ASSISTANT_TURN_STALE", 409, "turn_stale", false],
    ["ASSISTANT_READ_HISTORY_FORBIDDEN", 403, "history_forbidden", false],
    ["ASSISTANT_REPLAY_UNAVAILABLE", 503, "replay_unavailable", true],
    ["ASSISTANT_RESERVATION_UNAVAILABLE", 503, "reservation_unavailable", true],
  ] as const)("returns a distinct actionable response for %s", async (serviceCode, status, code, retryable) => {
    const service = buildService(), { app } = buildApp(service);
    service.createTurn.mockRejectedValueOnce(new AssistantServiceError(serviceCode, "Turn rejected", status));
    const response = await request(app).post("/api/assistant/conversations/conversation_1/turns").send(turnBody()).expect(status);
    expect(response.body.error).toMatchObject({ code, retryable });
    expect(response.headers["x-assistant-correlation-id"]).toBeTruthy();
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

});
