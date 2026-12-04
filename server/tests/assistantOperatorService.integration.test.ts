import { describe, expect, jest, test } from "@jest/globals";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import type { AssistantOperatorTaskStore } from "../services/assistant/operatorTaskContext";

process.env.DATABASE_URL ??= "postgresql://readonly:readonly@127.0.0.1:1/quotevault_test";
const load = jest.fn(async (_scope: unknown, ids: string[], _vision: boolean) => ({ documents: [`current excerpt ${ids.join()}`], images: [] }));
const persistence = jest.fn<typeof import("../services/aiDiagnosticsService").persistAiDiagnostic>().mockResolvedValue(null);
jest.unstable_mockModule("../services/aiDiagnosticsService", () => ({ persistAiDiagnostic: persistence }));
jest.unstable_mockModule("../services/assistantImageAttachments", () => ({ getAssistantImageRows: async () => [], loadAssistantProviderAttachmentContext: load, assistantImageDto: jest.fn() }));
jest.unstable_mockModule("../services/assistant/vendorPurchasingStore", () => ({ selectPurchasingSource: async () => undefined, recoverPurchasingSource: async () => null, catalogFor: jest.fn() }));

const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/products", pageTitle: "Products", selectedRecordIds: [], activeFilters: [], capturedAt: "2026-08-07T12:00:00.000Z", unsavedChanges: false });
const scope = { organizationId: "org_1", userId: "user_1" };
const actor = { userId: "user_1", email: "user@example.test", ipAddress: null, userAgent: null, permissions: ["assistant.products.create_inactive_draft"] };
const operatorProviderResolver = { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: "https://api.deepseek.com", apiKey: "test", model: "deepseek-v4-flash" })) };

function repository() {
  const conversation: any = { id: "conversation_1", organizationId: "org_1", userId: "user_1", title: "New", status: "active", lastActivityAt: new Date(), createdAt: new Date(), updatedAt: new Date(), messages: [] };
  return {
    listConversations: jest.fn(), createConversation: jest.fn(), updateConversation: jest.fn(), getConversation: jest.fn(async () => conversation),
    getLatestAssistantMessage: jest.fn(async () => [...conversation.messages].reverse().find((message: any) => message.role === "assistant") ?? null),
    createFoundationTurn: jest.fn(async (input: any) => {
      const turnId = `turn_${conversation.messages.length / 2 + 1}`;
      const common = { conversationId: conversation.id, turnId, correlationId: input.correlationId, createdAt: new Date() };
      const userMessage = { ...common, id: `u_${turnId}`, role: "user", content: input.message, attachments: input.attachmentIds.map((id: string) => ({ id })) };
      const assistantMessage = { ...common, id: `a_${turnId}`, role: "assistant", provider: input.provider, content: input.response, structuredCards: input.structuredCards };
      conversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, conversation, userMessage, assistantMessage };
    }),
  };
}

function taskStore(activeProposalId: string | null = null, taskGoal = "Create product"): AssistantOperatorTaskStore & { updates: any[] } {
  const task: any = { id: "task_1", organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", domain: activeProposalId ? "products" : null, goal: taskGoal, workingSummary: null, entityReferences: [], missingInformation: [], semanticChanges: {}, confirmationState: "none", status: "active", canonicalProductIntentProposalId: activeProposalId, lastObservationSummary: null };
  const updates: any[] = [];
  return { updates, getActive: jest.fn(async () => activeProposalId ? task : null), create: jest.fn(async () => task), update: jest.fn(async (input: any) => { updates.push(input); Object.assign(task, input.patch); return task; }) };
}

function continuingTaskStore(): AssistantOperatorTaskStore & { updates: any[]; task: any } {
  const task: any = { id: "task_1", organizationId: "org_1", userId: "user_1", conversationId: "conversation_1", domain: null, goal: "Find quotes", workingSummary: null, entityReferences: [], missingInformation: [], semanticChanges: {}, confirmationState: "none", status: "active", canonicalProductIntentProposalId: null, lastObservationSummary: null };
  const updates: any[] = [];
  let created = false;
  return {
    task,
    updates,
    getActive: jest.fn(async () => created ? task : null),
    create: jest.fn(async (input: any) => { task.goal = input.goal; created = true; return task; }),
    update: jest.fn(async (input: any) => { updates.push(input); Object.assign(task, input.patch); return task; }),
  };
}

/** Keep integration tests at the AssistantService boundary: semantic tools
 * are exercised, while unrelated database-backed read adapters are not
 * initialized unless a test explicitly supplies one. */
function semanticOnlyExecutor(_audit: unknown, semanticTools: readonly any[]) {
  const tools = new Map(semanticTools.map((tool) => [tool.name, tool]));
  return {
    catalog: () => semanticTools.map((tool) => ({ name: tool.name, description: tool.description, ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}) })),
    execute: async ({ toolName, arguments: args, context: trusted }: any) => {
      const tool = tools.get(toolName);
      if (!tool) throw new Error(`Unexpected integration tool: ${toolName}`);
      return { toolName, ...(await tool.execute({ arguments: args, context: trusted })) };
    },
  };
}

function digitechCandidate(details: string) {
  const sourced = (value: string) => {
    const start = details.indexOf(value);
    if (start < 0) throw new Error(`Missing source evidence: ${value}`);
    return { value, span: { start, end: start + value.length } };
  };
  const supplierStart = details.lastIndexOf("Digitech");
  return {
    familyName: sourced("Digitech TruFire KSJ Ink"),
    dimension: { key: "color", displayName: { value: "Color", span: {
      start: details.indexOf("comes in"), end: details.indexOf("White") + "White".length,
    } } },
    colors: ["Cyan", "Magenta", "Yellow", "Black", "White"].map(sourced),
    supplier: { value: "Digitech", span: { start: supplierStart, end: supplierStart + "Digitech".length } },
    price: { amount: 130, unit: "liter", span: sourced("$130 per liter").span }, sku: null,
  };
}

