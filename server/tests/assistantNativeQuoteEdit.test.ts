import { afterEach, beforeAll, beforeEach, describe, expect, jest, test } from "@jest/globals";
import express from "express";
import request from "supertest";
import { getTableColumns, type SQL } from "drizzle-orm";
import { PgDialect, type AnyPgTable } from "drizzle-orm/pg-core";
import { aiAuditEvents, aiContextSnapshots, aiConversations, aiMessageAttachments, aiMessages, aiToolExecutions, aiTurns, assistantQuoteIntakeSessions, auditLogs, organizations, quoteLineItems, quotes } from "@shared/schema";
import { assistantContextEnvelopeSchema } from "@shared/assistantContracts";
import { resolveAssistantActorAuthority } from "../services/assistant/actorAuthorityResolver";
import { ExecutionPlanningService } from "../services/assistant/execution/executionPlanningService";
import { createQuoteDraftUpdateExecutionCommand } from "../services/assistant/execution/quoteDraftUpdateExecutionCommand";
import { createQuoteDraftUpdateCommandDefinition } from "../services/assistant/execution/quoteDraftUpdateCommand";
import type { ExecutionActorScope, ExecutionCommandResult, ExecutionConfirmationRecord, ExecutionPlanRecord, ExecutionPlanRepository } from "../services/assistant/execution/types";
import type { AssistantOperatorTrustedContext } from "../services/assistant/operatorRuntime";
import type { AssistantRepository } from "../services/assistant/assistantService";
import type { AssistantOperatorDecisionProvider } from "../services/assistant/operatorRuntime";

// Unit/contract test, NOT a PostgreSQL rehearsal: only persistence is synthetic.
// The tool, proposal builder, intake dispatcher, GO executor, native editor save,
// canonical editable transaction, aggregate totals, and validation are real.
// Unknown persistence/pricing operations fail closed; there is no DB/provider URL.
// Tool arguments are supplied deterministically; provider interpretation is not tested.
type Row = Record<string, any>;
let tables = new Map<AnyPgTable, Row[]>();
const locks: AnyPgTable[] = [];
const dialect = new PgDialect();
const clone = <T,>(value: T): T => structuredClone(value);
const rows = (table: AnyPgTable) => {
  const result = tables.get(table);
  if (!result) throw new Error("Unexpected table in isolated label-edit test");
  return result;
};

