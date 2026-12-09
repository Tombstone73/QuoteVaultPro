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
      assistantMessage: { id: "message_assistant", conversationId: "conversation_1", turnId: "turn_1", role: "assistant", content: input.response, cleanEvidence:input.cleanEvidence, createdAt: new Date() },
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
    const service = new AssistantService(makeRepo(), resolver, undefined, undefined, (await import('./helpers/mountedQuoteOperations')).mountedQuoteOperations());

    const capability = await service.getCapabilities(scope, {
      ...actor,
      organizationRole: 'employee',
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
    expect(capability.preparationTools).toEqual(expect.arrayContaining(['quotes.prepare_create','quotes.editor_save']));
    expect(capability.registeredReadTools).toContain("quotes.inspect_configuration");
    // The quote router owns the staff line calculator as well as configuration choices.
    expect(capability.registeredReadTools).toContain("products.get_pricing");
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

    expect(capability).toMatchObject({ externalResearchEnabled: false, readToolsEnabled: false, registeredReadTools: [], preparationTools: [] });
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
      assistantMessage: { id: "answer_saved", turnId:"turn_saved", content: "Saved answer", role: "assistant", cleanEvidence: { version: 2, nativeChecks: [], authority: (await import("node:crypto")).createHash("sha256").update(JSON.stringify([scope.organizationId, actor.userId, null, actor.permissions])).digest("hex") } } };
    const repo = makeRepo({ getTurnByClientRequestId: jest.fn(async () => existing) });
    const service = new AssistantService(repo, resolver);
    const result = await service.createTurn(scope, "conversation_1", actor,
      { message: "What is ready to finalize?", context, clientRequestId: "request_saved" });
    expect(result).toMatchObject({turnId:existing.turnId,assistantMessage:existing.assistantMessage});
    expect(repo.createFoundationTurn).not.toHaveBeenCalled();
  });

  test("context contract rejects oversized selected-record scope", () => {
    expect(() => assistantContextEnvelopeSchema.parse({
      ...context,
      selectedRecordIds: Array.from({ length: 101 }, (_, index) => `record_${index}`),
    })).toThrow();
  });

  test.each([false,true])('ordinary read replay checks row ownership with native projection retention %s', async retainProjection => {
    const {StaffOperationRegistry, defineStaffRead, StaffOperationError} = await import('../operations');
    const {z} = await import('zod');
    const {randomUUID} = await import('node:crypto');
    const registry = new StaffOperationRegistry(), reportId = randomUUID(), member = {...actor, organizationRole: 'member'};
    let reportOwner = actor.userId;
    const {listReadEvidence}=await import('../operations/readEvidence');
    const projected=()=>[{id:reportId,name:'private report value'}];
    registry.register(defineStaffRead({id: 'fixture.report', description: 'Get report', transports: [{method:'GET',path:'/api/fixture/:reportId'}],
      input: z.object({reportId:z.string().uuid()}).strict(), available: () => true,
      authorize: (a,i) => { if (a.userId !== reportOwner || i.reportId !== reportId) throw new StaffOperationError(403, 'Denied'); },
       retainProjection,evidence:listReadEvidence(async (a,ids)=>a.userId===reportOwner && ids.includes(reportId)?projected():[]),read: projected}));
    let saved: any;
    const conversation = makeConversation();
    const repo = makeRepo({listConversations: async () => [{...conversation, lastMessagePreview:'private report value'}],
      getConversation: async () => conversation, getTurnByClientRequestId: async () => saved,
      createFoundationTurn: async (input: any) => {
        const turnId=String(conversation.messages.length);
        const userMessage = {id:`u${turnId}`,turnId,role:'user',content:input.message}, assistantMessage = {id:`a${turnId}`,turnId,role:'assistant',content:input.response,cleanEvidence:input.cleanEvidence};
        (conversation.messages as unknown[]).push(userMessage, assistantMessage);
        const result = {turnId,conversation,userMessage,assistantMessage};
        if (input.clientRequestId === 'req_native') saved = result;
        return result;
      }});
    const decide = jest.fn(async ({observations}: any) => observations.length ? {kind:'complete',response:'private report value'} :
      {kind:'call_tools',calls:[{toolName:'application.dispatch', arguments:{operation:'fixture.report', arguments:{reportId}}}]});
    resolver.getCapabilities.mockResolvedValue({enabled:true, toolsEnabled:true, providerConfigured:true});
    const service = new AssistantService(repo,resolver,() => ({decide}),{resolveProvider: async () => ({enabled:true, provider:'openai',model:'synthetic'})},registry);
    const req = {message:'Read the report',context,clientRequestId:'req_native'};
    await service.createTurn(scope,conversation.id,member,req);
    expect(saved.assistantMessage.cleanEvidence.nativeChecks).toMatchObject([{kind:'nativeRead', operation:'fixture.report',receipt:{projection:{rows:[{ref:reportId}]}}}]);
    expect(saved.assistantMessage.cleanEvidence.observations).toEqual(retainProjection ? [expect.objectContaining({toolName:'fixture.report',data:projected()})] : []);
    expect(JSON.stringify(saved.assistantMessage.cleanEvidence.nativeChecks)).not.toContain('private report value');
    await expect(service.getConversation(scope,conversation.id,member)).resolves.toBe(conversation);
    decide.mockClear();
    await service.createTurn(scope,conversation.id,member,{message:'Continue',context});
    expect(decide.mock.calls[0][0].trustedObservations).toEqual(retainProjection ? [expect.objectContaining({toolName:'fixture.report',data:projected()})] : []);
    reportOwner = 'another-person'; decide.mockClear();
    expect(JSON.stringify(await service.getConversation(scope,conversation.id,member))).not.toContain('private report value');
    expect(JSON.stringify(await service.createTurn(scope,conversation.id,member,req))).not.toContain('private report value');
    expect(decide).not.toHaveBeenCalled();
    expect((await service.listConversations(scope))[0].lastMessagePreview).toBeNull();
  });

  test('older clean evidence needs durable proof that no tools ran', async () => {
    const authority = (await import('node:crypto')).createHash('sha256').update(JSON.stringify([scope.organizationId, actor.userId, null, actor.permissions])).digest('hex');
    const conversation = makeConversation({messages:[{role:'assistant',turnId:'turn',cleanEvidence:{version:1, authority, attachmentIds:[], observations:[]}}]});
    const noTools = jest.fn(async () => true);
    const service = new AssistantService(makeRepo({getConversation:async () => conversation, isHistoricalToolFreeTurn:noTools}),resolver);
    await expect(service.getConversation(scope,conversation.id,actor)).resolves.toBe(conversation);
    noTools.mockResolvedValue(false);
    expect((await service.getConversation(scope,conversation.id,actor)).messages.at(-1)).toMatchObject({historyWithheld:true});
  });

  test('reads without native evidence cannot replay, even if the model supplies a plausible row id', async () => {
    const {StaffOperationRegistry,defineStaffRead}=await import('../operations');
    const {z}=await import('zod'); const registry=new StaffOperationRegistry();
    registry.register(defineStaffRead({id:'fixture.no_receipt',description:'No historic row policy',input:z.object({id:z.string()}).strict(),transports:[{method:'GET',path:'/api/fixture'}],available:()=>true,authorize:()=>{},read:()=>[{id:'valid-looking'}]}));
    const staff={...actor,...scope,organizationRole:'member'};
    const result=await registry.readWithReceipt('fixture.no_receipt',staff,{id:'caller-proposed'});
    expect(result.receipt).toBeNull();await expect(registry.verifyReadReceipt('fixture.no_receipt',staff,result.receipt)).rejects.toThrow();
  });

  test('a normal native read is visible only on its creating response, never on reload or retry', async () => {
    const {StaffOperationRegistry,defineStaffRead}=await import('../operations');
    const {z}=await import('zod');
    const registry=new StaffOperationRegistry();
    const member={...actor,organizationRole:'member'};
    registry.register(defineStaffRead({id:'fixture.native_now',description:'Native staff fact',
      input:z.object({}).strict(),transports:[{method:'GET',path:'/api/native-now'}],
      available:()=>true,authorize:()=>{},read:async()=>({fact:'authorized current fact'})}));
    const conversation=makeConversation(); let saved:any;
    const repo=makeRepo({getConversation:async()=>conversation,getTurnByClientRequestId:async()=>saved,
      createFoundationTurn:async(input:any)=>{
        const turnId='fresh-turn';
        const userMessage={id:'fresh-user',conversationId:conversation.id,turnId,role:'user',content:input.message,attachments:[]};
        const assistantMessage={id:'fresh-answer',conversationId:conversation.id,turnId,role:'assistant',content:input.response,
          structuredCards:input.structuredCards,cleanEvidence:input.cleanEvidence};
        (conversation.messages as unknown[]).push(userMessage,assistantMessage);
        return saved={turnId,correlationId:input.correlationId,status:'responded',conversation,userMessage,assistantMessage};
      }});
    const decide=jest.fn(async({observations}:any)=>observations.length
      ? {kind:'complete',response:'authorized current fact'}
      : {kind:'call_tools',calls:[
        {toolName:'application.dispatch',arguments:{operation:'fixture.native_now',arguments:{unexpected:true}}},
        {toolName:'application.dispatch',arguments:{operation:'fixture.native_now',arguments:{}}},
      ]});
    resolver.getCapabilities.mockResolvedValue({enabled:true,toolsEnabled:true,providerConfigured:true});
    const service=new AssistantService(repo,resolver,()=>({decide}),
      {resolveProvider:async()=>({enabled:true,provider:'openai',model:'synthetic'})},registry);
    const req={message:'Read the native fact',context,clientRequestId:'fresh-request'};
    const first=await service.createTurn(scope,conversation.id,member,req);
    expect(first.assistantMessage.content).toBe('authorized current fact');
    expect(first.assistantMessage.historyWithheld).toBeUndefined();
    expect((await service.getConversation(scope,conversation.id,member)).messages.at(-1)?.historyWithheld).toBe(true);
    expect((await service.createTurn(scope,conversation.id,member,req)).assistantMessage.historyWithheld).toBe(true);
    expect(decide).toHaveBeenCalledTimes(2);
  });

  test('a native permission denial cannot be laundered by a later successful read', async () => {
    const {StaffOperationRegistry,defineStaffRead,StaffOperationError}=await import('../operations');
    const {z}=await import('zod');
    const registry=new StaffOperationRegistry(), member={...actor,organizationRole:'member'};
    registry.register(defineStaffRead({id:'fixture.denied_finance',description:'Protected finance fact',input:z.object({}).strict(),
      transports:[{method:'GET',path:'/api/denied-finance'}],available:()=>true,
      authorize:()=>{throw new StaffOperationError(403,'Finance access denied');},read:async()=>({balance:100})}));
    registry.register(defineStaffRead({id:'fixture.allowed_fact',description:'Allowed fact',input:z.object({}).strict(),
      transports:[{method:'GET',path:'/api/allowed-fact'}],available:()=>true,authorize:()=>{},read:async()=>({name:'Customer'})}));
    const conversation=makeConversation();
    const repo=makeRepo({getConversation:async()=>conversation,createFoundationTurn:async(input:any)=>{
      const turnId='denied-turn';
      const userMessage={id:'denied-user',conversationId:conversation.id,turnId,role:'user',content:input.message,attachments:[]};
      const assistantMessage={id:'denied-answer',conversationId:conversation.id,turnId,role:'assistant',content:input.response,
        structuredCards:input.structuredCards,cleanEvidence:input.cleanEvidence};
      (conversation.messages as unknown[]).push(userMessage,assistantMessage);
      return {turnId,correlationId:input.correlationId,status:'responded' as const,conversation,userMessage,assistantMessage};
    }});
    const decide=async({observations}:any)=>observations.length?{kind:'complete',response:'Sensitive balance is 100'}
      :{kind:'call_tools',calls:[
        {toolName:'application.dispatch',arguments:{operation:'fixture.denied_finance',arguments:{}}},
        {toolName:'application.dispatch',arguments:{operation:'fixture.allowed_fact',arguments:{}}},
      ]};
    resolver.getCapabilities.mockResolvedValue({enabled:true,toolsEnabled:true,providerConfigured:true});
    const service=new AssistantService(repo,resolver,()=>({decide}),
      {resolveProvider:async()=>({enabled:true,provider:'openai',model:'synthetic'})},registry);
    const first=await service.createTurn(scope,conversation.id,member,{message:'What is owed?',context});
    expect(first.assistantMessage.historyWithheld).toBe(true);
    expect(first.assistantMessage.content).toContain('cannot be verified');
  });

  test.each(['actor','tenant','turn','response'] as const)('fresh native read cannot authorize a changed %s', async changed => {
    const {StaffOperationRegistry,defineStaffRead}=await import('../operations');
    const {z}=await import('zod');
    const registry=new StaffOperationRegistry(), member={...actor,organizationRole:'member'};
    registry.register(defineStaffRead({id:'fixture.bound_read',description:'Native fact',input:z.object({}).strict(),
      transports:[{method:'GET',path:'/api/bound-read'}],available:()=>true,authorize:()=>{},read:async()=>({fact:'private fact'})}));
    const conversation=makeConversation();
    const repo=makeRepo({getConversation:async()=>conversation,createFoundationTurn:async(input:any)=>{
      const turnId='bound-turn';
      const userMessage={id:'bound-user',conversationId:conversation.id,turnId,role:'user',content:input.message,attachments:[]};
      const assistantMessage={id:'bound-answer',conversationId:conversation.id,turnId,role:'assistant',content:input.response,
        structuredCards:input.structuredCards,cleanEvidence:input.cleanEvidence};
      (conversation.messages as unknown[]).push(userMessage,assistantMessage);
      return {turnId,correlationId:input.correlationId,status:'responded' as const,
        conversation:changed==='tenant'?{...conversation,organizationId:'other-tenant'}:changed==='actor'?{...conversation,userId:'other-actor'}:conversation,
        userMessage,assistantMessage:changed==='turn'?{...assistantMessage,turnId:'other-turn'}
          :changed==='response'?{...assistantMessage,content:'different response'}:assistantMessage};
    }});
    const decide=async({observations}:any)=>observations.length?{kind:'complete',response:'private fact'}
      :{kind:'call_tools',calls:[{toolName:'application.dispatch',arguments:{operation:'fixture.bound_read',arguments:{}}}]};
    resolver.getCapabilities.mockResolvedValue({enabled:true,toolsEnabled:true,providerConfigured:true});
    const service=new AssistantService(repo,resolver,()=>({decide}),
      {resolveProvider:async()=>({enabled:true,provider:'openai',model:'synthetic'})},registry);
    if(changed==='actor') {
      await expect(service.createTurn(scope,conversation.id,member,{message:'Read fact',context}))
        .rejects.toMatchObject({code:'ASSISTANT_READ_HISTORY_FORBIDDEN'});
      return;
    }
    const answer=await service.createTurn(scope,conversation.id,member,{message:'Read fact',context});
    expect(answer.assistantMessage.historyWithheld).toBe(true);
  });

  test('saved native approval history checks bound review and current row access without calling the writer', async () => {
    const {verifyNativeHistory} = await import('../services/assistant/nativeHistoryAuthority');
    const {bindNativeReviewCards,makeNativeOperationCard} = await import('../services/assistant/execution/nativeOperationReview');
    const owner = {...scope,conversationId:'conversation',turnId:'turn'}, staff = {...scope,...actor,organizationRole:'member'};
    const snapshot = {version:'1', revision:'1', input:{}, effects:['Change draft'], preview:{summary:'Edit',details:{name:'private'}}};
    const operation = 'fixture.edit';
    const [card] = bindNativeReviewCards([makeNativeOperationCard(operation,snapshot)],owner);
    if (card.kind !== 'action_proposal') throw Error();
    const checks = [{kind:'review' as const,operation,proposalId:String(card.plan!.proposalId)}];
    const message = {turnId:'turn',structuredCards:[card]} as any;
    const registry = {authorizeSavedReview:jest.fn(async () => {}), authorizeCompletedReview:jest.fn(async () => {}), authorizeMinimalCompletion:jest.fn(async () => undefined), execute:jest.fn()};
    await verifyNativeHistory(checks,message,staff,owner.conversationId,registry as any);
    // A pending review must reauthorize the actual inputs and row in the
    // native preview; there need not be a successful execution receipt yet.
    expect(registry.authorizeCompletedReview).not.toHaveBeenCalled();
    registry.authorizeSavedReview.mockRejectedValueOnce(new Error('no longer owner'));
    await expect(verifyNativeHistory(checks,message,staff,owner.conversationId,registry as any)).rejects.toThrow();
    await expect(verifyNativeHistory([],message,staff,owner.conversationId,registry as any)).rejects.toThrow();
    registry.authorizeSavedReview.mockRejectedValueOnce(new Error('snapshot changed'));
    const plan = {action:'native.reviewed_operation',commandVersion:'1',status:'awaiting_confirmation',sanitizedArguments:card.plan};
    const lookup = jest.fn(async () => plan);
    const restore = () => verifyNativeHistory(checks,message,staff,owner.conversationId,registry as any,lookup);
    await expect(restore()).rejects.toThrow();
    expect(lookup).toHaveBeenCalledWith({...owner,proposalId:checks[0].proposalId});
    registry.authorizeSavedReview.mockClear();
    plan.status='succeeded';
    await restore();
    expect(registry.authorizeCompletedReview).toHaveBeenCalledWith(operation,staff,snapshot);
    registry.authorizeCompletedReview.mockRejectedValueOnce(new Error('access revoked'));
    await expect(restore()).rejects.toThrow();
    lookup.mockResolvedValueOnce({...plan,sanitizedArguments:{...card.plan,operation:'other'}});
    await expect(restore()).rejects.toThrow();
    expect(registry.authorizeSavedReview).not.toHaveBeenCalled();
    expect(registry.execute).not.toHaveBeenCalled();
  });

  test.each([['orders.list','orderNumber','10482'],['quotes.list','quoteNumber','Acme']])('%s validation, search, and saved review survive reload without retaining search text', async (operation,field,search) => {
    const {z} = await import('zod');
    const {StaffOperationRegistry,defineStaffRead,defineStaffProtected} = await import('../operations');
    const {createCleanCapabilityGateway} = await import('../services/assistant/cleanCapabilityGateway');
    const {bindNativeReviewCards} = await import('../services/assistant/execution/nativeOperationReview');
    const {randomUUID,createHash} = await import('node:crypto');
    const registry = new StaffOperationRegistry(), turnId=randomUUID(), conversationId='conversation_1';
    const row={id:randomUUID(),[field]:'10482',company:'Acme'}, other={id:randomUUID(),[field]:'20123',company:'Acme'};
    let rows=[row];
    const policy={available:()=>true,authorize:()=>{}}, listInput=z.object({search:z.string()}).strict();
    const matching = (search='') => rows.filter(r=>r.company.includes(search)||r[field]===search);
    if (operation==='orders.list') {
      const {orderListContract}=await import('../operations/orders');
      registry.register(orderListContract(async (org,input,_media,ids)=>org===scope.organizationId?matching(input.search).filter(r=>!ids||ids.includes(r.id)):[]));
    } else {
      const {quoteListOperation}=await import('../operations/quotes');
      const {storage}=await import('../storage');
      jest.spyOn(storage,'getUserQuotes').mockImplementation(async (org,user,filters)=> org===scope.organizationId && user===scope.userId ? matching(filters?.search).filter(r=>!filters?.onlyIds || filters.onlyIds.includes(r.id)) as any : []);
      registry.register(quoteListOperation);
    }
    const writer=jest.fn(async()=>{});
    registry.register(defineStaffProtected({...policy,id:'fixture.review',description:'Review',input:z.object({id:z.string().uuid()}).strict(),transports:[{method:'POST',path:'/api/test/review'}],
      effects:['Edit'],version:'1',preview:()=>({summary:'Edit',details:{},revision:'1'}),execute:writer}));
    const checks:any[]=[], gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry,recordHistoryCheck:c=>checks.push(c)});
    const member={...actor,organizationRole:'member'};
    const call=(toolName:string,args:any)=>gateway.execute({toolName,arguments:args,context:{scope,actor:member,permissions:actor.permissions,conversationId,context,goal:'Review the matching record',correlationId:turnId}});
    await call('application.discover',{query:operation});
    const validation=await call('application.dispatch',{operation,arguments:{search:123}});
    expect(validation.status).toBe('rejected');expect(checks.map(c=>c.kind)).toEqual(['catalogEntries']);
    const searchResult=await call('application.dispatch',{operation,arguments:{search}});
    expect(searchResult.result?.data).toEqual([row]);
    const review=await call('application.dispatch',{operation:'fixture.review',arguments:{id:row.id}});
    const cards=bindNativeReviewCards(review.presentation!.cards,{...scope,turnId,conversationId});
    const authority=createHash('sha256').update(JSON.stringify([scope.organizationId,actor.userId,member.organizationRole,actor.permissions])).digest('hex');
    const conversation=JSON.parse(JSON.stringify(makeConversation({messages:[{role:'user',conversationId,turnId,content:'Review the matching record'},
      {role:'assistant',conversationId,turnId,content:'Review ready',structuredCards:cards,cleanEvidence:{version:2,authority,nativeChecks:checks,observations:[],attachmentIds:[]}}]})));
    const service=new AssistantService(makeRepo({getConversation:async()=>conversation}),resolver,undefined,undefined,registry);
    expect(checks.find(c=>c.kind==='nativeRead')?.receipt.projection.rows).toEqual([{ref:row.id,fingerprint:expect.any(String)}]);
    expect(JSON.stringify(checks)).not.toContain('Acme');
    const authorized = await service.getConversation(scope,conversationId,member);
    expect(authorized.messages.at(-1)?.structuredCards).toEqual(cards);
    expect(authorized.messages.at(-1)?.content).not.toBe('Review ready');
    rows.push(other);
    registry.register(defineStaffRead({...policy,id:'other.added',input:listInput,description:'Unrelated',transports:[{method:'GET',path:'/api/test/other'}],read:()=>[]}));
    await expect(service.getConversation(scope,conversationId,member)).resolves.toEqual(authorized);
    rows=[other];expect((await service.getConversation(scope,conversationId,member)).messages.at(-1)).toMatchObject({historyWithheld:true,structuredCards:[]});
    expect(writer).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });

  test('saved-report list supplies its own replay policy independent of order and quote search', async () => {
    const {savedReportOperations}=await import('../services/savedReportOperations');
    const {StaffOperationRegistry}=await import('../operations');
    const {randomUUID}=await import('node:crypto');
    const staff={...actor,...scope,organizationRole:'admin'}, now=new Date();
    const row={id:randomUUID(),ownerUserId:staff.userId,title:'Confidential report',organizationId:staff.organizationId,dataSnapshotAt:now,createdAt:now,updatedAt:now};
    const rows=[row];
    const listForOwner=jest.fn(async (org:string,user:string,_archived?:boolean,ids?:string[])=>rows.filter(r=>r.organizationId===org && r.ownerUserId===user && (!ids||ids.includes(r.id))));
    const registry=new StaffOperationRegistry();registry.register(savedReportOperations({listForOwner} as any).list);
    const {receipt}=await registry.readWithReceipt('reports.saved_list',staff,{});
    expect(receipt?.projection.rows).toMatchObject([{ref:row.id}]);expect(JSON.stringify(receipt)).not.toContain(row.title);
    rows.push({...row,id:randomUUID()});
    await registry.verifyReadReceipt('reports.saved_list',staff,receipt);
    expect(listForOwner).toHaveBeenLastCalledWith(staff.organizationId,staff.userId,true,[row.id]);
    for(const changed of [{userId:'another'},{organizationId:'another'}]) await expect(registry.verifyReadReceipt('reports.saved_list',{...staff,...changed},receipt)).rejects.toThrow();
    row.ownerUserId='new-owner';await expect(registry.verifyReadReceipt('reports.saved_list',staff,receipt)).rejects.toThrow();
  });
});