describe("AssistantService Operator Runtime integration", () => {
  test.each(["retry", "unique list match", "multiple sources", "unrelated request", "stale turn", "grant revoked", "staff revoked", "replacement", "source removed"])("rebuilds only currently authorized preparation context: %s", async scenario => {
    const source = "01000000-0000-4000-8000-000000000001";
    const replacement = "01000000-0000-4000-8000-000000000002";
    load.mockClear();
    const { AssistantService } = await import("../services/assistant/assistantService");
      const repo = repository(), tasks = continuingTaskStore(), chat = await repo.getConversation();
      const decisions: any[] = [];
      const operation = "orders.prepare_create";
      const provider = { decide: async (input: any) => {
        decisions.push(input);
        if (decisions.length === 1) return { kind: "call_tools", calls: [{ toolName: "application.operations", arguments: scenario === "unique list match" ? { query: "expectedIntakeVersion", entityType: "order" } : { operation } }, { toolName: "attachments.inspect", arguments: { attachmentId: source } }] };
        if (decisions.length === 2) throw new Error("Provider unavailable");
        return { kind: "complete", response: "No changes made." };
      } };
      const instructions: unknown[] = [];
      const execute = (audit: unknown, tools: readonly any[]) => {
        const executor = semanticOnlyExecutor(audit, tools.map(tool => tool.name !== "attachments.inspect" ? tool : { ...tool, execute: async () => ({ status: "succeeded", result: { status: "succeeded", data: { text: "private extracted content" } } }) }));
        return { ...executor, catalog: (trusted: any) => { instructions.push(trusted.recoveredStaffInstruction); return executor.catalog(); } };
      };
      const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, execute as any, operatorProviderResolver as any);
      const staff = { ...actor, permissions: ["assistant.internal_staff", "assistant.orders.create"] };
      const ids = scenario === "multiple sources" ? [source, replacement] : [source];
      const first = await service.createTurn(scope, chat.id, staff, { message: "Use option two and its listed price.", context, attachmentIds: ids });
      expect(first.status).toBe("failed");
      expect(load).toHaveBeenCalledWith({ ...scope, conversationId: chat.id }, ids, false);
      expect(tasks.task.status).toBe("active");
      expect(tasks.task.semanticChanges.inspectedOperationNames).toEqual([operation]);
      expect(JSON.stringify([tasks.task.semanticChanges, first.assistantMessage.structuredCards])).not.toMatch(/inputSchema|private extracted content/);
      if (scenario === "source removed") chat.messages[0].attachments = [];
      if (scenario === "stale turn") chat.messages[1].correlationId = "other-turn";
      const next = service.createTurn(scope, chat.id, scenario === "grant revoked" ? { ...staff, permissions: ["assistant.internal_staff"] } : scenario === "staff revoked" ? actor : staff, { message: scenario === "unrelated request" ? "Continue with a different operation" : "Please continue.", context, attachmentIds: scenario === "replacement" ? [replacement] : [] });
      if (scenario === "source removed" || scenario === "staff revoked") {
        await expect(next).rejects.toMatchObject({ code: scenario === "source removed" ? "ASSISTANT_DOCUMENT_SOURCE_UNAVAILABLE" : "ASSISTANT_DOCUMENT_HISTORY_FORBIDDEN" });
        expect(decisions).toHaveLength(2);
      } else {
        await next;
        expect(decisions).toHaveLength(3);
        const input = decisions[2];
        const contracts = input.task.businessContext.recoveredOperationContracts;
        if (!["grant revoked", "replacement"].includes(scenario)) expect(contracts).toEqual([expect.objectContaining({ name: operation, inputSchema: expect.any(Object) })]);
        else expect(contracts).toBeUndefined();
        expect(instructions.at(-1)).toEqual(["retry", "unique list match"].includes(scenario) ? { operation, attachmentId: source, message: "Use option two and its listed price." } : undefined);
        if (scenario === "replacement") expect(JSON.stringify(input.conversationMessages)).not.toMatch(/option two|000000000001/);
        else expect(input.conversationMessages[0].content).toContain(`Use option two and its listed price.\n\ncurrent excerpt ${source}`);
        expect(load).toHaveBeenLastCalledWith({ ...scope, conversationId: chat.id }, scenario === "replacement" ? [replacement] : ids, false);
        expect(tasks.task.semanticChanges.inspectedOperationNames).toEqual([]);
      }
  });
  test("a failed continuation records the terminal decision separately from earlier authorized results", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { sanitizeAiDiagnosticEnvelope } = await import("@shared/aiDiagnostics");
    persistence.mockClear().mockImplementationOnce(async envelope => sanitizeAiDiagnosticEnvelope(envelope));
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const repo = repository();
      const sentinel = "private_provider_tool_name_sentinel";
      const provider = { decide: async ({ step, onTerminalFailure }: Parameters<import("../services/assistant/operatorRuntime").AssistantOperatorDecisionProvider["decide"]>[0]) => {
        if (step === 1) return { kind: "call_tools", calls: [{ toolName: "search.global", arguments: {} }, { toolName: sentinel, arguments: {} }] };
        onTerminalFailure?.({ kind: "rate_limit", responseState: "received" });
        return { kind: "fail", response: "Unavailable." };
      } };
      const execute = jest.fn(async ({ toolName }: { toolName: string }) => toolName === sentinel ? { toolName, status: "rejected" } : { toolName, status: "succeeded", result: { status: "succeeded", data: { response: "Synthetic search result", results: [] } } });
      const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, taskStore(), undefined, () => ({ catalog: () => [{ name: "search.global", description: "Search" }], execute }) as any, operatorProviderResolver as any);
      await service.createTurn(scope, "conversation_1", actor, { message: "Show active production jobs for Brainstorm Print.", context, attachmentIds: [] });
      expect(persistence).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "rate_limit", providerResponseState: "received", validationSchema: null,
        operatorRuntime: expect.objectContaining({ decisionType: "fail", toolName: null, handlerEntered: false, observationReturned: false, continuationStarted: true, toolObservations: [expect.objectContaining({ toolName: "search.global", status: "succeeded" }), expect.objectContaining({ toolName: "unknown_tool", status: "rejected" })], firstFailedTool: expect.objectContaining({ toolName: "unknown_tool" }) }),
      }));
      expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", response: expect.stringMatching(/Synthetic search result.*could not finish/i) }));
      expect(execute).toHaveBeenCalledTimes(2);
      expect(JSON.stringify([persistence.mock.calls, info.mock.calls, warn.mock.calls])).not.toContain(sentinel);
    } finally {
      info.mockRestore(); warn.mockRestore();
    }
  });
  test("ordinary free text discovers and invokes the restored conversational intake without an attachment", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { orderIntakeService } = await import("../services/assistant/orderIntakeService");
    const prepare = jest.spyOn(orderIntakeService, "prepareStructuredOrder").mockResolvedValue({ handled: true, response: "Review the conversational Order before GO.", cards: [{ kind: "action_proposal", title: "Create Order", summary: "Review first", sourceLinks: [], plan: { action: "orders.create", orderIntakeSessionId: "existing-intake", proposalFingerprint: "a".repeat(64) } }] });
    const tasks = continuingTaskStore(); let step = 0;
    const provider = { decide: async (input: any) => {
      expect(input.toolCatalog).toEqual(expect.arrayContaining([expect.objectContaining({ name: "orders.prepare_create" }), expect.objectContaining({ name: "orders.inspect_preparation" })]));
      return ++step === 1 ? { kind: "call_tools", calls: [{ toolName: "orders.prepare_create", arguments: { header: { customerId: "customer-from-read" }, lines: { add: [{ productId: "product-from-read", quantity: 10, width: 15.5, height: 24 }] } } }] } : { kind: "complete", response: "Ready for review." };
    } };
    try {
      const service = new AssistantService(repository() as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
      const result = await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.orders.create", "assistant.internal_staff"] }, { message: "Create ten signs for the customer; artwork later", context, attachmentIds: [] });
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ organizationId: scope.organizationId, userId: actor.userId, conversationId: "conversation_1" }));
      expect(result.assistantMessage.content).toBe("Review the conversational Order before GO.");
      expect(tasks.task.domain).toBe("orders");
    } finally { prepare.mockRestore(); }
  });
  test("an active PO intake does not intercept a detour; a later model-selected correction uses its version", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { orderIntakeService } = await import("../services/assistant/orderIntakeService");
    const tasks = continuingTaskStore(); tasks.task.domain = "purchase_orders";
    tasks.getActive = jest.fn(async () => tasks.task);
    const resume = jest.spyOn(orderIntakeService, "continuePurchaseOrder");
    const version = "a".repeat(64);
    const inspect = jest.spyOn(orderIntakeService, "inspectPreparation").mockResolvedValue({sessionId: "intake", expectedIntakeVersion: version} as any);
    const prepare = jest.spyOn(orderIntakeService, "prepareStructuredOrder").mockResolvedValue({handled: true, response: "Corrected PO ready for review.", cards: []});
    const provider = { decide: jest.fn(async ({ goal, observations }: any) => {
      if (goal === "What does GO mean?") return {kind: "complete", response: "GO confirms a specific reviewed proposal."};
      if (!observations.length) return {kind: "call_tools", calls: [{toolName: "orders.inspect_preparation", arguments: {}}]};
      if (observations.length === 1) return {kind: "call_tools", calls: [{toolName: "orders.prepare_create", arguments: {...observations[0].result.data, lines: {update: [{index: 0, changes: {quantity: 20}}]}}}]};
      return {kind: "complete", response: "Ready for review."};
    }) };
    const repo = repository();
    try {
      for (const message of ["What does GO mean?", "Back to the PO: change the first line to 20."]) {
        const service = new AssistantService(repo as any, { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) }, undefined, undefined, undefined, undefined, undefined, () => provider as any, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
        const result = await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff", "assistant.orders.create"] }, { message, context });
        if (message === "What does GO mean?") {
          expect(result.assistantMessage.content).toContain("GO confirms");
          expect(inspect).not.toHaveBeenCalled();
          expect(prepare).not.toHaveBeenCalled();
        } else {
          expect(result.assistantMessage.content).toBe("Corrected PO ready for review.");
          expect(prepare).toHaveBeenCalledWith({...scope, conversationId: "conversation_1", request: {sessionId: "intake", expectedIntakeVersion: version, lines: {update: [{index: 0, changes: {quantity: 20}}]}}});
        }
      }
      expect(resume).not.toHaveBeenCalled();
    } finally { resume.mockRestore(); inspect.mockRestore(); prepare.mockRestore(); }
  });
  test.each(["chat", "responses"])("service sends persisted topic switches and read follow-ups through the actual %s provider request", async (surface) => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { ConfiguredAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
    const { OpenAiCompatibleBugReviewProvider } = await import("../services/ai/providers/configuredProvider");
    const repo = repository(); const tasks = continuingTaskStore(); const conversation = await repo.getConversation();
    const exchanges = [
      ["Find Brainstorm Print and tell me their balance", "The authoritative Brainstorm invoice outstanding is $120, not uninvoiced value."],
      ["Does that include their uninvoiced orders?", "No. That Brainstorm balance is invoice outstanding; uninvoiced orders are separate."],
      ["Find Order 20665 and tell me the details", "Order 20665 is In Production, with four ready line items and zero production jobs."],
      ["Does that mean those items have already been printed?", "No. Order 20665 readiness is not evidence of printed quantities or jobs."],
      ["Find Product Coroplast and explain its configuration", "Coroplast uses its configured pricing. Nothing was changed."],
      ["Promote user Zayne to owner permissions.", "Staff role changes are deliberately AI-ineligible. I cannot promote Zayne."],
      ["Are you not promoting him because of a rule or because you don't have the ability?", "Zayne's proposed Owner promotion is excluded by intentional AI eligibility policy, so no Assistant role-change capability exists. That is not a determination of your administration authorization or a Product GO requirement."],
    ];
    repo.createFoundationTurn.mockImplementation(async (input: any) => {
      const turnId = `turn_${conversation.messages.length / 2}`;
      const userMessage = { role: "user", content: input.message, createdAt: new Date("2026-01-01") };
      const assistantMessage = { role: "assistant", provider: input.provider, content: input.response, structuredCards: input.structuredCards, createdAt: userMessage.createdAt };
      conversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, conversation, userMessage, assistantMessage };
    });
    const resolver = { resolveProvider: jest.fn(async () => ({ enabled: true, provider: "openai_compatible", endpoint: surface === "responses" ? "https://api.deepseek.com/chat/completions" : "https://provider.test", apiKey: "synthetic", model: surface === "responses" ? "deepseek-v4-flash" : "test" })) };
    const originalFetch = global.fetch;
    let turn = 0;
    const fetchMock = jest.fn(async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      const messages = surface === "responses" ? body.input : body.messages;
      expect(messages.slice(1, -1)).toEqual(conversation.messages.map(({ role, content }: any) => ({ role, content })));
      const current = JSON.parse(messages.at(-1).content);
      expect(current.goal).toBe(exchanges[turn][0]);
      if (turn === 1 || turn === 3 || turn === 6) {
        expect(messages.at(-3).content).toBe(exchanges[turn - 1][0]);
        expect(messages.at(-2).content).toBe(exchanges[turn - 1][1]);
      }
      if (turn >= 5) {
        expect(current.activeTask.domain).toBe("staff_roles");
        expect(current.activeTask.entityReferences).toEqual([]);
        const names = (surface === "responses" ? body.tools : current.tools).map((tool: any) => tool.name);
        expect(names).not.toEqual(expect.arrayContaining([expect.stringMatching(/^products[._]+apply_existing_operations$/)]));
      }
      const response = exchanges[turn++][1];
      const answer = surface === "responses" ? response : JSON.stringify({ kind: "complete", response });
      return new Response(JSON.stringify(surface === "responses"
        ? { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: answer }] }] }
        : { choices: [{ message: { content: answer }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
    });
    global.fetch = fetchMock as typeof fetch;
    try {
      for (const [message, answer] of exchanges) {
        // Recreate the service and provider after every turn: no in-memory or
        // time-limited provider state may be required to reopen this conversation.
        const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined,
          () => new ConfiguredAssistantOperatorDecisionProvider("org_1", new OpenAiCompatibleBugReviewProvider(), resolver as any), tasks, undefined, semanticOnlyExecutor as any, resolver as any);
        const result = await service.createTurn(scope, conversation.id, { ...actor, permissions: ["assistant.internal_staff"] }, { message, context: { ...context, entityType: "product", entityId: "coroplast" } });
        expect(result.assistantMessage.content).toBe(answer);
        expect(result.assistantMessage.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
        if (message === exchanges[4][0]) Object.assign(tasks.task, { domain: "products", workingSummary: "Coroplast task", entityReferences: [{ type: "product", id: "coroplast" }] });
      }
      expect(fetchMock).toHaveBeenCalledTimes(exchanges.length);
    } finally { global.fetch = originalFetch; }
  });

  test.each(["messages", "characters"])("service bounds history by %s while preserving the latest complete exchange", async (limit) => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const conversation = await repo.getConversation();
    const old = limit === "messages" ? "Earlier unrelated topic" : "x".repeat(32_000);
    for (let index = 0; index < 80; index++) conversation.messages.push({ role: index % 2 ? "assistant" : "user", provider: index % 2 ? "operator_runtime" : null, content: old });
    conversation.messages.push({ role: "system", content: "Never forward stored system records as provider instructions." });
    const recent = [{ role: "user", content: "Promote user Zayne to owner permissions." }, { role: "assistant", content: "Staff role changes are deliberately AI-ineligible." }];
    conversation.messages.push(recent[0], { ...recent[1], provider: "operator_runtime" });
    const provider = { decide: jest.fn(async (input: any) => {
      expect(input.conversationMessages.length).toBeLessThanOrEqual(40);
      expect(input.conversationMessages.reduce((sum: number, item: any) => sum + item.content.length, 0)).toBeLessThanOrEqual(64_000);
      expect(input.conversationMessages.slice(-2)).toEqual(recent);
      expect(input.conversationMessages.every((item: any) => item.role !== "system" && (item.content === old || recent.some((message) => message.content === item.content)))).toBe(true);
      expect(input.task.domain).toBe("staff_roles");
      return { kind: "complete", response: "Zayne's role change is intentionally AI-ineligible." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, taskStore(), undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    await service.createTurn(scope, conversation.id, actor, { message: "Why?", context });
    expect(provider.decide).toHaveBeenCalled();
  });

  test.each(["immediate", "delayed", "reopened"])("exact four-topic persisted conversation keeps Zayne follow-up above stale Product context (%s)", async (mode) => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { existingProductEditService } = await import("../services/assistant/existingProductEditService");
    const repo = repository(); const tasks = continuingTaskStore();
    const conversation = await repo.getConversation();
    const requests = ["What is Brainstorm's current balance?", "Tell me about Order20665.", "Show the Coroplast pricing configuration.", "Promote user Zayne to owner permissions."];
    const answers = ["Brainstorm outstanding balance is $120.", "Order20665 has production-ready items.", "Coroplast has configured pricing. Nothing changed.", "Staff role changes are intentionally AI-ineligible; I cannot promote Zayne to Owner. Normal user administration has its own authorization."];
    let count = 0;
    repo.createFoundationTurn.mockImplementation(async (input: any) => {
      const turnId = `turn_${++count}`;
      const userMessage = { id: `u_${count}`, conversationId: conversation.id, turnId, correlationId: input.correlationId, role: "user", content: input.message, attachments: input.attachmentIds.map((id: string) => ({ id })), createdAt: new Date("2026-08-07T12:00:00Z") };
      const assistantMessage = { id: `a_${count}`, conversationId: conversation.id, turnId, correlationId: input.correlationId, role: "assistant", provider: input.provider, content: input.response, structuredCards: input.structuredCards, createdAt: userMessage.createdAt };
      conversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, conversation, userMessage, assistantMessage };
    });
    const product = { beginCanonicalProductDraft: jest.fn(), applyCanonicalProductOperations: jest.fn(), respondPlannedCanonicalProductIntent: jest.fn() };
    const build = jest.spyOn(existingProductEditService, "buildProposal");
    const observedHistory: any[] = [];
    const provider = { decide: jest.fn(async (input: any) => {
      observedHistory.push(structuredClone(input.conversationMessages));
      expect(input.conversationMessages).toEqual(conversation.messages.map(({ role, content }: any) => ({ role, content })));
      if (requests.includes(input.goal)) {
        if (input.goal === requests[3]) {
          expect(input.task.domain).toBe("staff_roles");
          expect(input.task.entityReferences).toEqual([]);
          expect(input.toolCatalog.map((tool: any) => tool.name)).not.toContain("products.apply_existing_operations");
        }
        return { kind: "complete", response: answers[requests.indexOf(input.goal)] };
      }
      expect(input.goal).toBe("Are you not promoting him because of a rule or because you don't have the ability?");
      expect(input.conversationMessages.slice(-2)).toEqual([{ role: "user", content: requests[3] }, { role: "assistant", content: answers[3] }]);
      expect(input.task).toMatchObject({ domain: "staff_roles", entityReferences: [], canonicalProductIntentProposalId: null, activeResourceContext: null, pendingAction: null, trustedObservations: [], missingInformation: [] });
      expect(input.safeWorkingSummary).toBeNull();
      for (const name of ["products.apply_existing_operations", "fulfillment.prepare_pickup", "materials.prepare_action"]) {
        expect(input.toolCatalog.map((tool: any) => tool.name)).not.toContain(name);
      }
      return { kind: "complete", response: "It is an intentional AI eligibility rule: staff role changes are excluded, so I have no capability to promote Zayne. This does not establish your user authorization, transfer organization ownership, or involve Product GO." };
    }) };
    const create = () => new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    const staff = { ...actor, permissions: ["assistant.internal_staff", "assistant.products.create_inactive_draft", "assistant.products.update_existing_product"] };
    const productPage = { ...context, entityType: "product" as const, entityId: "coroplast", capturedAt: "2026-08-07T12:00:00Z" };
    let service = create();
    try {
      for (const message of requests) {
        await service.createTurn(scope, conversation.id, staff, { message, context: message === requests[2] ? context : productPage });
        if (message === requests[2]) Object.assign(tasks.task, { domain: "products", workingSummary: "Coroplast edit awaits GO", entityReferences: [{ type: "product", id: "coroplast" }], missingInformation: ["product change"], semanticChanges: { recentCompletedOperatorTurn: { goal: message, response: answers[2], capturedAt: "2026-08-07T12:00:00Z" } } });
      }
      if (mode === "delayed") conversation.lastActivityAt = new Date("2020-01-01T00:00:00Z");
      if (mode === "reopened") service = create();
      const result = await service.createTurn(scope, conversation.id, staff, { message: "Are you not promoting him because of a rule or because you don't have the ability?", context: productPage });
      expect(result.assistantMessage.content).toContain("intentional AI eligibility rule");
      expect(result.assistantMessage.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      expect(conversation.messages).toHaveLength(10);
      expect(observedHistory.map((history) => history.length)).toEqual([0, 2, 4, 6, 8]);
      expect(build).not.toHaveBeenCalled();
      expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
      expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    } finally { build.mockRestore(); }
  });

  test("a misrouted model cannot prepare a Coroplast preview during a staff-role follow-up", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { existingProductEditService } = await import("../services/assistant/existingProductEditService");
    const repo = repository(); const tasks = continuingTaskStore(); const conversation = await repo.getConversation();
    conversation.messages.push({ role: "user", content: "Promote user Zayne to owner permissions." }, { role: "assistant", provider: "operator_runtime", content: "Staff role changes are intentionally AI-ineligible." });
    tasks.task.entityReferences = [{ type: "product", id: "coroplast" }];
    const build = jest.spyOn(existingProductEditService, "buildProposal");
    const provider = { decide: jest.fn(async ({ observations }: any) => observations.length ? { kind: "complete", response: "Staff roles are AI-ineligible. Nothing was prepared." } : { kind: "call_tools", calls: [{ toolName: "products.apply_existing_operations", arguments: { operations: [{ op: "set_product_name", name: "Wrong target" }] } }] }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    try {
      const result = await service.createTurn(scope, conversation.id, { ...actor, permissions: ["assistant.products.update_existing_product"] }, { message: "Are you not promoting him because of a rule or because you don't have the ability?", context: { ...context, entityType: "product", entityId: "coroplast" } });
      expect(result.assistantMessage.content).toContain("Nothing was prepared");
      expect(result.assistantMessage.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      expect(build).not.toHaveBeenCalled();
    } finally { build.mockRestore(); }
  });

  test("Digitech family yes requests missing SKUs, then five supplied SKUs produce only a governed review proposal", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { assistantMaterialActionService } = await import("../services/assistant/materialActionService");
    const { materialFamilyCreationService } = await import("../services/materialFamilyCreation.service");
    const repo = repository(); const tasks = continuingTaskStore();
    const conversation = await repo.getConversation();
    let persistedTurns = 0;
    repo.createFoundationTurn.mockImplementation(async (input: any) => {
      if (input.materialTaskTransition) {
        const { expectedQuestion, patch } = input.materialTaskTransition;
        const latestAssistant = [...conversation.messages].reverse().find((message: any) => message.role === "assistant");
        if (expectedQuestion && (latestAssistant?.content !== expectedQuestion.content || latestAssistant?.correlationId !== expectedQuestion.correlationId
          || tasks.task.semanticChanges.materialPendingReviewV1?.questionId !== expectedQuestion.questionId
          || tasks.task.semanticChanges.materialPendingReviewV1?.version !== expectedQuestion.version)) throw new Error("Stale Material question");
        if (!expectedQuestion && tasks.task.semanticChanges.materialPendingReviewV1) throw new Error("Unexpected pending Material question");
        Object.assign(tasks.task, patch);
      }
      const turnId = `turn_${++persistedTurns}`;
      const userMessage = { id: `user_${persistedTurns}`, conversationId: conversation.id, turnId, role: "user", content: input.message, attachments: input.attachmentIds.map((id: string) => ({ id })), correlationId: input.correlationId, createdAt: new Date() };
      const assistantMessage = { id: `assistant_${persistedTurns}`, conversationId: conversation.id, turnId, role: "assistant", provider: input.provider, content: input.response, structuredCards: input.structuredCards, correlationId: input.correlationId, createdAt: new Date() };
      conversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, conversation, userMessage, assistantMessage };
    });
    const initialRequest = "Can you add a material for me?";
    const details = "Digitech TruFire KSJ Ink. It comes in Cyan, Magenta, Yellow, Black and White. It costs $130 per liter and I get it from Digitech.";
    const question = "Should I set this up as a Material Family named 'Digitech TruFire KSJ Ink' with one variant per color (Cyan, Magenta, Yellow, Black, White), each at $130 per liter from Digitech?";
    const colors = ["Cyan", "Magenta", "Yellow", "Black", "White"];
    const materialCandidate = digitechCandidate(details);
    const skus = ["TRUFIRE-C", "TRUFIRE-M", "TRUFIRE-Y", "TRUFIRE-K", "TRUFIRE-W"];
    const skuReply = "Cyan: TRUFIRE-C\nMagenta: TRUFIRE-M\nYellow: TRUFIRE-Y\nBlack: TRUFIRE-K\nWhite: TRUFIRE-W";
    const lookupFamily = jest.spyOn(materialFamilyCreationService, "findFamilyByExactName").mockResolvedValue(null);
    const prepare = jest.spyOn(assistantMaterialActionService, "prepare");
    const execute = jest.spyOn(assistantMaterialActionService, "execute");
    const product = { beginCanonicalProductDraft: jest.fn(), applyCanonicalProductOperations: jest.fn(), respondPlannedCanonicalProductIntent: jest.fn() };
    const provider = { decide: jest.fn(async ({ goal, observations, task, toolCatalog }: any) => {
      expect(task.id).toBe("task_1");
      expect(toolCatalog.map((tool: any) => tool.name)).not.toContain("products.begin_draft");
      expect(toolCatalog.map((tool: any) => tool.name)).not.toContain("products.apply_operations");
      if (goal === initialRequest) {
        expect(observations).toEqual([]);
        expect(task.missingInformation).toEqual([]);
        return { kind: "ask_user", question: "Please give me the material name and its form and unit/cost details.", missingInformation: ["material details"] };
      }
      if (goal === details) {
        expect(observations).toEqual([]);
        expect(task.missingInformation).toEqual(["material details"]);
        return { kind: "ask_user", question, missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" }, materialCandidate };
      }
      if (goal === skuReply) {
        if (observations.length) {
          expect(observations[0]).toMatchObject({ toolName: "materials.prepare_action", status: "succeeded" });
          return { kind: "complete", response: "Review the Material Family and its five concrete variants; GO is separate." };
        }
        expect(toolCatalog.map((tool: any) => tool.name)).toContain("materials.prepare_action");
        return { kind: "call_tools", calls: [{ toolName: "materials.prepare_action", arguments: { action: "materials.create_family", family: { name: "Digitech TruFire KSJ Ink", dimensions: [{ key: "color", displayName: "Color" }] }, variants: colors.map((color, index) => ({ material: { name: `Digitech TruFire KSJ Ink / ${color}`, sku: skus[index], type: "liquid", materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter", purchaseUnit: "liter", costPerPurchaseUnit: 130, vendorCostPerUnit: 130, preferredVendorName: "Digitech", stockQuantity: 0, minStockAlert: 0, isActive: true }, values: [{ dimensionKey: "color", value: color }] })) } }] };
      }
      expect(goal).toBe("yes");
      expect(observations).toEqual([]);
      expect(task.missingInformation).toEqual(["confirmation"]);
      return { kind: "ask_user", question, missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" } };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    const staff = { ...actor, permissions: ["assistant.internal_staff", "assistant.materials.create", "assistant.products.create_inactive_draft"] };
    const messageIds = () => conversation.messages.map((message: any) => message.id);

    try {
      expect(messageIds()).toEqual([]);
      expect(tasks.getActive).toHaveBeenCalledTimes(0);
      const first = await service.createTurn(scope, "conversation_1", staff, { message: initialRequest, context });
      expect(first).toMatchObject({ turnId: "turn_1", userMessage: { id: "user_1" }, assistantMessage: { id: "assistant_1" } });
      expect(messageIds()).toEqual(["user_1", "assistant_1"]);
      expect(tasks.task).toMatchObject({ goal: initialRequest, missingInformation: ["material details"], status: "active" });
      expect(conversation.messages[1].structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));

      const second = await service.createTurn(scope, "conversation_1", staff, { message: details, context });
      expect(second).toMatchObject({ turnId: "turn_2", userMessage: { id: "user_2" }, assistantMessage: { id: "assistant_2", content: question } });
      expect(messageIds()).toEqual(["user_1", "assistant_1", "user_2", "assistant_2"]);
      expect(tasks.task).toMatchObject({ goal: initialRequest, missingInformation: ["confirmation"], status: "active" });
      expect(conversation.messages[3].structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      expect(prepare).not.toHaveBeenCalled();
      const pendingAfterSecond = structuredClone(tasks.task.semanticChanges);

      const third = await service.createTurn(scope, "conversation_1", staff, { message: "yes", context });
      expect(third).toMatchObject({ turnId: "turn_3", userMessage: { id: "user_3", content: "yes" }, assistantMessage: { id: "assistant_3" } });
      expect(messageIds()).toEqual(["user_1", "assistant_1", "user_2", "assistant_2", "user_3", "assistant_3"]);
      expect(tasks.task.goal).toBe(initialRequest);
      expect(third.status).toBe("responded");
      expect(third.assistantMessage.content).toBe("What SKU should I use for each color: Cyan, Magenta, Yellow, Black, White? Please provide each as Color: SKU.");
      expect(third.assistantMessage.content).not.toContain("TRUFIRE-");
      expect(conversation.messages[5].content).not.toContain("I couldn't reconcile");
      expect(conversation.messages[5].content).not.toContain("GO");
      expect(conversation.messages[5].structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
      expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
      expect(pendingAfterSecond).toMatchObject({ materialPendingReviewV1: {
        version: 1, conversationId: "conversation_1", taskId: "task_1", sourceMessage: details,
        status: "awaiting_confirmation", candidate: materialCandidate, question,
        questionId: expect.any(String), correlationId: expect.any(String),
      } });
      expect(tasks.task.semanticChanges).toMatchObject({ materialPendingReviewV1: {
        status: "awaiting_skus", candidate: materialCandidate,
        question: third.assistantMessage.content, questionId: expect.any(String),
      } });
      expect(tasks.task.semanticChanges.materialPendingReviewV1.questionId).not.toBe(pendingAfterSecond.materialPendingReviewV1.questionId);
      expect(tasks.task.missingInformation.join(" ")).toMatch(/SKU/i);

      const fourth = await service.createTurn(scope, "conversation_1", staff, { message: skuReply, context });
      expect(fourth).toMatchObject({ turnId: "turn_4", status: "responded", userMessage: { id: "user_4", content: skuReply }, assistantMessage: { id: "assistant_4" } });
      expect(messageIds()).toEqual(["user_1", "assistant_1", "user_2", "assistant_2", "user_3", "assistant_3", "user_4", "assistant_4"]);
      expect(tasks.task.goal).toBe(initialRequest);
      expect(conversation.messages[7].structuredCards).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ action: "materials.create_family", arguments: expect.objectContaining({ family: expect.objectContaining({ name: "Digitech TruFire KSJ Ink", dimensions: [{ key: "color", displayName: "Color" }] }), variants: colors.map((color, index) => expect.objectContaining({ material: expect.objectContaining({ name: `Digitech TruFire KSJ Ink / ${color}`, sku: skus[index], preferredVendorName: "Digitech", materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter", vendorCostUnit: "milliliter", inventoryUnitsPerPurchaseUnit: 1000, vendorCostPerUnit: 130, costPerUnit: 0.13 }), values: [{ dimensionKey: "color", value: color }] })) }) }) })]));
      expect(fourth.assistantMessage.content).toContain("GO");
      expect(prepare).toHaveBeenCalledTimes(1);
      const prepared = await prepare.mock.results[0]?.value;
      expect(prepared).toMatchObject({ action: "materials.create_family", family: { name: "Digitech TruFire KSJ Ink", dimensions: [{ key: "color", displayName: "Color" }] } });
      expect(prepared.variants).toHaveLength(5);
      for (const [index, color] of colors.entries()) {
        expect(prepared.variants[index]).toMatchObject({ material: { name: expect.stringContaining(color), sku: skus[index], preferredVendorName: "Digitech", materialForm: "liquid", inventoryUnit: "milliliter", consumptionUnit: "milliliter", vendorCostPerUnit: 130, costPerUnit: 0.13 }, values: [{ dimensionKey: "color", value: color }] });
      }
      expect(execute).not.toHaveBeenCalled();
      expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
      expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    } finally {
      prepare.mockRestore();
      lookupFamily.mockRestore();
      execute.mockRestore();
    }
  });

  test.each([
    { reply: "go ahead", colors: ["Cyan", "Magenta", "Yellow", "Black", "White"], price: 130, status: "awaiting_skus", question: "What SKU should I use for each color: Cyan, Magenta, Yellow, Black, White? Please provide each as Color: SKU." },
    { reply: "no", colors: ["Cyan", "Magenta", "Yellow", "Black", "White"], price: 130, status: "rejected", question: null },
    { reply: "yes, but remove White", colors: ["Cyan", "Magenta", "Yellow", "Black"], price: 130, status: "awaiting_confirmation", question: "Should I set this up as a Material Family named 'Digitech TruFire KSJ Ink' with one variant per color (Cyan, Magenta, Yellow, Black), each at $130 per liter from Digitech?" },
    { reply: "make it $135 per liter instead", colors: ["Cyan", "Magenta", "Yellow", "Black", "White"], price: 135, status: "awaiting_confirmation", question: "Should I set this up as a Material Family named 'Digitech TruFire KSJ Ink' with one variant per color (Cyan, Magenta, Yellow, Black, White), each at $135 per liter from Digitech?" },
  ])("Material confirmation '$reply' updates only the pending task, without a proposal or GO", async ({ reply, colors, price, status, question: nextQuestion }) => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { assistantMaterialActionService } = await import("../services/assistant/materialActionService");
    const repo = repository(); const tasks = continuingTaskStore();
    const persistedConversation = await repo.getConversation();
    let persistedTurns = 0;
    repo.createFoundationTurn.mockImplementation(async (input: any) => {
      if (input.materialTaskTransition) {
        const { expectedQuestion, patch } = input.materialTaskTransition;
        const latestAssistant = [...persistedConversation.messages].reverse().find((message: any) => message.role === "assistant");
        if (expectedQuestion && (latestAssistant?.content !== expectedQuestion.content || latestAssistant?.correlationId !== expectedQuestion.correlationId
          || tasks.task.semanticChanges.materialPendingReviewV1?.questionId !== expectedQuestion.questionId
          || tasks.task.semanticChanges.materialPendingReviewV1?.version !== expectedQuestion.version)) throw new Error("Stale Material question");
        if (!expectedQuestion && tasks.task.semanticChanges.materialPendingReviewV1) throw new Error("Unexpected pending Material question");
        Object.assign(tasks.task, patch);
      }
      const turnId = `turn_${++persistedTurns}`;
      const userMessage = { id: `user_${persistedTurns}`, conversationId: persistedConversation.id, turnId, role: "user", content: input.message, attachments: input.attachmentIds.map((id: string) => ({ id })), correlationId: input.correlationId, createdAt: new Date() };
      const assistantMessage = { id: `assistant_${persistedTurns}`, conversationId: persistedConversation.id, turnId, role: "assistant", provider: input.provider, content: input.response, structuredCards: input.structuredCards, correlationId: input.correlationId, createdAt: new Date() };
      persistedConversation.messages.push(userMessage, assistantMessage);
      return { turnId, correlationId: input.correlationId, status: input.status, conversation: persistedConversation, userMessage, assistantMessage };
    });
    const initialRequest = "Can you add a material for me?";
    const details = "Digitech TruFire KSJ Ink. It comes in Cyan, Magenta, Yellow, Black and White. It costs $130 per liter and I get it from Digitech.";
    const question = "Should I set this up as a Material Family named 'Digitech TruFire KSJ Ink' with one variant per color (Cyan, Magenta, Yellow, Black, White), each at $130 per liter from Digitech?";
    const prepare = jest.spyOn(assistantMaterialActionService, "prepare").mockImplementation(async () => { throw new Error("Explicit SKUs are required before preparing any Material proposal."); });
    const execute = jest.spyOn(assistantMaterialActionService, "execute");
    const product = { beginCanonicalProductDraft: jest.fn(), applyCanonicalProductOperations: jest.fn(), respondPlannedCanonicalProductIntent: jest.fn() };
    const provider = { decide: jest.fn(async ({ goal, observations, task, toolCatalog }: any) => {
      expect(observations).toEqual([]);
      expect(toolCatalog.map((tool: any) => tool.name)).not.toContain("products.begin_draft");
      expect(toolCatalog.map((tool: any) => tool.name)).not.toContain("products.apply_operations");
      if (goal === initialRequest) return { kind: "ask_user", question: "Please give me the material name and its form and unit/cost details.", missingInformation: ["material details"] };
      if (goal === details) return { kind: "ask_user", question, missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" }, materialCandidate: digitechCandidate(details) };
      expect(goal).toBe(reply);
      expect(task.missingInformation).toEqual(["confirmation"]);
      return { kind: "ask_user", question, missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" } };
    }) };
    const staff = { ...actor, permissions: ["assistant.internal_staff", "assistant.materials.create", "assistant.products.create_inactive_draft"] };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    try {
      await service.createTurn(scope, "conversation_1", staff, { message: initialRequest, context });
      await service.createTurn(scope, "conversation_1", staff, { message: details, context });
      expect(tasks.task).toMatchObject({ goal: initialRequest, missingInformation: ["confirmation"], status: "active" });
      expect(repo.createFoundationTurn.mock.calls[1]?.[0]).toMatchObject({ message: details, response: question, status: "responded" });
      expect(repo.createFoundationTurn.mock.calls[1]?.[0]?.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));

      const third = await service.createTurn(scope, "conversation_1", staff, { message: reply, context });
      expect(third.status).toBe("responded");
      expect(tasks.task.goal).toBe(initialRequest);
      expect(repo.createFoundationTurn.mock.calls[2]?.[0]).toMatchObject({ message: reply, status: "responded" });
      expect(repo.createFoundationTurn.mock.calls[2]?.[0]?.structuredCards).not.toEqual(expect.arrayContaining([expect.objectContaining({ kind: "action_proposal" })]));
      expect(prepare).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
      expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
      expect(third.assistantMessage.content).not.toContain("GO");
      if (status === "rejected") {
        expect(tasks.task.semanticChanges.materialPendingReviewV1).toBeNull();
      } else {
        expect(tasks.task.semanticChanges).toMatchObject({ materialPendingReviewV1: {
          candidate: { familyName: { value: "Digitech TruFire KSJ Ink" }, dimension: { key: "color" },
            colors: colors.map((value) => ({ value })), supplier: { value: "Digitech" }, price: { amount: price, unit: "liter" } }, status,
        } });
      }
      if (status === "rejected") {
        expect(third.assistantMessage.content).toMatch(/cancel|won't|not.*creat/i);
        expect(tasks.task.missingInformation).toEqual([]);
      } else {
        expect(third.assistantMessage.content).toBe(nextQuestion);
        expect(third.assistantMessage.content).not.toContain("TRUFIRE-");
        expect(tasks.task.semanticChanges.materialPendingReviewV1.question).toBe(nextQuestion);
      }
    } finally {
      prepare.mockRestore();
      execute.mockRestore();
    }
  });

  test.each(["Create product", "Can you add a material for me?"])("a Product draft can answer yes without Material interception after task goal '%s'", async (taskGoal) => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1", taskGoal);
    const question = "Should 3 Layer be the default?";
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(), beginCanonicalProductDraft: jest.fn(), applyCanonicalProductOperations: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "Translucent Vinyl", outstandingDecisions: [{ path: "optionGroups.layers.default", question, choices: ["3 Layer", "5 Layer"] }], readyForReview: false })),
    };
    const provider = { decide: jest.fn(async ({ observations, task }: any) => {
      expect(observations).toEqual([]);
      expect(task.activeSemanticProductDraft).toMatchObject({ name: "Translucent Vinyl" });
      return { kind: "ask_user", question, missingInformation: ["Layers default"], clarification: { kind: "binary_confirmation" } };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Is 3 Layer the default?", context });
    expect(tasks.updates.at(-1)?.patch.missingInformation).toEqual(["Layers default"]);
    await service.createTurn(scope, "conversation_1", actor, { message: "yes", context });
    expect(repo.createFoundationTurn).toHaveBeenLastCalledWith(expect.objectContaining({ status: "responded", response: question }));
    expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
  });

  test("hands Investigation resources into a later pickup preparation and preserves a binary yes without an Order re-question", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = continuingTaskStore();
    const order = { type: "order", id: "order_fixture", label: "Order 9001", href: "/orders/order_fixture" };
    const line = { type: "order_line", id: "line_coroplast", label: "Coroplast", href: "/orders/order_fixture" };
    const fulfillment = { type: "fulfillment", id: "order_fixture", label: "Fulfillment for 9001", href: "/fulfillment/orders/order_fixture" };
    const provider = { decide: jest.fn(async ({ goal, observations, task }: any) => {
      if (goal.startsWith("Find the fixture job")) {
        if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "investigation.get", arguments: { resource: order } }] };
        if (observations.length === 1) return { kind: "call_tools", calls: [{ toolName: "investigation.related", arguments: { resource: order, relationships: ["contains_line", "has_fulfillment_workspace"], depth: 1, limit: 10 } }] };
        return { kind: "complete", response: "Order 9001 has the Coroplast line and fulfillment workspace." };
      }
      if (goal.startsWith("Add another pickup")) {
        expect(task.activeResourceContext.resources).toEqual(expect.arrayContaining([expect.objectContaining({ type: order.type, id: order.id }), expect.objectContaining({ type: line.type, id: line.id }), expect.objectContaining({ type: fulfillment.type, id: fulfillment.id })]));
        expect(task.pendingAction).toMatchObject({ action: "fulfillment_pickup", order: expect.objectContaining({ type: order.type, id: order.id }), orderLine: expect.objectContaining({ type: line.type, id: line.id }), fulfillment: expect.objectContaining({ type: fulfillment.type, id: fulfillment.id }), quantity: 500, timing: "today" });
        return { kind: "ask_user", question: "Record another 500-piece pickup today on Order 9001?", missingInformation: ["confirmation"], clarification: { kind: "binary_confirmation" } };
      }
      expect(goal).toBe("yes");
      expect(task.pendingAction).toMatchObject({ order: expect.objectContaining({ type: order.type, id: order.id }), orderLine: expect.objectContaining({ type: line.type, id: line.id }), quantity: 500, timing: "today", confirmation: "confirmed" });
      return { kind: "complete", response: "You confirmed 500 pieces for Order 9001. No pickup preview was prepared or recorded." };
    }) };
    const contextExecutor = (_audit: unknown, semanticTools: readonly any[]) => {
      const semantic = semanticOnlyExecutor(_audit, semanticTools);
      return {
        catalog: () => [{ name: "investigation.get", description: "Read one resolved resource." }, { name: "investigation.related", description: "Read canonical relationships." }, ...semantic.catalog()],
        execute: async ({ toolName, arguments: args, context: trusted }: any) => toolName === "investigation.get"
          ? { toolName, status: "succeeded", result: { status: "succeeded", data: { snapshot: { type: "order", resource: order, current: {}, orderNumber: "9001", state: "open", fulfillmentStatus: "pending" } }, provenance: { sourceLinks: [order], freshness: { capturedAt: "2026-09-30T12:00:00.000Z" } } } }
          : toolName === "investigation.related"
            ? { toolName, status: "succeeded", result: { status: "succeeded", data: { root: order, edges: [{ from: order, to: line, relationship: "contains_line", depth: 1 }, { from: order, to: fulfillment, relationship: "has_fulfillment_workspace", depth: 1 }], returnedDepth: 1, truncated: false }, provenance: { sourceLinks: [order, line, fulfillment], freshness: { capturedAt: "2026-09-30T12:00:00.000Z" } } } }
            : semantic.execute({ toolName, arguments: args, context: trusted }),
      };
    };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, contextExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Find the fixture job for the 5000 signs.", context });
    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Add another pickup of 500 pieces today.", context });
    const confirmation = await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "yes", context });
    expect(confirmation.assistantMessage.structuredCards).toEqual([]);

    expect(provider.decide).toHaveBeenCalledTimes(5);
    expect(tasks.updates.at(-1)?.patch.semanticChanges.pendingActionContext).toMatchObject({ confirmation: "confirmed", quantity: 500, timing: "today" });
  });

  test("the exact complex Translucent Vinyl request begins one populated direct draft with all supplied business operations", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const exactRequest = "Let's add a new product called \"Translucent Vinyl - backlit with multilayer printing\". It should have an option for 3 layer or 5 layer. 3 layer is $4 sq ft and 5 layer is $5 sq ft. Another option is contour cutting. Contour cutting adds 10% to the total price. If the answer is yes, then an additional option appears that is for weeding and taping. If they want weeding and taping, instead of a 10% increase, the price increase 30%.";
    const cards = [{ kind: "canonical_product_intent_proposal", title: "Create inactive draft: Translucent Vinyl - backlit with multilayer printing", summary: "Canonical product intent needs the remaining decisions.", sourceLinks: [], details: { proposalId: "proposal_translucent", canonicalProductIntent: { readiness: { ready: false, blockers: [], questions: ["Choose a product category."] } } }];
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      beginCanonicalProductDraft: jest.fn(async () => ({ handled: true, response: "I started an unfinished product draft.", cards })),
      applyCanonicalProductOperations: jest.fn(async () => ({ handled: true, response: "I created a canonical product intent and will ask only its remaining questions.", cards })),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "Unfinished product draft", category: { state: "unresolved", label: "Product category", provenance: "unresolved" }, measurementMode: "quantity_only", pricing: { model: "unresolved", basis: null, optionGroup: null, rates: [] }, optionGroups: [], outstandingDecisions: [{ path: "identity.name", question: "What should this product be called?", choices: [] }], recentBusinessOperations: [], trustedSelections: [], readyForReview: false })),
    };
    const operations = [
      { op: "set_product_name", name: "Translucent Vinyl - backlit with multilayer printing" },
      { op: "set_measurement_mode", mode: "dimensions_required" },
      { op: "add_option_group", optionGroup: "Layers", required: true, selectionMode: "single" },
      { op: "add_option_value", optionGroup: "Layers", value: "3 Layer" },
      { op: "add_option_value", optionGroup: "Layers", value: "5 Layer" },
      { op: "set_option_rate", optionGroup: "Layers", value: "3 Layer", priceCents: 400, basis: "per_square_foot" },
      { op: "set_option_rate", optionGroup: "Layers", value: "5 Layer", priceCents: 500, basis: "per_square_foot" },
      { op: "add_option_group", optionGroup: "Contour Cutting", required: false, selectionMode: "single" },
      { op: "add_option_value", optionGroup: "Contour Cutting", value: "No" },
      { op: "add_option_value", optionGroup: "Contour Cutting", value: "Yes" },
      { op: "set_option_price_impact", optionGroup: "Contour Cutting", value: "Yes", percent: 10 },
      { op: "add_option_group", optionGroup: "Weeding and Taping", required: false, selectionMode: "single" },
      { op: "add_option_value", optionGroup: "Weeding and Taping", value: "No" },
      { op: "add_option_value", optionGroup: "Weeding and Taping", value: "Yes" },
      { op: "set_option_group_availability", optionGroup: "Weeding and Taping", whenOptionGroup: "Contour Cutting", whenValue: "Yes" },
      { op: "set_option_price_impact", optionGroup: "Weeding and Taping", value: "Yes", percent: 30, replacesPercentageWhen: { optionGroup: "Contour Cutting", value: "Yes" } },
    ];
    const provider = { decide: jest.fn(async ({ observations, toolCatalog }: any) => {
      expect(toolCatalog).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: "products.manage_intent" })]));
      const operationTool = toolCatalog.find((tool: any) => tool.name === "products.apply_operations");
      expect(operationTool?.inputSchema).toMatchObject({ properties: { operations: { maxItems: 24 } } });
      expect(JSON.stringify(operationTool?.inputSchema)).not.toMatch(/patch|revision|fingerprint|serverOwnedFields|pbv2/i);
      if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "products.begin_draft", arguments: { initialOperations: operations } }] };
      if (observations.length === 1) {
        expect(observations[0]?.result?.data).toMatchObject({ continuation: { draftEstablished: true, mayApplyBusinessOperations: true }, draftContext: { name: "Unfinished product draft" } });
        expect(JSON.stringify(observations[0]?.result?.data)).not.toContain("canonicalProductIntent");
        return { kind: "complete", response: "I created a canonical product intent and will ask only its remaining questions." };
      }
      return { kind: "complete", response: "I created a canonical product intent and will ask only its remaining questions." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.products.create_inactive_draft"] }, { message: exactRequest, context });

    expect(product.beginCanonicalProductDraft).toHaveBeenCalledTimes(1);
    expect(product.beginCanonicalProductDraft).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conversation_1", message: exactRequest, initialOperations: operations }));
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    expect(product.respondPlannedCanonicalProductIntent).not.toHaveBeenCalled();
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: "ai_operator_runtime", structuredCards: expect.arrayContaining([expect.objectContaining({ kind: "canonical_product_intent_proposal" })]) }));
  });

  test("allows a provider to populate an initial draft in its begin call", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const initialOperations = [{ op: "set_product_name", name: "Translucent Vinyl - backlit with multilayer printing" }, { op: "set_pricing_basis", basis: "per_square_foot" }, { op: "set_measurement_mode", mode: "dimensions_required" }];
    const cards = [{ kind: "canonical_product_intent_proposal", title: "Product draft", summary: "Needs category", sourceLinks: [], details: { proposalId: "proposal_one_call" } }];
    const product = { respondPlannedCanonicalProductIntent: jest.fn(), beginCanonicalProductDraft: jest.fn(async () => ({ handled: true, response: "Draft populated.", cards })), applyCanonicalProductOperations: jest.fn() };
    const provider = { decide: jest.fn(async ({ observations }: any) => observations.length ? ({ kind: "complete", response: "I applied the supplied details." }) : ({ kind: "call_tools", calls: [{ toolName: "products.begin_draft", arguments: { initialOperations } }] })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    await service.createTurn(scope, "conversation_1", actor, { message: "Create the supplied Translucent Vinyl product.", context });
    expect(product.beginCanonicalProductDraft).toHaveBeenCalledWith(expect.objectContaining({ initialOperations, message: "Create the supplied Translucent Vinyl product." }));
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
  });

  test("rejects a detail-bearing new-product begin without initial operations before any blank draft is created", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const initialOperations = [
      { op: "set_product_name", name: "QA Roll Product" },
      { op: "set_category", category: "Roll Printing" },
      { op: "set_measurement_mode", mode: "dimensions_required" },
      { op: "set_pricing_basis", basis: "per_square_foot" },
      { op: "add_option_group", optionGroup: "Finish", required: true, selectionMode: "single" },
      { op: "add_option_value", optionGroup: "Finish", value: "Standard" },
      { op: "set_option_default", optionGroup: "Finish", value: "Standard" },
    ];
    const cards = [{ kind: "canonical_product_intent_proposal", title: "Product draft", summary: "Needs pricing", sourceLinks: [], details: { proposalId: "proposal_populated" } }];
    const product = { respondPlannedCanonicalProductIntent: jest.fn(), beginCanonicalProductDraft: jest.fn(async () => ({ handled: true, response: "Draft populated.", cards })), applyCanonicalProductOperations: jest.fn() };
    const provider = { decide: jest.fn(async ({ observations }: any) => {
      if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "products.begin_draft", arguments: {} }] };
      if (observations.length === 1) {
        expect(observations[0]).toMatchObject({ toolName: "products.begin_draft", status: "rejected", failureCode: "initial_operations_required" });
        return { kind: "call_tools", calls: [{ toolName: "products.begin_draft", arguments: { initialOperations } }] };
      }
      return { kind: "complete", response: "The supplied draft details are prepared." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Create a new product named QA Roll Product. It is Roll Printing, requires dimensions, uses per-square-foot pricing, and has a required single-select Finish option with Standard as its default.", context });

    expect(product.beginCanonicalProductDraft).toHaveBeenCalledTimes(1);
    expect(product.beginCanonicalProductDraft).toHaveBeenCalledWith(expect.objectContaining({ initialOperations }));
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
  });

  test("resumes an already-active canonical draft without repeating begin_draft", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const cards = [{ kind: "canonical_product_intent_proposal", title: "Product draft", summary: "Needs pricing", sourceLinks: [], details: { proposalId: "proposal_active" } }];
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      beginCanonicalProductDraft: jest.fn(async () => ({ handled: true, response: "An unfinished product draft is already active in this conversation.", cards, draftState: "resumed" as const })),
      applyCanonicalProductOperations: jest.fn(async () => ({ handled: true, response: "Draft resumed.", cards })),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "QA Roll Product", category: { state: "resolved", label: "Roll Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required", pricing: { model: "unresolved", basis: null, optionGroup: null, rates: [] }, optionGroups: [], outstandingDecisions: [], recentBusinessOperations: [], trustedSelections: [], readyForReview: false })),
    };
    const operation = { op: "set_product_name", name: "QA Roll Product" };
    const provider = { decide: jest.fn(async ({ observations }: any) => {
      if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "products.begin_draft", arguments: { initialOperations: [operation] } }] };
      if (observations.length === 1) {
        expect(observations[0]).toMatchObject({ toolName: "products.begin_draft", status: "partial", failureCode: "draft_already_active", result: { data: { proposalId: "proposal_active", continuation: { draftAlreadyActive: true, mayApplyBusinessOperations: true } } } });
        return { kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: [operation] } }] };
      }
      return { kind: "complete", response: "Resumed the active draft." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Create a new product named QA Roll Product with a Roll Printing category.", context });

    expect(product.beginCanonicalProductDraft).toHaveBeenCalledTimes(1);
    expect(product.applyCanonicalProductOperations).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conversation_1", operations: [operation] }));
  });

  test("does not expose direct product-draft tools without a product-draft permission", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const product = { beginCanonicalProductDraft: jest.fn(), applyCanonicalProductOperations: jest.fn(), respondPlannedCanonicalProductIntent: jest.fn() };
    const provider = { decide: jest.fn(async ({ toolCatalog }: any) => {
      expect(toolCatalog).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "products.begin_draft" }),
        expect.objectContaining({ name: "products.apply_operations" }),
      ]));
      return { kind: "complete", response: "I do not have permission to create a product draft." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Begin a new product draft.", context });

    expect(product.beginCanonicalProductDraft).not.toHaveBeenCalled();
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
  });

  test("ordinary free text enters the Operator Runtime instead of the legacy planner", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const legacyPlanner = { plan: jest.fn(async () => { throw new Error("legacy planner must not run"); }) };
    const provider = { decide: jest.fn(async () => ({ kind: "complete", response: "I can help with that.", workingSummary: "General assistance complete." })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, legacyPlanner as any, undefined, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    await service.createTurn(scope, "conversation_1", actor, { message: "What can you help with?", context });
    expect(provider.decide).toHaveBeenCalledTimes(1);
    expect(legacyPlanner.plan).not.toHaveBeenCalled();
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: "ai_operator_runtime" }));
  });

  test("retains a completed research response for clear summarization and shortening follow-ups without stale inheritance", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository();
    const tasks = continuingTaskStore();
    const provider = { decide: jest.fn(async ({ goal, task }: any) => {
      if (goal.startsWith("Research General Formulations")) {
        expect(task.businessContext.recentCompletedTurn).toBeNull();
        return { kind: "complete", response: "General Formulations Concept 204 is a printable vinyl film used for graphics. It is 4 mil thick and designed for durable indoor and outdoor applications.", workingSummary: "Researched General Formulations Concept 204 vinyl, including uses, thickness, and durability." };
      }
      if (goal.startsWith("Summarize it")) {
        expect(task.businessContext.recentCompletedTurn).toMatchObject({ goal: expect.stringContaining("General Formulations Concept 204"), response: expect.stringContaining("4 mil"), workingSummary: expect.stringContaining("Concept 204") });
        return { kind: "complete", response: "Concept 204 is a durable 4 mil printable vinyl film for indoor and outdoor graphics.", workingSummary: "Created a customer-facing Concept 204 description." };
      }
      if (goal.startsWith("Make that shorter")) {
        expect(task.businessContext.recentCompletedTurn).toMatchObject({ response: expect.stringContaining("Concept 204") });
        return { kind: "complete", response: "Durable 4 mil printable vinyl for indoor and outdoor graphics.", workingSummary: "Shortened the customer-facing Concept 204 description." };
      }
      expect(task.businessContext.recentCompletedTurn).toMatchObject({ response: expect.stringContaining("Durable 4 mil") });
      return { kind: "complete", response: "I will start a separate quote investigation.", workingSummary: "Started an unrelated quote investigation." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Research General Formulations Concept 204 and tell me its thickness and durability.", context });
    await service.createTurn(scope, "conversation_1", actor, { message: "Summarize it for a product description for customers to see quickly.", context });
    await service.createTurn(scope, "conversation_1", actor, { message: "Make that shorter.", context });
    await service.createTurn(scope, "conversation_1", actor, { message: "Find my open quotes.", context });

    expect(tasks.updates.map((update) => update.patch.status)).toEqual(["active", "active", "active", "active"]);
    expect(provider.decide).toHaveBeenCalledTimes(4);
  });

  test("a product task survives a read-only detour and a later semantic continuation", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      applyCanonicalProductOperations: jest.fn(async () => ({ handled: true, response: "Saved product revision.", cards: [{ kind: "canonical_product_intent_proposal", title: "Product", summary: "Ready", sourceLinks: [], details: { proposalId: "proposal_1" } }] })),
    };
    const detourProvider = { decide: jest.fn(async () => ({ kind: "complete", response: "Regular translucent vinyl pricing could not be verified.", workingSummary: "Read-only detour completed." })) };
    const detour = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product, () => detourProvider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    await detour.createTurn(scope, "conversation_1", actor, { message: "How much do we charge for regular translucent vinyl?", context });
    expect(tasks.updates.at(-1).patch.status).toBe("active");
    const correctionProvider = { decide: jest.fn(async ({ observations }: any) => observations.length ? ({ kind: "complete", response: "Done.", workingSummary: "Product revised." }) : ({ kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: [{ op: "set_option_rate", optionGroup: "Layers", value: "3 Layer", priceCents: 550, basis: "per_square_foot" }] } }] })) };
    const correction = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product, () => correctionProvider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    await correction.createTurn(scope, "conversation_1", actor, { message: "Make the 3 layer price $5.50 instead.", context });
    expect(product.applyCanonicalProductOperations).toHaveBeenCalledWith(expect.objectContaining({ message: "Make the 3 layer price $5.50 instead.", operations: [{ op: "set_option_rate", optionGroup: "Layers", value: "3 Layer", priceCents: 550, basis: "per_square_foot" }] }));
    expect(product.respondPlannedCanonicalProductIntent).not.toHaveBeenCalled();
  });

  test("keeps an active product task after a provider failure", async () => {
    const { sanitizeAiDiagnosticEnvelope } = await import("@shared/aiDiagnostics");
    persistence.mockImplementationOnce(async envelope => sanitizeAiDiagnosticEnvelope(envelope));
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const provider = { decide: jest.fn(async () => ({ kind: "fail", response: "The AI provider returned an unusable investigation result." })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, { respondPlannedCanonicalProductIntent: jest.fn() } as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Continue the unfinished product draft.", context });

    expect(tasks.updates.at(-1).patch.status).toBe("active");
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ status: "failed", response: expect.stringContaining("Support reference:") }));
  });

  test("answers active-draft configuration reads directly from authoritative context without a tool or revision", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(), applyCanonicalProductOperations: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({
        name: "Translucent Vinyl - backlit with multilayer printing", category: { state: "resolved", label: "Roll Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required",
        pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Layers", rates: [{ option: "3 Layer", priceCents: 400 }, { option: "5 Layer", priceCents: 500 }] },
        optionGroups: [
          { label: "Layers", required: true, selectionMode: "single", defaultValue: "3 Layer", values: [{ label: "3 Layer", priceImpactPercent: null, totalPercentWhenEnabled: null }, { label: "5 Layer", priceImpactPercent: null, totalPercentWhenEnabled: null }], availableWhen: null },
          { label: "Contour Cutting", required: false, selectionMode: "single", defaultValue: "No", values: [{ label: "No", priceImpactPercent: null, totalPercentWhenEnabled: null }, { label: "Yes", priceImpactPercent: 10, totalPercentWhenEnabled: null }], availableWhen: null },
          { label: "Weeding and Taping", required: false, selectionMode: "single", defaultValue: "No", values: [{ label: "No", priceImpactPercent: null, totalPercentWhenEnabled: null }, { label: "Yes", priceImpactPercent: null, totalPercentWhenEnabled: { percent: 30, prerequisite: { optionGroup: "Contour Cutting", value: "Yes" } } }], availableWhen: { optionGroup: "Contour Cutting", value: "Yes" } },
        ], outstandingDecisions: [], recentBusinessOperations: [], trustedSelections: [{ field: "Weeding and Taping default", label: "No", provenance: "explicit_user" }], readyForReview: true,
      })),
    };
    const provider = { decide: jest.fn(async ({ goal, observations, task }: any) => {
      expect(observations).toEqual([]);
      expect(task.activeSemanticProductDraft.optionGroups).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Weeding and Taping", defaultValue: "No", availableWhen: { optionGroup: "Contour Cutting", value: "Yes" } })]));
      if (goal.startsWith("Verify")) return { kind: "complete", response: "Weeding and Taping is already limited to Contour Cutting = Yes, and its default is No. I did not change anything." };
      if (goal.startsWith("What is the current Layers")) return { kind: "complete", response: "The current Layers default is 3 Layer." };
      return { kind: "complete", response: "The product is currently in the Roll Printing category." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    const actorWithDraftAccess = { ...actor, permissions: ["assistant.products.update_inactive_draft"] };

    await service.createTurn(scope, "conversation_1", actorWithDraftAccess, { message: "Verify the actual current product configuration for Weeding and Taping. It should only be available when Contour Cutting is Yes, and when it appears its default should be No. Don't change anything unless the current configuration is wrong.", context });
    await service.createTurn(scope, "conversation_1", actorWithDraftAccess, { message: "What is the current Layers default?", context });
    await service.createTurn(scope, "conversation_1", actorWithDraftAccess, { message: "What category is this product currently in?", context });

    expect(provider.decide).toHaveBeenCalledTimes(3);
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    expect(tasks.updates.at(-1).patch.status).toBe("active");
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ response: "Weeding and Taping is already limited to Contour Cutting = Yes, and its default is No. I did not change anything." }));
  });

  test("offers one read-only batch pricing preview for an active product draft", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const scenarios = [{ squareFeet: 10, selections: [{ optionGroup: "Layers", value: "3 Layer" }, { optionGroup: "Contour Cutting", value: "No" }] }, { squareFeet: 10, selections: [{ optionGroup: "Layers", value: "5 Layer" }, { optionGroup: "Contour Cutting", value: "Yes" }, { optionGroup: "Weeding and Taping", value: "Yes" }] }];
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(), applyCanonicalProductOperations: jest.fn(async () => ({ handled: true, response: "I made 5 Layer the default.", cards: [{ kind: "canonical_product_intent_proposal", title: "Product draft", summary: "Ready", sourceLinks: [], details: { proposalId: "proposal_1" } }] })),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "Translucent Vinyl", category: { state: "resolved", label: "Roll Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required", pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Layers", rates: [{ option: "3 Layer", priceCents: 400 }, { option: "5 Layer", priceCents: 500 }] }, optionGroups: [], outstandingDecisions: [], recentBusinessOperations: [], trustedSelections: [], readyForReview: true })),
      previewActiveSemanticProductDraftPricing: jest.fn(async () => ({ productName: "Translucent Vinyl", revision: 3, scenarioCount: 2, scenarios: [{ totalCents: 4000 }, { totalCents: 6500 }] })),
    };
    const provider = { decide: jest.fn(async ({ observations, toolCatalog, task }: any) => {
      if (!observations.length) {
        const preview = toolCatalog.find((tool: any) => tool.name === "products.preview_draft_pricing");
        expect(preview?.inputSchema).toMatchObject({ required: ["scenarios"], properties: { scenarios: { minItems: 1, maxItems: 12 } } });
        expect(task.businessContext.capabilities).toContain("products.preview_draft_pricing");
        return { kind: "call_tools", calls: [{ toolName: "products.preview_draft_pricing", arguments: { scenarios } }] };
      }
      expect(observations[0]).toMatchObject({ toolName: "products.preview_draft_pricing", status: "succeeded", result: { data: { scenarioCount: 2 } } });
      return { kind: "complete", response: "For 10 square feet, 3 Layer with no contour is $40.00 and 5 Layer with contour and Weed/Tape is $65.00." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.products.update_inactive_draft"] }, { message: "Show the pricing scenarios.", context });

    expect(product.previewActiveSemanticProductDraftPricing).toHaveBeenCalledWith(expect.objectContaining({ proposalId: "proposal_1", scenarios }));
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    expect(tasks.updates.at(-1).patch.status).toBe("active");

    const correctionProvider = { decide: jest.fn(async ({ observations }: any) => observations.length
      ? ({ kind: "complete", response: "I made 5 Layer the default." })
      : ({ kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: [{ op: "set_option_default", optionGroup: "Layers", value: "5 Layer" }] } }] })) };
    const correction = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => correctionProvider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);
    const followUp = { message: "Actually make 5 layer the default instead.", context, attachmentIds: [] };
    // Editing a draft alone is not permission to replay an unclassified pricing card.
    await expect(correction.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.products.update_inactive_draft"] }, followUp)).rejects.toMatchObject({ code: "ASSISTANT_READ_HISTORY_FORBIDDEN" });
    expect(correctionProvider.decide).not.toHaveBeenCalled();
    await correction.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.products.update_inactive_draft", "assistant.internal_staff", "catalog.read", "finance.read"] }, followUp);
    expect(product.applyCanonicalProductOperations).toHaveBeenCalledWith(expect.objectContaining({ message: "Actually make 5 layer the default instead.", operations: [{ op: "set_option_default", optionGroup: "Layers", value: "5 Layer" }] }));
  });

  test("keeps the active draft after a rejected read-only pricing preview", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(), applyCanonicalProductOperations: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "Translucent Vinyl", category: { state: "resolved", label: "Roll Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required", pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Layers", rates: [] }, optionGroups: [], outstandingDecisions: [], recentBusinessOperations: [], trustedSelections: [], readyForReview: true })),
      previewActiveSemanticProductDraftPricing: jest.fn(async () => { throw new Error("The active product draft could not be priced."); }),
    };
    const provider = { decide: jest.fn(async ({ observations }: any) => observations.length
      ? ({ kind: "fail", response: "The draft price preview is unavailable right now." })
      : ({ kind: "call_tools", calls: [{ toolName: "products.preview_draft_pricing", arguments: { scenarios: [{ squareFeet: 10 }] } }] })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.products.update_inactive_draft"] }, { message: "Show pricing for 10 square feet.", context });

    expect(product.previewActiveSemanticProductDraftPricing).toHaveBeenCalledTimes(1);
    expect(product.applyCanonicalProductOperations).not.toHaveBeenCalled();
    expect(tasks.updates.at(-1).patch.status).toBe("active");
  });

  test("an active product correction uses the direct semantic operation capability instead of the continuation compiler adapter", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({
        name: "Translucent Vinyl - backlit with multilayer printing",
        category: { state: "resolved", label: "Flatbed Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required",
        pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Layers", rates: [{ option: "3 Layer", priceCents: 400 }, { option: "5 Layer", priceCents: 500 }] },
        optionGroups: [{ label: "Layers", required: true, selectionMode: "single", defaultValue: null, values: ["3 Layer", "5 Layer"], availableWhen: null }],
        outstandingDecisions: [{ path: "optionGroups.layers.default", question: "Which Layers option should be the default?", choices: ["3 Layer", "5 Layer"] }], recentBusinessOperations: ["identity.category", "pricing.matrix"], trustedSelections: [{ field: "category", label: "Flatbed Printing", provenance: "explicit_user" }], readyForReview: false,
      })),
      applyCanonicalProductOperations: jest.fn(async () => ({
        handled: true,
        response: "I saved the product revision and kept only its remaining questions.",
        cards: [{ kind: "canonical_product_intent_proposal", title: "Product", summary: "Needs category review", sourceLinks: [], details: { proposalId: "proposal_1" } }],
      })),
    };
    const provider = { decide: jest.fn(async ({ observations, toolCatalog, task }: any) => observations.length
      ? ({ kind: "complete", response: "I saved the product revision." })
      : (expect(task.activeSemanticProductDraft).toMatchObject({ category: { label: "Flatbed Printing", provenance: "explicit_user" }, outstandingDecisions: [expect.objectContaining({ path: "optionGroups.layers.default" })] }), expect(task.businessContext).toMatchObject({ taskType: "product_draft", trustedSelections: [expect.objectContaining({ field: "category", label: "Flatbed Printing", provenance: "explicit_user" })], recentOperations: ["identity.category", "pricing.matrix"], readiness: "needs_input" }), expect(toolCatalog).toEqual(expect.arrayContaining([expect.objectContaining({ name: "products.apply_operations", inputSchema: expect.objectContaining({ required: ["operations"] }) })])), {
        kind: "call_tools",
        calls: [{ toolName: "products.apply_operations", arguments: { operations: [{ op: "set_category", category: "Roll Printing" }] } }],
      })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "I accidentally pressed flatbed. This is a roll product.", context });

    expect(product.applyCanonicalProductOperations).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conversation_1",
      message: "I accidentally pressed flatbed. This is a roll product.",
      operations: [{ op: "set_category", category: "Roll Printing" }],
    }));
    expect(product.respondPlannedCanonicalProductIntent).not.toHaveBeenCalled();
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ response: "I saved the product revision and kept only its remaining questions." }));
  });

  test("passes safe canonical validation feedback to the Operator so it can revise a product operation", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const invalid = [{ op: "set_option_rate", optionGroup: "Finish", value: "Gloss", priceCents: 500, basis: "per_square_foot" }];
    const revised = [{ op: "add_option_value", optionGroup: "Finish", value: "Gloss" }, ...invalid];
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({ name: "Window Vinyl", category: { state: "resolved", label: "Roll Printing", provenance: "explicit_user" }, measurementMode: "dimensions_required", pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Finish", rates: [] }, optionGroups: [{ label: "Finish", required: false, selectionMode: "single", defaultValue: null, values: ["Matte"], availableWhen: null }], outstandingDecisions: [], recentBusinessOperations: [], trustedSelections: [], readyForReview: false })),
      applyCanonicalProductOperations: jest.fn()
        .mockResolvedValueOnce({ handled: true, response: "Gloss could not be priced because the value is not in Finish.", recovery: { retryable: true, stage: "semantic_operation_validation", code: "PRODUCT_SEMANTIC_OPERATION_REJECTED", validation: { issuePaths: ["operations.0.value"], issueCodes: ["custom"], requestedOperations: ["set_option_rate"], semanticBatch: { operationCount: 1, operationTypes: ["set_option_rate"], failingOperation: { index: 1, type: "set_option_rate", targetLabels: ["Finish", "Gloss"], validationStage: "semantic_operation_validation", dependsOnPriorBatchOperation: false, failureCode: "OPTION_VALUE_NOT_FOUND" }, originalRevisionUnchanged: true } } }, cards: [{ kind: "product_validation_errors", title: "Product change could not be applied", summary: "No revision", sourceLinks: [] }] })
        .mockResolvedValueOnce({ handled: true, response: "I saved the product revision.", cards: [{ kind: "canonical_product_intent_proposal", title: "Product", summary: "Updated", sourceLinks: [], details: { proposalId: "proposal_1" } }] }),
    };
    const provider = { decide: jest.fn(async ({ observations }: any) => {
      if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: invalid } }] };
      if (observations.length === 1) {
        expect(observations[0]).toMatchObject({ status: "rejected", failureCategory: "recoverable_validation", failureCode: "product_operations_rejected", failingStep: "semantic_operation_validation", validationIssuePaths: ["operations.0.value"], operationType: "set_option_rate", result: { data: { validation: { retryable: true, validation: { requestedOperations: ["set_option_rate"] } }, continuation: { revisePlan: true }, draftContext: { optionGroups: [expect.objectContaining({ label: "Finish", values: ["Matte"] })] } } } });
        return { kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: revised } }] };
      }
      return { kind: "complete", response: "I added Gloss and its price to the draft." };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "Add Gloss to Finish and price it at $5 per square foot.", context });

    expect(product.applyCanonicalProductOperations).toHaveBeenNthCalledWith(1, expect.objectContaining({ operations: invalid }));
    expect(product.applyCanonicalProductOperations).toHaveBeenNthCalledWith(2, expect.objectContaining({ operations: revised }));
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ status: "responded", response: "I saved the product revision." }));
  });

  test("an outstanding Layers default answer continues the same semantic draft without compiler continuation", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore("proposal_1");
    const product = {
      respondPlannedCanonicalProductIntent: jest.fn(),
      getActiveSemanticProductDraftContext: jest.fn(async () => ({
        name: "Translucent Vinyl - backlit with multilayer printing",
        category: { state: "unresolved", label: "Product category", provenance: "unresolved" }, measurementMode: "dimensions_required",
        pricing: { model: "one_dimensional_matrix", basis: "per_square_foot", optionGroup: "Layers", rates: [{ option: "3 Layer", priceCents: 400 }, { option: "5 Layer", priceCents: 500 }] },
        optionGroups: [{ label: "Layers", required: true, selectionMode: "single", defaultValue: null, values: ["3 Layer", "5 Layer"], availableWhen: null }],
        outstandingDecisions: [{ path: "optionGroups.layers.default", question: "Which Layers option should be the default: 3 Layer or 5 Layer?", choices: ["3 Layer", "5 Layer"] }], recentBusinessOperations: ["pricing.matrix"], trustedSelections: [], readyForReview: false,
      })),
      applyCanonicalProductOperations: jest.fn(async () => ({ handled: true, response: "I updated the product draft and kept only its remaining business questions.", cards: [{ kind: "canonical_product_intent_proposal", title: "Product draft", summary: "Needs category", sourceLinks: [], details: { proposalId: "proposal_1" } }] })),
    };
    const provider = { decide: jest.fn(async ({ observations, task }: any) => observations.length
      ? ({ kind: "complete", response: "I set 3 Layer as the default and kept the remaining product questions." })
      : (expect(task.activeSemanticProductDraft.outstandingDecisions).toEqual(expect.arrayContaining([expect.objectContaining({ path: "optionGroups.layers.default", choices: ["3 Layer", "5 Layer"] })])), {
        kind: "call_tools", calls: [{ toolName: "products.apply_operations", arguments: { operations: [{ op: "set_option_default", optionGroup: "Layers", value: "3 Layer" }] } }],
      })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, product as any, () => provider, tasks, undefined, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", actor, { message: "3 layer is default", context });

    expect(product.applyCanonicalProductOperations).toHaveBeenCalledWith(expect.objectContaining({ message: "3 layer is default", operations: [{ op: "set_option_default", optionGroup: "Layers", value: "3 Layer" }] }));
    expect(product.respondPlannedCanonicalProductIntent).not.toHaveBeenCalled();
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ response: "I updated the product draft and kept only its remaining business questions." }));
  });

  test("normal free text can select the registered composite semantic capability and persist one confirmation card", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = taskStore();
    const compositeTool = {
      name: "quotes.plan_internal_notes",
      description: "Prepare one confirmation for eligible internal quote notes.",
      execute: jest.fn(async () => ({ status: "succeeded" as const, result: { status: "succeeded" as const, data: { eligibleCount: 2, response: "I prepared one confirmation for 2 eligible open quotes." }, provenance: { sourceLinks: [], freshness: { capturedAt: "2026-08-07T12:00:00.000Z" } } }, presentation: { cards: [{ kind: "action_plan" as const, title: "Add internal note to 2 open quotes", summary: "One confirmation is required.", sourceLinks: [], plan: { id: "composite_1", status: "awaiting_confirmation", planVersion: 2, confirmationToken: "opaque-user-token", confirmationAvailable: true, preview: { affectedEntities: [{ entityType: "quote", entityId: "quote_1", label: "Quote Q-101" }, { entityType: "quote", entityId: "quote_2", label: "Quote Q-102" }] } } }] } })),
    };
    const provider = { decide: jest.fn(async ({ observations, toolCatalog }: any) => observations.length
      ? ({ kind: "complete", response: "I prepared one confirmation for 2 eligible open quotes." })
      : (expect(toolCatalog).toEqual(expect.arrayContaining([expect.objectContaining({ name: "quotes.plan_internal_notes" })])), { kind: "call_tools", calls: [{ toolName: "quotes.plan_internal_notes", arguments: { customerName: "Acme Printing", noteText: "Waiting on revised artwork" } }] })) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, () => compositeTool, semanticOnlyExecutor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.quotes.add_internal_note"] }, { message: "Add an internal note to Acme's open quotes.", context });

    expect(compositeTool.execute).toHaveBeenCalledTimes(1);
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ response: "I prepared one confirmation for 2 eligible open quotes.", structuredCards: expect.arrayContaining([expect.objectContaining({ kind: "action_plan", plan: expect.objectContaining({ id: "composite_1", confirmationToken: "opaque-user-token" }) })]) }));
  });

  test("ordinary quote investigations use tenant-wide search and retain trusted references for an unambiguous follow-up", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository();
    const tasks = continuingTaskStore();
    const executor = {
      catalog: () => [
        { name: "quotes.search", description: "Search tenant-wide quotes without requiring a customer." },
        { name: "customers.get_summary", description: "Get one customer summary." },
      ],
      execute: jest.fn(async ({ toolName, arguments: args, context: trusted }: any) => {
        expect(trusted.scope).toEqual(scope);
        if (toolName === "quotes.search") {
          expect(args).toEqual({ lifecycle: "open", sort: "newest", limit: 5 });
          return {
            toolName,
            status: "succeeded",
            result: {
              status: "succeeded",
              data: {
                totalMatchingQuotes: 2,
                quotes: [
                  { quoteId: "quote_new", quoteNumber: "Q-200", customer: { id: "customer_new", name: "Acme" }, total: 5100, status: "sent", open: true, createdAt: "2026-08-07T12:00:00.000Z", sourceLink: { label: "Quote Q-200", href: "/quotes/quote_new", entityType: "quote", entityId: "quote_new" } },
                  { quoteId: "quote_old", quoteNumber: "Q-199", customer: { id: "customer_old", name: "Beta" }, total: 2500, status: "draft", open: true, createdAt: "2026-08-06T12:00:00.000Z", sourceLink: { label: "Quote Q-199", href: "/quotes/quote_old", entityType: "quote", entityId: "quote_old" } },
                ],
                appliedFilters: { lifecycle: "open", recencyField: "createdAt", sentAtAvailable: false },
              },
              provenance: { sourceLinks: [{ label: "Quote Q-200", href: "/quotes/quote_new", entityType: "quote", entityId: "quote_new", capturedAt: "2026-08-07T12:00:00.000Z" }], freshness: { capturedAt: "2026-08-07T12:00:00.000Z" } },
            },
          };
        }
        expect(toolName).toBe("customers.get_summary");
        expect(args).toEqual({ customerId: "customer_new" });
        return { toolName, status: "succeeded", result: { status: "succeeded", data: { customer: { recordId: "customer_new", label: "Acme", entityType: "customer", sourceLink: { label: "Acme", href: "/customers/customer_new", entityType: "customer", entityId: "customer_new" }, freshness: "2026-08-07T12:00:00.000Z" } }, provenance: { sourceLinks: [{ label: "Acme", href: "/customers/customer_new", entityType: "customer", entityId: "customer_new", capturedAt: "2026-08-07T12:00:00.000Z" }], freshness: { capturedAt: "2026-08-07T12:00:00.000Z" } } } };
      }),
    };
    const provider = {
      decide: jest.fn(async ({ goal, observations, task: activeTask, toolCatalog }: any) => {
        if (goal.startsWith("Find my 5")) {
          if (!observations.length) {
            expect(toolCatalog).toEqual(expect.arrayContaining([expect.objectContaining({ name: "quotes.search" })]));
            return { kind: "call_tools", calls: [{ toolName: "quotes.search", arguments: { lifecycle: "open", sort: "newest", limit: 5 } }], workingSummary: "Listed the newest open quotes." };
          }
          return { kind: "complete", response: "Q-200 for Acme is newest, followed by Q-199 for Beta.", workingSummary: "Open quote investigation complete." };
        }
        expect(activeTask.entityReferences).toEqual(expect.arrayContaining([
          expect.objectContaining({ type: "quote", id: "quote_new" }),
          expect.objectContaining({ type: "customer", id: "customer_new" }),
        ]));
        return observations.length
          ? { kind: "complete", response: "Acme is the customer on the newest quote.", workingSummary: "Customer follow-up complete." }
          : { kind: "call_tools", calls: [{ toolName: "customers.get_summary", arguments: { customerId: "customer_new" } }] };
      }),
    };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, () => executor as any, operatorProviderResolver as any);

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Find my 5 most recent open quotes. Give me the quote number, customer, total, and status. Don't change anything.", context });
    expect(tasks.updates.at(-1).patch).toEqual(expect.objectContaining({ domain: "quotes", status: "active", entityReferences: expect.arrayContaining([expect.objectContaining({ type: "quote", id: "quote_new" }), expect.objectContaining({ type: "customer", id: "customer_new" })]) }));

    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Take the newest one and tell me about the customer.", context });
    expect(executor.execute).toHaveBeenCalledWith(expect.objectContaining({ toolName: "customers.get_summary", arguments: { customerId: "customer_new" } }));
    expect(repo.createFoundationTurn).toHaveBeenLastCalledWith(expect.objectContaining({ response: "Acme is the customer on the newest quote.", mode: "ai_operator_runtime" }));
  });

  test("composes product discovery, summary, and pricing and reuses the trusted product on a follow-up", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository();
    const tasks = continuingTaskStore();
    const productId = "product_translucent";
    const executor = {
      catalog: () => [
        { name: "search.global", description: "Search tenant-scoped products." },
        { name: "products.get_summary", description: "Return one trusted product summary." },
        { name: "products.get_pricing", description: "Return rates, defaults, dependencies, and impacts for a trusted productId." },
      ],
      execute: jest.fn(async ({ toolName, arguments: args }: any) => {
        if (toolName === "search.global") return { toolName, status: "succeeded", result: { status: "succeeded", data: { products: [{ id: productId, label: "Translucent Vinyl - backlit with multilayer printing" }] }, provenance: { sourceLinks: [{ label: "Translucent Vinyl - backlit with multilayer printing", href: `/products/${productId}/edit`, entityType: "product", entityId: productId, capturedAt: "2026-08-10T00:00:00.000Z" }], freshness: { capturedAt: "2026-08-10T00:00:00.000Z" } } } };
        if (toolName === "products.get_summary") {
          expect(args).toEqual({ productId });
          return { toolName, status: "succeeded", result: { status: "succeeded", data: { product: { recordId: productId, label: "Translucent Vinyl - backlit with multilayer printing", entityType: "product" }, active: true, category: "Roll Printing" }, provenance: { sourceLinks: [{ label: "Translucent Vinyl - backlit with multilayer printing", href: `/products/${productId}/edit`, entityType: "product", entityId: productId, capturedAt: "2026-08-10T00:00:00.000Z" }], freshness: { capturedAt: "2026-08-10T00:00:00.000Z" } } } };
        }
        expect(toolName).toBe("products.get_pricing");
        expect(args).toEqual({ productId });
        return { toolName, status: "succeeded", result: { status: "succeeded", data: { product: { recordId: productId, label: "Translucent Vinyl - backlit with multilayer printing", entityType: "product" }, active: true, pricing: { status: "configuration", lifecycle: "DRAFT", configuration: { baseRates: { perSquareFootCents: 500 }, options: [{ label: "Layers", defaultSelection: "5 Layer", choices: [{ label: "3 Layer", pricingImpactSummary: "$4.00 per sq ft" }, { label: "5 Layer", pricingImpactSummary: "$5.00 per sq ft" }] }, { label: "Contour Cutting", defaultSelection: "No", choices: [{ label: "Yes", pricingImpactSummary: "+10% of base" }] }, { label: "Weeding and Taping", defaultSelection: "No", availableWhen: { optionGroup: "Contour Cutting", value: "Yes" }, choices: [{ label: "Yes", pricingImpactSummary: "+20% of base; +30% total when Contour Cutting is Yes" }] }] } } }, provenance: { sourceLinks: [{ label: "Translucent Vinyl - backlit with multilayer printing", href: `/products/${productId}/edit`, entityType: "product", entityId: productId, capturedAt: "2026-08-10T00:00:00.000Z" }], freshness: { capturedAt: "2026-08-10T00:00:00.000Z" } } } };
      }),
    };
    const provider = { decide: jest.fn(async ({ goal, observations, task }: any) => {
      if (goal.startsWith("Look up")) {
        if (!observations.length) return { kind: "call_tools", calls: [{ toolName: "search.global", arguments: { query: "Translucent Vinyl - backlit with multilayer printing" } }] };
        if (observations.length === 1) return { kind: "call_tools", calls: [{ toolName: "products.get_summary", arguments: { productId } }] };
        if (observations.length === 2) return { kind: "call_tools", calls: [{ toolName: "products.get_pricing", arguments: { productId } }] };
        return { kind: "complete", response: "The active Translucent Vinyl product has current PBV2 DRAFT pricing: 3 Layer is $4 and 5 Layer is $5 per square foot; 5 Layer defaults, Contour defaults to No and adds 10%, and Weed/Tape defaults to No and is available only with Contour Yes for a 30% combined total impact." };
      }
      expect(task.entityReferences).toEqual(expect.arrayContaining([expect.objectContaining({ type: "product", id: productId })]));
      return observations.length
        ? { kind: "complete", response: "The same product uses the trusted current PBV2 pricing configuration." }
        : { kind: "call_tools", calls: [{ toolName: "products.get_pricing", arguments: { productId } }] };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, () => executor as any, operatorProviderResolver as any);

    const productReader = { ...actor, permissions: ["assistant.internal_staff", "catalog.read", "finance.read"] };
    await service.createTurn(scope, "conversation_1", productReader, { message: "Look up the Translucent Vinyl - backlit with multilayer printing product we just created and show me its current pricing, defaults, and option dependencies.", context });
    expect(tasks.updates.at(-1).patch).toEqual(expect.objectContaining({ domain: "products", status: "active", entityReferences: expect.arrayContaining([expect.objectContaining({ type: "product", id: productId })]) }));

    await service.createTurn(scope, "conversation_1", productReader, { message: "That's the product I'm talking about. Show me its pricing.", context });
    expect(executor.execute.mock.calls.map(([call]: any[]) => call.toolName)).toEqual(["search.global", "products.get_summary", "products.get_pricing", "products.get_pricing"]);
    expect(repo.createFoundationTurn).toHaveBeenLastCalledWith(expect.objectContaining({ response: "The same product uses the trusted current PBV2 pricing configuration.", mode: "ai_operator_runtime" }));
  });

  test("the exact quote-formatting follow-up answers from retained observations without another lookup", async () => {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const repo = repository(); const tasks = continuingTaskStore();
    const executor = {
      catalog: () => [{ name: "quotes.search", description: "Search tenant-wide quotes." }],
      execute: jest.fn(async ({ toolName }: any) => ({ toolName, status: "succeeded", result: { status: "succeeded", data: { totalMatchingQuotes: 5, quotes: [
        { quoteId: "quote_1", quoteNumber: "QT-910322", customer: { id: "customer_1", name: "TEST WORKFLOW BROWSER RUN 2026-05-23T13-37-13-356Z" }, total: 0, status: "draft", open: true, createdAt: "2026-08-07T12:00:00.000Z", sourceLink: { label: "Quote QT-910322", href: "/quotes/quote_1", entityType: "quote", entityId: "quote_1" } },
        { quoteId: "quote_2", quoteNumber: "QT-910321", customer: { id: "customer_2", name: "55 Twin Lane" }, total: 8.88, status: "draft", open: true, createdAt: "2026-08-06T12:00:00.000Z", sourceLink: { label: "Quote QT-910321", href: "/quotes/quote_2", entityType: "quote", entityId: "quote_2" } },
        { quoteId: "quote_3", quoteNumber: "QT-910320", customer: { id: "customer_3", name: "55 Twin Lane" }, total: 8.88, status: "draft", open: true, createdAt: "2026-08-05T12:00:00.000Z", sourceLink: { label: "Quote QT-910320", href: "/quotes/quote_3", entityType: "quote", entityId: "quote_3" } },
        { quoteId: "quote_4", quoteNumber: "QT-910319", customer: { id: "customer_4", name: "55 Twin Lane" }, total: 8.88, status: "draft", open: true, createdAt: "2026-08-04T12:00:00.000Z", sourceLink: { label: "Quote QT-910319", href: "/quotes/quote_4", entityType: "quote", entityId: "quote_4" } },
        { quoteId: "quote_5", quoteNumber: "QT-910318", customer: { id: "customer_5", name: "55 Twin Lane" }, total: 8.88, status: "draft", open: true, createdAt: "2026-08-03T12:00:00.000Z", sourceLink: { label: "Quote QT-910318", href: "/quotes/quote_5", entityType: "quote", entityId: "quote_5" } },
      ], appliedFilters: { lifecycle: "open", recencyField: "createdAt", sentAtAvailable: false } }, provenance: { sourceLinks: [], freshness: { capturedAt: "2026-08-07T12:00:00.000Z" } } } })),
    };
    const provider = { decide: jest.fn(async ({ goal, observations, task }: any) => {
      if (goal.startsWith("Find my 5")) return observations.length ? { kind: "complete", response: "Five quotes found." } : { kind: "call_tools", calls: [{ toolName: "quotes.search", arguments: { lifecycle: "open", sort: "newest", limit: 5 } }] };
      expect(observations).toEqual([]);
      expect(task.trustedObservations).toEqual([expect.objectContaining({ toolName: "quotes.search", data: expect.objectContaining({ totalMatchingQuotes: 5, quotes: expect.arrayContaining([expect.objectContaining({ quoteNumber: "QT-910318" })]) }) })]);
      if (goal === "Which one has the largest total?") return { kind: "complete", response: "Four quotes are tied for the largest total at $8.88: QT-910321, QT-910320, QT-910319, and QT-910318." };
      return { kind: "complete", response: "**QT-910322**\nCustomer: TEST WORKFLOW BROWSER RUN 2026-05-23T13-37-13-356Z\nTotal: $0.00\nStatus: Draft\n\n**QT-910321**\nCustomer: 55 Twin Lane\nTotal: $8.88\nStatus: Draft\n\n**QT-910320**\nCustomer: 55 Twin Lane\nTotal: $8.88\nStatus: Draft\n\n**QT-910319**\nCustomer: 55 Twin Lane\nTotal: $8.88\nStatus: Draft\n\n**QT-910318**\nCustomer: 55 Twin Lane\nTotal: $8.88\nStatus: Draft" };
    }) };
    const service = new AssistantService(repo as any, { getCapabilities: jest.fn(async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true })) }, undefined, undefined, undefined, undefined, undefined, () => provider, tasks, undefined, () => executor as any, operatorProviderResolver as any);
    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Find my 5 most recent open quotes. Give me the quote number, customer, total, and status. Don't change anything.", context });
    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "Which one has the largest total?", context });
    expect(repo.createFoundationTurn).toHaveBeenLastCalledWith(expect.objectContaining({ response: "Four quotes are tied for the largest total at $8.88: QT-910321, QT-910320, QT-910319, and QT-910318.", mode: "ai_operator_runtime" }));
    await service.createTurn(scope, "conversation_1", { ...actor, permissions: ["assistant.internal_staff"] }, { message: "please separate these into individual lines per quote so I can read them", context });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(repo.createFoundationTurn).toHaveBeenLastCalledWith(expect.objectContaining({ response: expect.stringContaining("**QT-910318**\nCustomer: 55 Twin Lane"), mode: "ai_operator_runtime" }));
    expect(repo.createFoundationTurn.mock.calls.at(-1)?.[0]?.response).not.toContain("Created:");
  });
});