// Supports only the AND/equality predicates this scenario actually uses. This
// does not replace PostgreSQL authorization or locking; it asserts that real
// services emit their tenant/record/status predicates at the storage boundary.
function matching(table: AnyPgTable, predicate: SQL): Row[] {
  const query = dialect.sqlToQuery(predicate);
  const terms = Array.from(query.sql.matchAll(/"[^"]+"\."([^"]+)" = \$(\d+)/g));
  if (!terms.length || query.sql.replace(/"[^"]+"\."[^"]+" = \$\d+|\band\b|[()\s]/g, "")) {
    throw new Error(`Unsupported synthetic predicate: ${query.sql}`);
  }
  const columns = getTableColumns(table);
  return rows(table).filter((row) => terms.every(([, column, index]) => {
    const key = Object.keys(columns).find((key) => columns[key].name === column);
    if (!key) throw new Error(`Unknown predicate column: ${column}`);
    return row[key] === query.params[Number(index) - 1];
  }));
}

const turnInsertTables: AnyPgTable[] = [aiTurns, aiMessages, aiToolExecutions, aiAuditEvents, aiContextSnapshots];
const fakeDb = {
  execute: async (statement: SQL) => { expect(dialect.sqlToQuery(statement).sql).toContain('pg_advisory_xact_lock'); },
  select: (projection?: {sequence?: SQL}) => ({ from: (table: AnyPgTable) => {
    let selected: Row[] = [];
    const query = {
      where: (predicate: SQL) => {
        selected = table === aiMessageAttachments && !rows(table).length ? [] : matching(table, predicate);
        if (table === aiMessages && projection?.sequence) selected = [{sequence: Math.max(0, ...selected.map(r => r.sequence))}];
        return query;
      },
      orderBy: (order: SQL) => { expect(dialect.sqlToQuery(order).sql).toMatch(/"sequence" desc/i); selected.sort((a,b) => b.sequence - a.sequence); return query; },
      for: (mode: string) => { expect(mode).toBe("update"); locks.push(table); return query; },
      limit: (count: number) => { selected = selected.slice(0,count); return query; },
      then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve(clone(selected)).then(resolve, reject),
    };
    return query;
  } }),
  insert: (table: AnyPgTable) => ({ values: (values: Row) => {
    if (table !== assistantQuoteIntakeSessions && table !== auditLogs && !turnInsertTables.includes(table)) throw new Error("Unexpected insert");
    let inserted: Row | undefined;
    const perform = () => {
      inserted ??= { id: `synthetic_${rows(table).length + 1}`, createdAt: now, status: "draft", ...clone(values) };
      if (!rows(table).includes(inserted)) rows(table).push(inserted);
      return [clone(inserted)];
    };
    return {
      returning: async () => perform(),
      then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(perform).then(resolve, reject),
    };
  } }),
  update: (table: AnyPgTable) => ({ set: (values: Row) => ({ where: (predicate: SQL) => {
    // A subsequent ordinary editor discount change uses the real aggregate
    // calculator. Permit only its exact persisted totals, not arbitrary writes.
    if (table !== assistantQuoteIntakeSessions && table !== aiConversations && !(table === quotes &&
      Object.keys(values).sort().join(",") === "subtotal,taxAmount,taxableSubtotal,totalPrice")) {
      throw new Error("Unexpected direct update");
    }
    let applied: Row[] | undefined;
    const perform = () => {
      if (!applied) {
        applied = matching(table, predicate);
        for (const row of applied) Object.assign(row, clone(values));
      }
      return clone(applied);
    };
    return {
      returning: async () => perform(),
      then: (resolve: (value: Row[]) => unknown, reject: (error: unknown) => unknown) => Promise.resolve().then(perform).then(resolve, reject),
    };
  } }) }),
  transaction: async <T,>(callback: (tx: object) => Promise<T>): Promise<T> => {
    const before = new Map<AnyPgTable, Row[]>();
    tables.forEach((values, table) => before.set(table, clone(values)));
    try { return await callback(fakeDb); }
    catch (error) { tables = before; throw error; }
  },
};

function readQuote(organizationId: string, quoteId: string) {
  const row = rows(quotes).find((quote) => quote.organizationId === organizationId && quote.id === quoteId);
  return row ? clone({ ...row, lineItems: rows(quoteLineItems).filter((line) => line.quoteId === row.id) }) : undefined;
}
const updateQuote = jest.fn(async (organizationId: string, quoteId: string, changes: Row) => {
  const row = rows(quotes).find((quote) => quote.organizationId === organizationId && quote.id === quoteId);
  if (!row) throw new Error("Synthetic quote not found");
  Object.assign(row, clone(changes));
  return clone(row);
});
const priceLineItem = jest.fn(async () => { throw new Error("A label edit must not reprice historical lines"); });

jest.unstable_mockModule("../db", () => ({ db: fakeDb, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const getQuoteById = jest.fn(async (org: string, id: string) => readQuote(org, id));
jest.unstable_mockModule("../storage", () => ({ storage: { getQuoteById } }));
jest.unstable_mockModule("../storage/quotes.repo", () => ({ QuotesRepository: class {
  updateQuote = updateQuote;
  getQuoteById = async (org: string, id: string) => readQuote(org, id);
} }));
jest.unstable_mockModule("../services/pricing/PricingService", () => ({ priceLineItem, inspectProductPricing: priceLineItem, evaluatePricingPreviewFromTree: priceLineItem, getPbv2PricingVariableDefinitions: priceLineItem, loadCurrentPbv2DraftTreeVersion: priceLineItem, readablePbv2TreeVersionId: priceLineItem, ProductPricingReadError: Error }));
jest.unstable_mockModule("../tenantContext", () => ({ DEFAULT_ORGANIZATION_ID: "org_synthetic", getRequestOrganizationId: (req: { organizationId: string }) => req.organizationId }));

let intake: typeof import("../services/assistant/quoteDraftIntakeService").quoteDraftIntakeService;
let registerQuoteRoutes: typeof import("../routes/quotes.routes").registerQuoteRoutes;
beforeAll(async () => {
  ({ quoteDraftIntakeService: intake } = await import("../services/assistant/quoteDraftIntakeService"));
  ({ registerQuoteRoutes } = await import("../routes/quotes.routes"));
});

const now = new Date("2026-11-20T12:00:00.000Z");
const context = assistantContextEnvelopeSchema.parse({ contextVersion: "v1", route: "/quotes/quote_synthetic", pageTitle: "Quote QT-9001", entityType: "quote", entityId: "quote_synthetic", selectedRecordIds: [], activeFilters: [], capturedAt: now.toISOString(), unsavedChanges: false });
function actor(role = "employee", organizationId = "org_synthetic", userId = "user_synthetic"): ExecutionActorScope {
  const authority = resolveAssistantActorAuthority({ actorUserId: userId, organizationId, organizationRole: role, authenticationSource: "authenticated_request", tenantSource: "tenant_context" });
  return { organizationId, userId, organizationRole: authority.organizationRole, authorityStatus: authority.status, permissions: authority.grants, environment: "test" };
}
const scope = actor();
const edit = { quoteId: '024abefa-2644-4580-8b30-294557418ea9', header: { label: "Synthetic draft label after review" } };
const nativeBody = { expectedRevision: 7, header: edit.header, lines: { update: [], create: [], delete: [] } };

function seed() {
  tables = new Map<AnyPgTable, Row[]>([
    [quotes, [{ id: edit.quoteId, organizationId: scope.organizationId, userId: scope.userId, quoteNumber: 9001, displayNumber: "QT-9001", status: "draft", revision: 7, label: "Original synthetic label", customerId: null, contactId: null, customerName: "Synthetic walk-in", subtotal: "25.00", taxableSubtotal: "25.00", taxRate: "0", taxAmount: "0.00", discountAmount: "0", shippingCents: 0, totalPrice: "25.00", convertedToOrderId: null, validUntil: null }]],
    [quoteLineItems, [{ id: "line_synthetic", quoteId: edit.quoteId, productId: "product_synthetic", productName: "Synthetic historical Product", quantity: 1, width: "12", height: "12", status: "active", linePrice: "25.00", isTaxableSnapshot: true, pbv2TreeVersionId: "historical_locked_tree", pbv2SnapshotJson: { version: "historical", selectedOptions: [{ optionName: "Finish", value: "Gloss" }] }, optionSelectionsJson: { selected: { finish: "gloss" } }, overridePriceCents: null, specsJson: {} }]],
    [organizations, [{ id: scope.organizationId }]], [assistantQuoteIntakeSessions, []], [auditLogs, []],
  ]);
  locks.length = 0;
}
beforeEach(() => { seed(); jest.clearAllMocks(); });

function planStore(): ExecutionPlanRepository {
  const plans = new Map<string, ExecutionPlanRecord>();
  const confirmations: ExecutionConfirmationRecord[] = [];
  const completed = new Map<string, ExecutionCommandResult>();
  return {
    create: async (plan) => { plans.set(plan.id, clone(plan)); return plan; },
    get: async (actor, id) => { const plan = plans.get(id); return plan?.organizationId === actor.organizationId && plan.userId === actor.userId ? clone(plan) : null; },
    update: async (plan, version) => { if (plans.get(plan.id)?.version !== version) return null; plans.set(plan.id, clone(plan)); return plan; },
    createConfirmation: async (confirmation) => { confirmations.push(clone(confirmation)); },
    consumeConfirmation: async (input) => {
      const found = confirmations.find((confirmation) => confirmation.planId === input.planId && confirmation.organizationId === input.organizationId && confirmation.userId === input.userId && confirmation.tokenHash === input.tokenHash);
      if (!found || found.expiresAt <= input.now) return "invalid";
      if (found.usedAt) return "already_used";
      found.usedAt = input.now; return "consumed";
    },
    acquireIdempotency: async ({ plan }) => { const result = completed.get(plan.id); return result ? { kind: "completed", result } : { kind: "acquired" }; },
    completeIdempotency: async ({ plan, result }) => { completed.set(plan.id, result); },
    recordAudit: async () => undefined, recordSteps: async () => undefined,
  };
}

function executionService() {
  // Mirror production route composition, including metadata's allowedRoles.
  const metadata = createQuoteDraftUpdateCommandDefinition(intake);
  const command = { ...createQuoteDraftUpdateExecutionCommand(intake), allowedRoles: metadata.allowedRoles };
  return new ExecutionPlanningService(planStore(), { get: (name) => name === command.name ? command : undefined, list: () => [command] }, { now: () => now, allowProductionExecution: true });
}

async function review() {
  // Build the persisted pre-migration session to verify historical GO, not as
  // an ordinary chat entry point.
  const conversationId = 'conversation_synthetic';
  const {quoteEditorOperationService,quoteEditorRequestSchema} = await import('../services/assistant/quoteEditorOperationService');
  const prepared = await quoteEditorOperationService.prepare({...scope,conversationId,request:quoteEditorRequestSchema.parse(edit)});
  const args = {quoteId:prepared.quote.id,quoteIntakeSessionId:prepared.quoteIntakeSessionId,proposalFingerprint:prepared.proposalFingerprint,expectedQuoteFingerprint:prepared.expectedQuoteFingerprint};
  const service = executionService();
  const plan = await service.createPlan(scope, { conversationId, commandName: "quotes.update_draft", arguments: args, context });
  const issued = await service.issueConfirmation(scope, plan.id, plan.version);
  const go = (current = scope, token = issued.token) => service.confirmAndExecute(current, { planId: plan.id, expectedVersion: issued.plan.version, token, context });
  return { prepared, plan, issued, service, go };
}

function nativeApp(role = "employee", organizationId = scope.organizationId, authenticated = true) {
  const app = express(); app.use(express.json());
  registerQuoteRoutes(app, {
    isAuthenticated: (req: any, res: any, next: any) => { if (!authenticated) return res.sendStatus(401); req.user = { id: scope.userId }; next(); },
    tenantContext: (req: any, _res: any, next: any) => { req.organizationId = organizationId; req.orgRole = role; next(); },
    isAdmin: (_req: any, _res: any, next: any) => next(),
  });
  return app;
}

describe("ordinary model-driven turns through the real Quote dispatcher", () => {
  afterEach(() => { jest.restoreAllMocks(); });
  const owner = { organizationId: scope.organizationId, userId: scope.userId };
  const conversationId = "conversation_synthetic";
  const staff = { userId: owner.userId, email: null, organizationRole:'employee', ipAddress: null, userAgent: null, permissions: scope.permissions };
  const dispatch = (operation: string, args: Record<string, unknown>) => ({ kind: "call_tools" as const, calls: [{ toolName: "application.dispatch", arguments: { operation, arguments: args } }] });

  async function ordinaryService(decide: AssistantOperatorDecisionProvider["decide"]) {
    const { AssistantService } = await import("../services/assistant/assistantService");
    const { DrizzleAssistantRepository } = await import('../storage/assistant.repo');
    const persistence = new DrizzleAssistantRepository();
    for (const table of [...turnInsertTables, aiConversations, aiMessageAttachments]) tables.set(table, []);
    const repo = {
      createConversation: async input => {
        const conversation = { ...input, id: conversationId, title: input.title ?? 'New chat', status: 'active' as const, lastActivityAt: now, createdAt: now, updatedAt: now };
        rows(aiConversations).push({...conversation, orgId: owner.organizationId});
        return conversation;
      },
      withTurnReservation: (_key, run) => run(new AbortController().signal),
      getConversation: persistence.getConversation.bind(persistence),
      createFoundationTurn: jest.fn<AssistantRepository['createFoundationTurn']>(persistence.createFoundationTurn.bind(persistence)),
    } satisfies Pick<AssistantRepository, "createConversation" | "getConversation" | "createFoundationTurn" | "withTurnReservation">;
    const service = new AssistantService(repo as unknown as AssistantRepository,
      { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) },
      () => ({ decide }), { resolveProvider: async () => ({ enabled: true, provider: "openai", endpoint: "https://provider.invalid", apiKey: "synthetic", model: "gpt-4o-mini", providerMode: "printershero_managed" }) } as any, (await import('../operations')).staffOperationsFor(nativeApp()));
    expect(await service.createConversation(owner, {})).toMatchObject({ operatorMode: "model_driven_v1" });
    return { service, repo };
  }

  test("reads the scoped editor, prepares the requested change, and reloads the bound GO card without editing the quote", async () => {
    const original = clone(rows(quotes));
    const lines = clone(rows(quoteLineItems));
    const { service, repo } = await ordinaryService(async ({ observations, toolCatalog }) => {
      expect(toolCatalog.map(tool => tool.name).sort()).toEqual(["application.discover", "application.dispatch", "application.inspect"]);
      if (!observations.length) return dispatch("quotes.inspect_editor", { quoteId: edit.quoteId });
      expect(observations[0]).toMatchObject({ toolName: "quotes.inspect_editor", status: "succeeded", result: { data: { id: edit.quoteId, revision: 7, label: original[0].label } } });
      if (observations.length > 1) return {kind:'complete',response:'Review the proposed label change.'};
      return dispatch("quotes.editor_save", edit);
    });
    const turn = await service.createTurn(owner, conversationId, staff, { message: `Review this quote and change its label to ${edit.header.label}.`, context, attachmentIds: [] });
    expect(getQuoteById).toHaveBeenCalledWith(owner.organizationId, edit.quoteId);
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ ...owner, conversationId, mode: "model_driven_v1" }));
    expect(rows(assistantQuoteIntakeSessions)).toEqual([]);
    const reloaded = await service.getConversation(owner, conversationId, staff);
    const stored = reloaded.messages.find(message => message.role === "assistant" && message.turnId === turn.turnId);
    expect(stored?.structuredCards).toEqual(turn.assistantMessage.structuredCards);
    expect(stored?.structuredCards).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "action_proposal", plan: expect.objectContaining({ action: 'native.reviewed_operation', operation:'quotes.editor_save' }) }),
    ]));
    expect(rows(quotes)).toEqual(original);
    expect(rows(quoteLineItems)).toEqual(lines);
    expect(rows(auditLogs)).toEqual([]);
    expect(updateQuote).not.toHaveBeenCalled();
    expect(priceLineItem).not.toHaveBeenCalled();
  });

  test('reloaded financial review stays with the human on every provider request', async () => {
    const { CleanAssistantOperatorDecisionProvider } = await import('../services/assistant/operatorDecisionProvider');
    const { readNativeReview } = await import('../services/assistant/execution/nativeOperationReview');
    const requests: string[] = [];
    const provider = new CleanAssistantOperatorDecisionProvider(owner.organizationId, {
      generateJson: async (request: unknown) => {
        requests.push(JSON.stringify(request));
        return {rawText: JSON.stringify(requests.length === 1 ? dispatch('quotes.editor_save', edit) : {kind:'complete',response:'No changes made.'})};
      },
    } as any, {resolveProvider: async () => ({enabled:true,provider:'openai',endpoint:'https://provider.invalid',apiKey:'synthetic',model:'gpt-4o-mini'})} as any);
    const {service} = await ordinaryService(input => provider.decide(input));
    const send = (message: string) => service.createTurn(owner, conversationId, staff, {message,context,attachmentIds:[]});
    const turn = await send('Prepare the quote change.');
    const reload = async () => (await service.getConversation(owner, conversationId, staff)).messages.find(m => m.role === 'assistant' && m.turnId === turn.turnId)!;
    const stored = await reload();
    expect(stored).toEqual(turn.assistantMessage);
    const persisted = rows(aiMessages).find(m => m.id === stored.id)!;
    expect(persisted.content).toMatch(/quote.*25\.00/i);
    expect(persisted.content).toMatch(/GO/);
    expect(persisted.content).not.toContain('quotes.editor_save');
    expect(stored.content).toBe(persisted.content);
    const card = stored.structuredCards?.find((c:any) => c.kind === 'action_proposal') as any;
    const review = readNativeReview(card.plan, {...owner,conversationId,turnId:turn.turnId});
    expect(review.snapshot.preview.details).toMatchObject({totalCentsAfter:2500});
    expect(review.snapshot.preview.summary).toContain('25.00');
    expect(stored.cleanEvidence).toMatchObject({nativeChecks:[{kind:'review',operation:'quotes.editor_save',proposalId:review.proposalId}], observations:[]});
    const privateValues = ['25.00','totalCentsAfter',edit.header.label,edit.quoteId,review.proposalFingerprint,review.snapshot.revision];
    for (const value of privateValues) expect(JSON.stringify(stored.cleanEvidence)).not.toContain(value);
    await send('What happened?');
    // Older turns collapsed the evidence to a blocked marker. Neither the
    // assistant prose nor the outer card copy is independently verifiable.
    const unverified = 'Old assistant-only confidential note';
    persisted.content = unverified;
    persisted.operatorEvidence = {...persisted.operatorEvidence, nativeChecks:[{kind:'blocked'}]};
    Object.assign(persisted.structuredCards[0], {title:unverified, summary:unverified});
    const projected = await reload();
    expect(projected.content).toBe(stored.content);
    expect(JSON.stringify(projected)).not.toContain(unverified);
    expect(persisted.content).toBe(unverified);
    await send('Continue.');
    expect(requests).toHaveLength(3);
    for (const request of requests.slice(1)) {
      expect(request).toContain('Prepare the quote change.');
      expect(JSON.parse(request).conversationMessages[1]).toEqual({role:'assistant',content:'Prepared quotes.editor_save for human review. This turn did not execute it.'});
      for (const value of [...privateValues,review.proposalId,unverified,stored.content]) expect(request).not.toContain(value);
    }
    rows(quotes)[0].revision++;
    await expect(reload()).rejects.toMatchObject({code:'ASSISTANT_READ_HISTORY_FORBIDDEN'});
    await expect(send('Check again.')).rejects.toMatchObject({code:'ASSISTANT_READ_HISTORY_FORBIDDEN'});
    expect(requests).toHaveLength(3);
    // With no independently bound review left, even the human sees only a redaction.
    persisted.structuredCards = [];
    const redacted = await reload();
    expect(redacted.content).toMatch(/source access cannot be verified/i);
    expect(JSON.stringify(redacted)).not.toContain(unverified);
    expect(redacted.structuredCards).toEqual([]);
    expect(updateQuote).not.toHaveBeenCalled();
  });

  test("a valid foreign quote ID cannot disclose the other tenant's editor", async () => {
    const foreign = { ...rows(quotes)[0], id: "quote_foreign", organizationId: "org_foreign", label: "Foreign-only quote label" };
    rows(quotes).push(foreign);
    const decide = jest.fn<AssistantOperatorDecisionProvider["decide"]>(async ({ observations }) => {
      if (!observations.length) return dispatch("quotes.inspect_editor", { quoteId: foreign.id });
      expect(observations[0]).toMatchObject({ toolName: "quotes.inspect_editor", status: "rejected" });
      expect(JSON.stringify(observations)).not.toContain(foreign.label);
      return { kind: "complete", response: "That quote was not available." };
    });
    const { service } = await ordinaryService(decide);
    const turn = await service.createTurn(owner, conversationId, staff, { message: `Read quote ${foreign.id}.`, context, attachmentIds: [] });
    expect(getQuoteById).toHaveBeenCalledWith(owner.organizationId, foreign.id);
    expect(turn.assistantMessage.content).toBe("That quote was not available.");
    expect(JSON.stringify(turn)).not.toContain(foreign.label);
    expect(rows(assistantQuoteIntakeSessions)).toEqual([]);
    expect(updateQuote).not.toHaveBeenCalled();
  });

  test("a provider failure produces a failed turn without preparing or editing a quote", async () => {
    const original = clone(rows(quotes));
    const { service, repo } = await ordinaryService(async () => { throw new Error("Provider unavailable"); });
    const result = await service.createTurn(owner, conversationId, staff, { message: "Change the quote label.", context, attachmentIds: [] });
    expect(result.status).toBe("failed");
    expect(repo.createFoundationTurn).toHaveBeenCalledWith(expect.objectContaining({ mode: "model_driven_v1", status: "failed", structuredCards: [expect.objectContaining({kind: "tool_warning"})] }));
    expect(rows(quotes)).toEqual(original);
    expect(rows(assistantQuoteIntakeSessions)).toEqual([]);
    expect(updateQuote).not.toHaveBeenCalled();
  });
});

