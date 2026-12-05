import { beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import { assistantCapabilitySchema, assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import type { AssistantCapabilityResolver } from "../services/assistant/assistantService";

// This suite supplies its own repository. Importing a native adapter must not
// require credentials, and an accidental SQL call must not reach a database.
jest.unstable_mockModule('../db', () => ({db:{}, pool:{}, hasQuoteAttachmentPagesTable:()=>false, hasPageCountStatusColumn:()=>false}));

let AssistantService: any;
let AssistantServiceError: any;
let ASSISTANT_UNAVAILABLE_REPLY: string;
let responseStateForCards: any;

beforeAll(async () => {
  const module = await import("../services/assistant/assistantService");
  AssistantService = module.AssistantService;
  AssistantServiceError = module.AssistantServiceError;
  ASSISTANT_UNAVAILABLE_REPLY = module.ASSISTANT_UNAVAILABLE_REPLY;
  responseStateForCards = module.responseStateForCards;
});

const scope = { organizationId: "org_1", userId: "user_1" };
const actor = { userId: "user_1", email: "user@example.test", ipAddress: null, userAgent: null, permissions: ["assistant.internal_staff"] };
const context = assistantContextEnvelopeSchema.parse({
  contextVersion: "v1",
  route: "/orders/order_1",
  pageTitle: "Order",
  entityType: "order",
  entityId: "order_1",
  selectedRecordIds: [],
  activeFilters: [],
  capturedAt: "2026-07-21T12:00:00.000Z",
  unsavedChanges: false,
});

function makeConversation(overrides: Record<string, unknown> = {}) {
  return {
    id: "conversation_1",
    organizationId: "org_1",
    userId: "user_1",
    title: "New conversation",
    status: "active",
    lastActivityAt: new Date("2026-07-21T12:00:00.000Z"),
    createdAt: new Date("2026-07-21T12:00:00.000Z"),
    updatedAt: new Date("2026-07-21T12:00:00.000Z"),
    messages: [],
    operatorMode: "model_driven_v1",
    ...overrides,
  };
}

function makeRepo(overrides: Record<string, unknown> = {}) {
  return {
    withTurnReservation: jest.fn(async (_key: any, run: any) => run(new AbortController().signal)),
    listConversations: jest.fn(async () => [makeConversation()]),
    createConversation: jest.fn(async () => makeConversation()),
    getConversation: jest.fn(async () => makeConversation()),
    updateConversation: jest.fn(async () => makeConversation({ status: "archived" })),
    createFoundationTurn: jest.fn(async (input: any) => ({
      turnId: "turn_1",
      correlationId: input.correlationId,
      conversation: makeConversation(),
      userMessage: { id: "message_user", conversationId: "conversation_1", turnId: "turn_1", role: "user", content: input.message, createdAt: new Date() },
      assistantMessage: { id: "message_assistant", conversationId: "conversation_1", turnId: "turn_1", role: "assistant", content: input.response, createdAt: new Date() },
    })),
    ...overrides,
  };
}

describe("AssistantService", () => {
  let resolver: { getCapabilities: jest.Mock<AssistantCapabilityResolver["getCapabilities"]> };

  beforeEach(() => {
    resolver = { getCapabilities: jest.fn(async () => ({ enabled: true })) };
  });

  test("advertises disabled tools when no compatible provider is available", async () => {
    const service = new AssistantService(makeRepo(), resolver);

    await expect(service.getCapabilities(scope)).resolves.toEqual(expect.objectContaining({
      enabled: true,
      conversationsEnabled: true,
      toolsEnabled: false,
      writeActionsEnabled: false,
      externalResearchEnabled: false,
      actorScope: scope,
    }));
  });

  test("reports only currently callable reads and preparations, not execution commands", async () => {
    resolver.getCapabilities.mockResolvedValue({ enabled: true, toolsEnabled: true, providerConfigured: true });
    const service = new AssistantService(makeRepo(), resolver);

    const capability = await service.getCapabilities(scope, {
      ...actor,
      permissions: [
        "assistant.internal_staff",
        "assistant.quotes.create_draft",
        "assistant.quotes.add_internal_note",
        "assistant.products.create_inactive_draft",
        "assistant.products.update_inactive_draft",
      ],
    });

    expect(assistantCapabilitySchema.parse(capability)).toEqual(capability);
    expect(capability.productionCommandsEnabled).toEqual([]);
    expect(capability.productionCommandsPermittedForUser).toEqual([]);
    expect(capability.preparationTools).toEqual(["quotes.prepare_create"]);
    expect(capability.registeredReadTools).toContain("quotes.inspect_configuration");
    expect(capability.registeredReadTools).not.toContain("products.get_pricing");
    expect(capability.composerHelperText).toContain("confirm with GO");
    expect(capability).toMatchObject({
      providerConfigured: true,
      readToolsEnabled: true,
      writeFrameworkEnabled: true,
      writeActionsEnabled: true,
      productActivationEnabled: false,
      activeProductEditingEnabled: false,
      externalResearchEnabled: false,
      mcpEnabled: false,
      diagnosticsEnabled: false,
    });
    expect((await service.getCapabilities(scope, { ...actor, permissions: ["assistant.diagnostics.view"] })).diagnosticsEnabled).toBe(true);
  });

  test("does not advertise external research or grant business access without staff identity", async () => {
    resolver.getCapabilities.mockResolvedValue({ enabled: true, toolsEnabled: true, providerConfigured: true, externalResearchEnabled: true });
    const capability = await new AssistantService(makeRepo(), resolver).getCapabilities(scope, actor);

    expect(capability).toMatchObject({ externalResearchEnabled: false, readToolsEnabled: true, preparationTools: [] });
    expect(await new AssistantService(makeRepo(), resolver).getCapabilities(scope, { ...actor, permissions: ["assistant.quotes.create_draft"] })).toMatchObject({ toolsEnabled: false, registeredReadTools: [], preparationTools: [] });
  });

  test("keeps successful capability answers and safe not-found results non-retryable", () => {
    expect(responseStateForCards([{ kind: "order_summary", toolStatus: "succeeded" }, { kind: "not_found", toolStatus: "not_found" }])).toEqual({ kind: "partial", retryable: false, diagnosticsAvailable: true });
    expect(responseStateForCards([{ kind: "notice", title: "Assistant capabilities", body: "I can help.", tone: "info" }]))
      .toEqual({ kind: "success", retryable: false, diagnosticsAvailable: false });
    expect(responseStateForCards([{ kind: "not_found", title: "No matching order", summary: "Not found.", sourceLinks: [], toolStatus: "not_found" }]))
      .toEqual({ kind: "not_found", retryable: false, diagnosticsAvailable: false });
    expect(responseStateForCards([{ kind: "provider_unavailable", title: "Unavailable", summary: "Retry later.", sourceLinks: [], toolStatus: "failed" }]))
      .toEqual({ kind: "retryable_failure", retryable: true, diagnosticsAvailable: true });
    expect(responseStateForCards([{ kind: "product_validation_errors", title: "Canonical product intent needs correction", summary: "No new revision was created.", sourceLinks: [], details: { errors: ["Nothing was changed. Reference: pic-2957ab77-f9bc-4cc5-a18b-bfc8cb421aca"] } }]))
      .toEqual({ kind: "validation_error", retryable: false, diagnosticsAvailable: true });
  });

  test("creates New chat with the server-selected runtime", async () => {
    const repo = makeRepo();
    await new AssistantService(repo, resolver).createConversation(scope, {});
    expect(repo.createConversation).toHaveBeenCalledWith({ ...scope, title: null, operatorMode: "model_driven_v1" });
  });

  test("uses both organization and user scope when loading a conversation", async () => {
    const repo = makeRepo({ getConversation: jest.fn(async () => null) });
    const service = new AssistantService(repo, resolver);

    await expect(service.getConversation(scope, "conversation_other_user", actor)).rejects.toMatchObject({
      code: "ASSISTANT_CONVERSATION_NOT_FOUND",
      statusCode: 404,
    });
    expect(repo.getConversation).toHaveBeenCalledWith({ ...scope, conversationId: "conversation_other_user" });
  });

  test("does not create a turn while the organization kill switch is disabled", async () => {
    resolver.getCapabilities.mockResolvedValue({ enabled: false, unavailableReason: "Disabled" });
    const repo = makeRepo();
    const service = new AssistantService(repo, resolver);

    await expect(service.createTurn(scope, "conversation_1", actor, { message: "Help", context })).rejects.toBeInstanceOf(AssistantServiceError);
    expect(repo.createFoundationTurn).not.toHaveBeenCalled();
  });

  test("persists a provider-unavailable turn without invoking a domain tool", async () => {
    const repo = makeRepo();
    const service = new AssistantService(repo, resolver);

    const result = await service.createTurn(scope, "conversation_1", actor, { message: "What orders are late?", context });

    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({
      ...scope,
      message: "What orders are late?",
      context,
      response: ASSISTANT_UNAVAILABLE_REPLY,
      initialTitle: "What orders are late?",
      correlationId: expect.any(String),
    }));
    expect(result.assistantMessage.content).toBe(ASSISTANT_UNAVAILABLE_REPLY);
  });

  test.each([{ messages: [] }, { messages: [{ role: "assistant", content: "Historical response", provider: "operator_runtime" }] }])("legacy conversations are read-only before replay or reservation", async ({ messages }) => {
    const legacy = makeConversation({ operatorMode: null, messages });
    const replay = jest.fn();
    const repo = makeRepo({ getConversation: async () => legacy, getTurnByClientRequestId: replay });
    const provider = jest.fn();
    const service = new AssistantService(repo, resolver, provider);
    await expect(service.getConversation(scope, legacy.id, { ...actor, permissions: [...actor.permissions, "catalog.read", "finance.read"] })).resolves.toBe(legacy);
    if (messages.length) await expect(service.getConversation(scope, legacy.id, actor)).rejects.toMatchObject({ code: "ASSISTANT_READ_HISTORY_FORBIDDEN" });
    await expect(service.createTurn(scope, legacy.id, actor, { message: "Continue", clientRequestId: "retry-saved", context })).rejects.toMatchObject({ code: "ASSISTANT_NEW_CHAT_REQUIRED", statusCode: 409, message: expect.stringContaining("New chat") });
    expect(replay).not.toHaveBeenCalled();
    expect(repo.withTurnReservation).not.toHaveBeenCalled();
    expect(repo.createFoundationTurn).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  test("old finance history requires current finance access", async () => {
    const legacy = makeConversation({ operatorMode: null, messages: [{ role: "assistant", content: "Prior finance response", structuredCards: [{ title: "Invoice activity", toolStatus: "succeeded" }] }] });
    const service = new AssistantService(makeRepo({ getConversation: async () => legacy }), resolver);
    await expect(service.getConversation(scope, legacy.id, actor)).rejects.toMatchObject({ code: "ASSISTANT_READ_HISTORY_FORBIDDEN" });
    await expect(service.getConversation(scope, legacy.id, { ...actor, permissions: [...actor.permissions, "finance.read", "catalog.read"] })).resolves.toBe(legacy);
  });

  test("classifies a response persistence failure separately from a lookup failure", async () => {
    const repo = makeRepo({ createFoundationTurn: jest.fn(async () => { throw new Error("database unavailable"); }) });
    const service = new AssistantService(repo, resolver);

    await expect(service.createTurn(scope, "conversation_1", actor, { message: "What orders are late?", context }))
      .rejects.toMatchObject({ code: "ASSISTANT_MESSAGE_PERSISTENCE_FAILED", statusCode: 503 });
  });

  test("returns a previously persisted request without rerunning or inserting a turn", async () => {
    const existing = { turnId: "turn_saved", correlationId: "original_ref", status: "responded",
      conversation: makeConversation(),
      userMessage: { id: "user_saved", content: "What is ready to finalize?", role: "user" },
      assistantMessage: { id: "answer_saved", content: "Saved answer", role: "assistant", cleanEvidence: { version: 1, authority: (await import("node:crypto")).createHash("sha256").update(JSON.stringify([scope.organizationId, actor.userId, null, actor.permissions])).digest("hex") } } };
    const repo = makeRepo({ getTurnByClientRequestId: jest.fn(async () => existing) });
    const service = new AssistantService(repo, resolver);
    const result = await service.createTurn(scope, "conversation_1", actor,
      { message: "What is ready to finalize?", context, clientRequestId: "request_saved" });
    expect(result).toBe(existing);
    expect(repo.createFoundationTurn).not.toHaveBeenCalled();
  });

  test("context contract rejects oversized selected-record scope", () => {
    expect(() => assistantContextEnvelopeSchema.parse({
      ...context,
      selectedRecordIds: Array.from({ length: 101 }, (_, index) => `record_${index}`),
    })).toThrow();
  });
});