describe("native Quote label edit through quotes.editor_save and protected quotes.update_draft", () => {
  test("matches the ordinary editor route after GO, preserves historical lines, and replays without a second write", async () => {
    const originalLines = clone(rows(quoteLineItems));
    // Normal application operation runs without constructing an AI tool/plan.
    await request(nativeApp()).patch(`/api/quotes/${edit.quoteId}/editor-save`).send(nativeBody).expect(200);
    const nativeQuote = clone(rows(quotes)[0]);
    const nativeAudit = clone(rows(auditLogs));
    expect(rows(assistantQuoteIntakeSessions)).toEqual([]);
    seed(); updateQuote.mockClear();

    const reviewed = await review();
    expect(reviewed.plan.preview.sideEffects).toContain("label: Original synthetic label → Synthetic draft label after review.");
    expect(reviewed.plan.preview.quoteDraftUpdate).toMatchObject({ totalCentsBefore: 2500, totalCentsAfter: 2500, downstreamActionsExcluded: ["order_creation", "production_job_creation", "inventory_reservation", "invoice_creation", "email_sending", "quote_acceptance_or_conversion"] });
    expect(rows(quotes)[0].label).toBe("Original synthetic label");
    expect(updateQuote).not.toHaveBeenCalled();
    expect(rows(auditLogs)).toEqual([]);
    await expect(reviewed.go(scope, "GO")).rejects.toMatchObject({ code: "INVALID_CONFIRMATION" });
    expect(updateQuote).not.toHaveBeenCalled();

    const executed = await reviewed.go();
    expect(executed.plan.status).toBe("succeeded");
    expect(executed.result).toMatchObject({ status: "succeeded", details: { quote: { id: edit.quoteId, displayNumber: "QT-9001", totalCents: 2500, sourceLink: `/quotes/${edit.quoteId}` } } });
    expect(rows(quotes)[0]).toEqual(nativeQuote);
    expect(rows(auditLogs)).toEqual(nativeAudit);
    expect(rows(auditLogs)[0]).toMatchObject({ organizationId: scope.organizationId, userId: scope.userId, actionType: "UPDATE", entityType: "quote", entityId: edit.quoteId });
    expect(updateQuote).toHaveBeenCalledTimes(1);
    expect(updateQuote).toHaveBeenCalledWith(scope.organizationId, edit.quoteId, edit.header);
    expect(rows(assistantQuoteIntakeSessions)[0].status).toBe("created");
    expect(rows(quoteLineItems)).toEqual(originalLines);
    expect(priceLineItem).not.toHaveBeenCalled();
    expect(locks).toContain(quotes);
    expect(locks).toContain(assistantQuoteIntakeSessions);
    expect((await reviewed.go()).result).toEqual(executed.result);
    expect(updateQuote).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])("rejects a new plan for an applied proposal after a native change (simulated conversion: %s), but replays the original plan's historical result", async (converted) => {
    const reviewed = await review();
    const executed = await reviewed.go();
    const historicalResult = clone(executed.result);
    expect(historicalResult).toMatchObject({ status: "succeeded", details: { quote: { totalCents: 2500 } } });

    // An actual subsequent native editor save changes the label and total using
    // the shared calculator, without going through the assistant proposal.
    await request(nativeApp()).patch(`/api/quotes/${edit.quoteId}/editor-save`).send({
      ...nativeBody, header: { label: "Later native label", discountAmount: 5 },
    }).expect(200);
    expect(rows(quotes)[0]).toMatchObject({ label: "Later native label", totalPrice: "20.00" });
    expect(updateQuote).toHaveBeenCalledTimes(2);
    if (converted) {
      // Fixture the state left by an intervening conversion. This deliberately
      // does NOT exercise Order conversion or claim PostgreSQL workflow parity.
      Object.assign(rows(quotes)[0], { status: "active", convertedToOrderId: "order_synthetic", revision: 8 });
    }
    const currentQuote = clone(rows(quotes));
    const currentLines = clone(rows(quoteLineItems));
    const currentAudit = clone(rows(auditLogs));
    const currentSessions = clone(rows(assistantQuoteIntakeSessions));

    await expect(reviewed.service.createPlan(scope, {
      conversationId: "conversation_synthetic", commandName: "quotes.update_draft",
      arguments: reviewed.plan.sanitizedArguments, context,
    })).rejects.toMatchObject({ code: "QUOTE_PROPOSAL_ALREADY_APPLIED" });

    const replayed = await reviewed.go();
    expect(replayed.plan.id).toBe(executed.plan.id);
    expect(replayed.plan.status).toBe("succeeded");
    expect(replayed.result).toEqual(historicalResult);
    expect(replayed.result?.details?.quote?.totalCents).toBe(2500);
    expect(rows(quotes)).toEqual(currentQuote);
    expect(rows(quoteLineItems)).toEqual(currentLines);
    expect(rows(auditLogs)).toEqual(currentAudit);
    expect(rows(assistantQuoteIntakeSessions)).toEqual(currentSessions);
    expect(updateQuote).toHaveBeenCalledTimes(2);
    expect(priceLineItem).not.toHaveBeenCalled();
  });

  test("enforces ordinary staff access and denies a member at the real GO planning boundary", async () => {
    const endpoint = `/api/quotes/${edit.quoteId}/editor-save`;
    await request(nativeApp("employee", scope.organizationId, false)).patch(endpoint).send(nativeBody).expect(401);
    await request(nativeApp("member")).patch(endpoint).send(nativeBody).expect(403);
    const reviewed = await review();
    await expect(reviewed.service.createPlan(actor("member"), { conversationId: "conversation_synthetic", commandName: "quotes.update_draft", arguments: reviewed.plan.sanitizedArguments, context })).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    await expect(reviewed.go({ ...scope, permissions: [] })).rejects.toMatchObject({ code: "PERMISSION_CHANGED" });
    expect(updateQuote).not.toHaveBeenCalled();
    expect(rows(auditLogs)).toEqual([]);
  });

  test("rejects injected identity and lifecycle fields before creating a proposal", async () => {
    const operations = (await import('../operations')).staffOperationsFor(nativeApp());
    for (const args of [{ ...edit, organizationId: "foreign_org" }, { ...edit, actorUserId: "foreign_user" }, { ...edit, header: { label: "Attempt", status: "accepted" } }, { ...edit, header: { label: "x".repeat(256) } }]) {
      await expect(operations.preview('quotes.editor_save',{...scope,organizationRole:'employee'},args)).rejects.toMatchObject({status:400});
    }
    expect(rows(assistantQuoteIntakeSessions)).toEqual([]);
    expect(updateQuote).not.toHaveBeenCalled();
  });

  test("hides foreign-tenant records and binds a prepared GO plan to its original actor", async () => {
    await request(nativeApp("employee", "foreign_org")).patch(`/api/quotes/${edit.quoteId}/editor-save`).send(nativeBody).expect(404);
    const reviewed = await review();
    await expect(reviewed.go(actor("employee", "foreign_org"))).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
    await expect(reviewed.go(actor("employee", scope.organizationId, "foreign_user"))).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
    expect(updateQuote).not.toHaveBeenCalled();
  });

  test("refuses a revision changed after review in both native save and GO", async () => {
    const reviewed = await review();
    rows(quotes)[0].revision += 1;
    const native = await request(nativeApp()).patch(`/api/quotes/${edit.quoteId}/editor-save`).send(nativeBody).expect(409);
    expect(native.body.code).toBe("QUOTE_STALE");
    await expect(reviewed.go()).rejects.toMatchObject({ code: "QUOTE_STALE" });
    expect(updateQuote).not.toHaveBeenCalled();
    expect(rows(auditLogs)).toEqual([]);
  });

  test("refuses a locked/converted Quote instead of applying the label", async () => {
    const reviewed = await review();
    rows(quotes)[0].status = "active";
    rows(quotes)[0].convertedToOrderId = "order_synthetic";
    const native = await request(nativeApp()).patch(`/api/quotes/${edit.quoteId}/editor-save`).send(nativeBody).expect(409);
    expect(native.body.code).toBe("QUOTE_NOT_EDITABLE");
    await expect(reviewed.go()).rejects.toMatchObject({ code: "QUOTE_NOT_EDITABLE" });
    expect(updateQuote).not.toHaveBeenCalled();
  });

  test("propagates native persistence failure instead of reporting a successful edit", async () => {
    const reviewed = await review();
    const before = clone(rows(quotes));
    updateQuote.mockRejectedValueOnce(new Error("Synthetic native persistence failure"));
    await expect(reviewed.go()).rejects.toThrow("Synthetic native persistence failure");
    expect(rows(quotes)).toEqual(before);
    expect(rows(auditLogs)).toEqual([]);
    expect(rows(assistantQuoteIntakeSessions)[0].status).toBe("preview_ready");
  });
});
