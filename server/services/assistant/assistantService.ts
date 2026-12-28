import { listActiveShopInstructions } from "../ai/shopInstructions";
import {
  type AssistantContextEnvelope,
  type AssistantCreateConversationRequest,
  type AssistantResponsePresentation,
  type AssistantResponseState,
  type AssistantStructuredCard,
  type AssistantBulkArchiveConversationsRequest,
  type AssistantUpdateConversationRequest,
  type AssistantTurnRequest,
  assistantContextEnvelopeSchema,
} from "@shared/assistantContracts";
import type { AssistantOperatorEvidence } from "@shared/assistantOperatorEvidence";
import { presentNativeReview, summarizeSavedNativeProposal } from '@shared/nativeReviewPresentation';
import { createHash } from "node:crypto";
import { createCleanCapabilityGateway } from "./cleanCapabilityGateway";
import { verifyNativeHistory, type ReviewExecutionLookup } from './nativeHistoryAuthority';
import { nativeReviewAction, readNativeReview } from './execution/nativeOperationReview';
import { CleanAssistantOperatorRuntime } from "./cleanOperatorRuntime";
import { assistantPublicPageSourceSchema, assistantTurnRequestSchema, assistantStructuredCardSchema } from "@shared/assistantContracts";
import type { AssistantToolExecutionAudit } from "./orchestration";
import { parseAssistantOperatorDecisionText, type AssistantOperatorDecisionProvider, type AssistantOperatorObservation } from "./operatorRuntime";
import { CleanAssistantOperatorDecisionProvider } from "./operatorDecisionProvider";
import { containsOrderReadEvidence, mayReadOrderEvidence } from "./historicalOrderReadEvidence";
import { getAssistantImageRows } from "../assistantImageAttachments";
import { recordOperatorCompletion } from "./operatorTurnMetrics";
import { mayReplayRegisteredReads } from "./historicalReadAuthority";
import { activeDocumentContext } from "./activeDocumentContext";
import type { AiConversationMessage } from "../ai/providers/AiProviderAdapter";
import type { AssistantImageAttachment } from "@shared/assistantContracts";
import { aiProviderResolver } from "../ai/aiProviderResolver";
import { resolveAiProviderCapabilities } from "../ai/providers/providerCapabilities";
import { approvedExecutionEvidence, canContinueExecution, continuationRequestPrefix, maxExecutionContinuations, protectedExecutionTarget } from "./executionContinuation";
import type { ExecutionCommandResult, ExecutionPlanRecord } from "./execution/types";
import {
  getAssistantCapabilityProjection,
} from "./assistantCapabilities";
export const ASSISTANT_UNAVAILABLE_REPLY = "I can't answer that until a compatible AI provider is configured.";

export class AssistantServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export interface AssistantActor {
  previewReads?: import('../staffPreviewReadAuthority').PreviewReadAuthority;
  platformSession?: import('../platformSessionAuthority').PlatformSessionAuthority;
  previewLifecycle?: ReturnType<typeof import('../previewLifecycleAuthority').bindPreviewLifecycle>;
  diagnosticCart?: ReturnType<typeof import('../diagnosticCartAuthority').bindDiagnosticCart>;
  organizationRole?: string | null;
  userId: string;
  email: string | null;
  ipAddress: string | null;
  userAgent: string | null;
  permissions?: readonly string[];
}

export interface AssistantScope {
  organizationId: string;
  userId: string;
}

export interface AssistantConversationRecord {
  operatorMode?: "model_driven_v1" | null;
  id: string;
  organizationId: string;
  userId: string;
  title: string;
  status: "active" | "archived";
  lastMessagePreview?: string | null;
  lastActivityAt: Date | string;
  createdAt: Date | string;
  updatedAt: Date | string;
}

export interface AssistantMessageRecord {
  historyWithheld?: true;
  cleanEvidence?: AssistantOperatorEvidence;
  id: string;
  conversationId: string;
  turnId: string | null;
  role: "user" | "assistant" | "system";
  content: string;
  attachments?: AssistantImageAttachment[];
  presentation?: AssistantResponsePresentation;
  structuredCards?: unknown[];
  provider?: string | null;
  model?: string | null;
  correlationId?: string | null;
  createdAt: Date | string;
}

export interface AssistantConversationDetailRecord extends AssistantConversationRecord {
  messages: AssistantMessageRecord[];
}

export interface AssistantTurnResult {
  turnId: string;
  correlationId: string;
  status: "responded" | "failed";
  conversation: AssistantConversationDetailRecord;
  userMessage: AssistantMessageRecord;
  assistantMessage: AssistantMessageRecord;
}

type ModelDrivenTurnInput = {
  scope: AssistantScope;
  conversationId: string;
  actor: AssistantActor;
  request: AssistantTurnRequest;
  correlationId: string;
  signal?: AbortSignal;
  continuation?: NonNullable<AssistantOperatorEvidence["continuation"]> & {
    evidence: ReturnType<typeof approvedExecutionEvidence>;
    earlierTargets: ReturnType<typeof protectedExecutionTarget>[];
  };
};

export interface AssistantRepository {
  isHistoricalToolFreeTurn?(input: AssistantScope & {conversationId: string; turnId: string}): Promise<boolean>;
  getNativeReviewExecution?: ReviewExecutionLookup;
  withTurnReservation?<T>(input: AssistantScope & { conversationId: string }, run: (signal: AbortSignal) => Promise<T>): Promise<T | null>;
  listConversations(scope: AssistantScope, status?: "active" | "archived"): Promise<AssistantConversationRecord[]>;
  createConversation(input: AssistantScope & { title?: string | null; operatorMode: "model_driven_v1" }): Promise<AssistantConversationRecord>;
  getConversation(scope: AssistantScope & { conversationId: string }): Promise<AssistantConversationDetailRecord | null>;
  getLatestAssistantMessage(scope: AssistantScope & { conversationId: string }): Promise<AssistantMessageRecord | null>;
  getTurnByClientRequestId?(input: AssistantScope & { conversationId: string; clientRequestId: string }): Promise<AssistantTurnResult | null>;
  getContinuationContext?(input: AssistantScope & { conversationId: string; turnId: string }): Promise<unknown>;
  recordTurnPersistenceFailure?(input: AssistantScope & { conversationId: string; correlationId: string; stage: string; databaseCode: string | null; constraint: string | null; table: string | null }): Promise<void>;
  updateConversation(input: AssistantScope & { conversationId: string; patch: AssistantUpdateConversationRequest }): Promise<AssistantConversationRecord | null>;
  archiveConversations(input: AssistantScope & { conversationIds: string[] }): Promise<AssistantConversationRecord[]>;
  createFoundationTurn(input: AssistantScope & {
    conversationId: string;
    actor: AssistantActor;
    message: string;
    continuation?: boolean;
    attachmentIds?: string[];
    context: AssistantContextEnvelope;
    clientRequestId?: string;
    response: string;
    correlationId: string;
    status?: "responded" | "failed";
    structuredCards?: AssistantStructuredCard[];
    presentation?: AssistantResponsePresentation;
    cleanEvidence?: AssistantOperatorEvidence;
    /** A deterministic title applied only by the repository to an untouched
     * fallback conversation. User-provided titles always remain authoritative. */
    initialTitle?: string;
    provider?: string | null;
    model?: string | null;
    mode?: string;
    promptVersion?: string;
    errorCode?: string | null;
    errorMessage?: string | null;
    toolExecutions?: Array<{
      toolName: string; toolVersion: string; status: "succeeded" | "failed" | "disabled";
      errorCode?: string; auditStatus: string; durationMs: number;
      failureCategory?: string; failingStep?: string; coreResultSucceeded?: boolean;
      operationalMetadata?: { resourceTypes: readonly string[]; resultCount: number; depth?: number; truncated?: boolean };
    }>;
  }): Promise<AssistantTurnResult | null>;
}

export interface AssistantCapabilityResolver {
  getCapabilities(organizationId: string): Promise<{ enabled: boolean; toolsEnabled?: boolean; providerConfigured?: boolean; externalResearchEnabled?: boolean; unavailableReason?: string | null }>;
}

function hasPermission(actor: AssistantActor | undefined, permission: string): boolean {
  return Boolean(actor?.permissions?.includes(permission));
}
function sourceAttachmentChanged(previous: readonly string[], current: readonly string[]) {
  return JSON.stringify([...previous].sort()) !== JSON.stringify([...current].sort());
}
function operatorConversationHistory(messages: AssistantMessageRecord[], dependencies?: Set<string>): AiConversationMessage[] {
  const history: AiConversationMessage[] = [];
  let characters = 0;
  // Keep a recent chronological suffix without rewriting persisted messages.
  // No age cutoff: reopening or pausing a conversation does not change its topic.
  for (let index = messages.length - 1; index >= 0 && history.length < 40; index--) {
    const message = messages[index]!;
    if (message.historyWithheld) continue;
    const { role, attachments } = message;
    if (role !== "user" && role !== "assistant") continue;
    // A native prepare saves the human review summary as assistant prose too.
    // Replay the event, not its browser-only content (including for old cards).
    const review = role === 'assistant' && message.cleanEvidence?.version === 2 && message.cleanEvidence.nativeChecks.find(check => check.kind === 'review');
    let content = review ? `Prepared ${review.operation} for human review. This turn did not execute it.` : message.content;
    if(role==='assistant' && message.cleanEvidence?.version===3) {
      const prior = message.cleanEvidence.observations.filter(o=>o.toolName==='orders.compareCustomerPrices').map(o=>o.data);
      if(prior.length) {
        const configuration=JSON.stringify(prior);
        if(configuration.length<=16_000) content += '\nPreviously priced customer PO configurations (historical): '+configuration;
      }
      for(const raw of message.structuredCards ?? []) {
        const parsed = assistantStructuredCardSchema.safeParse(raw);
        if(!parsed.success) continue;
        const card = parsed.data;
        if(card.kind==='notice' && message.cleanEvidence.orderPriceComparisons?.length) content+='\n'+card.title+' — '+card.body;
        if(card.kind==='action_proposal' && card.plan?.operation==='orders.createConfigured') {
          const input=(card.plan.snapshot as {input?:{header?:unknown;lines?:unknown[]}})?.input;
          if(input?.header && Array.isArray(input.lines)) {
            const priorOrder=JSON.stringify({header:input.header,lines:input.lines.map((entry:unknown)=>{
              const l=entry as Record<string,unknown>;
              return {productId:l.productId,description:l.description,selections:l.selections,quantity:l.quantity,width:l.width,height:l.height,poLine:l.poLine};
            })});
            if(priorOrder.length<=16_000) content+='\nPreviously reviewed order configuration (historical): '+priorOrder;
          }
        }
      }
    }
    if (characters + content.length > 64_000) break;
    if (role === 'assistant') dependencies?.add(message.id);
    if (role === 'user' && dependencies && message.turnId) {
      const answer = messages.find(candidate => candidate.role === 'assistant' && candidate.turnId === message.turnId);
      if (answer) dependencies.add(answer.id);
    }
    history.push({ role, content, ...(role === "user" && attachments?.length ? { attachmentIds: attachments.map(item => item.id) } : {}) });
    characters += content.length;
  }
  return history.reverse();
}

export function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

import type { StaffOperationRegistry } from '../../operations';

export class AssistantService {
  constructor(
    private readonly repo: AssistantRepository,
    private readonly capabilities: AssistantCapabilityResolver,
    private readonly operatorDecisionProvider: (organizationId: string, resolver: Pick<typeof aiProviderResolver, "resolveProvider">) => AssistantOperatorDecisionProvider =
      (organizationId, resolver) => new CleanAssistantOperatorDecisionProvider(organizationId, undefined, resolver),
    private readonly operatorProviderResolver: Pick<typeof aiProviderResolver, "resolveProvider"> = aiProviderResolver,
    private readonly staffOperations?: StaffOperationRegistry,
  ) {}

  async getCapabilities(scope: AssistantScope, actor?: AssistantActor) {
    const resolved = await this.capabilities.getCapabilities(scope.organizationId);
    const providerConfigured = Boolean(resolved.enabled && (resolved.providerConfigured ?? resolved.toolsEnabled));
    const writeFrameworkEnabled = Boolean(resolved.enabled && resolved.toolsEnabled);
    const { readTools, preparationTools } = writeFrameworkEnabled
      ? await getAssistantCapabilityProjection({ ...scope, email: actor?.email, organizationRole: actor?.organizationRole ?? null,
          permissions: actor?.permissions ?? [] }, this.staffOperations) : { readTools: [], preparationTools: [] };
    const readToolsEnabled = readTools.length > 0;
    const writeActionsEnabled = preparationTools.length > 0;
    return {
      enabled: resolved.enabled,
      conversationsEnabled: resolved.enabled,
      toolsEnabled: readToolsEnabled || writeActionsEnabled,
      providerConfigured,
      readToolsEnabled,
      registeredReadTools: readTools,
      preparationTools,
      writeFrameworkEnabled,
      writeActionsEnabled,
      productionCommandsEnabled: [],
      productionCommandsPermittedForUser: [],
      externalResearchEnabled: false,
      mcpEnabled: false,
      productActivationEnabled: Boolean(writeFrameworkEnabled && hasPermission(actor, "assistant.products.update_existing_product")),
      activeProductEditingEnabled: hasPermission(actor, "assistant.products.update_existing_product"),
      diagnosticsEnabled: hasPermission(actor, "assistant.diagnostics.view"),
      composerHelperText: !readToolsEnabled
        ? resolved.unavailableReason ?? (writeFrameworkEnabled ? "No business tools are available for your access." : ASSISTANT_UNAVAILABLE_REPLY)
        : writeActionsEnabled
          ? "Business lookups are enabled. You can prepare changes for review. Nothing changes until you confirm with GO."
          : "Business lookups are enabled. No change preparations are available for your access.",
      assistantVersion: "model_driven_v1",
      unavailableReason: resolved.unavailableReason ?? (resolved.enabled ? null : "The assistant is disabled for this organization."),
      actorScope: scope,
    };
  }
  async listConversations(scope: AssistantScope, status?: "active" | "archived") {
    return (await this.repo.listConversations(scope, status)).map(row => ({...row, lastMessagePreview: null}));
  }

  async createConversation(scope: AssistantScope, data: AssistantCreateConversationRequest) {
    return this.repo.createConversation({ ...scope, title: data.title ?? null, operatorMode: "model_driven_v1" });
  }

  async getConversation(scope: AssistantScope, conversationId: string, actor: AssistantActor) {
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    if (conversation.operatorMode === "model_driven_v1") return this.cleanHistoryAuthority(conversation, actor);
    else if (!hasPermission(actor, "assistant.internal_staff") ||
      (!mayReadOrderEvidence(actor.permissions ?? []) && containsOrderReadEvidence(conversation)) ||
      !mayReplayRegisteredReads(conversation, null, actor.permissions ?? [], displayToolTitle)) {
      throw new AssistantServiceError("ASSISTANT_READ_HISTORY_FORBIDDEN", "Your current access does not permit reading this history.", 403);
    }
    return conversation;
  }

  async updateConversation(scope: AssistantScope, conversationId: string, patch: AssistantUpdateConversationRequest) {
    const conversation = await this.repo.updateConversation({ ...scope, conversationId, patch });
    if (!conversation) throw this.notFound();
    return conversation;
  }

  async archiveConversations(scope: AssistantScope, data: AssistantBulkArchiveConversationsRequest) {
    const conversationIds = Array.from(new Set(data.conversationIds));
    const archived = await this.repo.archiveConversations({ ...scope, conversationIds });
    const archivedIds = archived.map((conversation) => conversation.id);
    return {
      archivedIds,
      unavailableIds: conversationIds.filter((conversationId) => !archivedIds.includes(conversationId)),
    };
  }

  async createTurn(
    scope: AssistantScope,
    conversationId: string,
    actor: AssistantActor,
    data: AssistantTurnRequest,
    options?: { signal?: AbortSignal; correlationId?: string },
  ) {
    options?.signal?.throwIfAborted();
    // Routes validate this too; retain a service boundary so future callers
    // cannot persist arbitrary context, form data, or identity fields.
    const request = assistantTurnRequestSchema.parse(data);
    if (request.clientRequestId?.startsWith(continuationRequestPrefix)) {
      throw new AssistantServiceError("ASSISTANT_REQUEST_ID_CONFLICT", "This request ID is reserved for execution follow-up.", 409);
    }
    const requireCapability = async () => {
      const capability = await this.getCapabilities(scope, actor);
      if (!capability.conversationsEnabled) {
        throw new AssistantServiceError("ASSISTANT_DISABLED", capability.unavailableReason ?? "The assistant is unavailable.", 503);
      }
      return capability;
    };
    const replay = async () => {
      if (request.attachmentIds.length) await getAssistantImageRows({ ...scope, conversationId }, request.attachmentIds);
      if (!request.clientRequestId || !this.repo.getTurnByClientRequestId) return null;
      const existing = await this.repo.getTurnByClientRequestId({ ...scope, conversationId, clientRequestId: request.clientRequestId });
      if (existing) {
        if (existing.conversation.operatorMode !== "model_driven_v1") throw this.newChatRequired();
        const projected = await this.cleanHistoryAuthority(existing.conversation, actor, existing.assistantMessage);
        if (existing.userMessage.content !== request.message ||
          JSON.stringify(existing.assistantMessage.cleanEvidence?.attachmentAction ?? null) !== JSON.stringify(request.attachmentAction ?? null) ||
          JSON.stringify((existing.userMessage.attachments ?? []).map(item => item.id).sort()) !== JSON.stringify([...request.attachmentIds].sort())) {
          throw new AssistantServiceError("ASSISTANT_REQUEST_ID_CONFLICT", "This request ID belongs to a different message. Refresh the conversation.", 409);
        }
        if (projected !== existing.conversation) {
          const answer = projected.messages.find(m => m.id === existing.assistantMessage.id && m.role === 'assistant' && m.turnId === existing.turnId);
          if (!answer) throw new AssistantServiceError('ASSISTANT_READ_HISTORY_FORBIDDEN', 'Unable to verify the saved turn.', 403);
          return {...existing, conversation:projected, assistantMessage:answer,
            userMessage:projected.messages.find(m=>m.id===existing.userMessage.id) ?? existing.userMessage};
        }
        return existing;
      }
      return null;
    };

    const correlationId = options?.correlationId ?? crypto.randomUUID();
    const conversation = await this.repo.getConversation({ ...scope, conversationId });
    if (!conversation) throw this.notFound();
    if (conversation.operatorMode !== "model_driven_v1") throw this.newChatRequired();
    const observedHead = conversation.messages.at(-1)?.id;
    let reserved = false;
    const run = async (reservationSignal: AbortSignal) => {
      reserved = true;
      const signal = options?.signal ? AbortSignal.any([options.signal, reservationSignal]) : reservationSignal;
      signal.throwIfAborted();
      const capability = await requireCapability();
      if (request.clientRequestId && !this.repo.getTurnByClientRequestId) throw new AssistantServiceError("ASSISTANT_REPLAY_UNAVAILABLE", "Cannot verify this request ID.", 503);
      const existing = await replay();
      if (existing) return existing;
      const current = await this.getConversation(scope, conversationId, actor);
      if (current.operatorMode !== conversation.operatorMode || current.messages.at(-1)?.id !== observedHead) {
        throw new AssistantServiceError("ASSISTANT_TURN_STALE", "The conversation changed. Refresh before sending another turn.", 409);
      }
      signal.throwIfAborted();
      return this.createModelDrivenTurn({ scope, conversationId, actor, request, correlationId, signal }, current, capability.toolsEnabled);
    };
    try {
      if (!this.repo.withTurnReservation) throw new Error("Missing reservation provider");
      const result = await this.repo.withTurnReservation({ ...scope, conversationId }, run);
      if (result) return result;
    } catch (error) {
      if (reserved || error instanceof AssistantServiceError) throw error;
      throw new AssistantServiceError("ASSISTANT_RESERVATION_UNAVAILABLE", "Cannot reserve this conversation. Check the direct database session connection and retry.", 503);
    }
    throw new AssistantServiceError("ASSISTANT_TURN_BUSY", "A turn is in progress. Retry after it finishes.", 409);
  }

  async continueExecution(actor: AssistantActor, plan: ExecutionPlanRecord, receipt: ExecutionCommandResult, requestSignal?: AbortSignal,
    authorizedPlans: readonly ExecutionPlanRecord[] = []) {
    const scope = { organizationId: plan.organizationId, userId: plan.userId };
    const conversationId = plan.conversationId;
    const key = { ...scope, conversationId, clientRequestId: continuationRequestPrefix + plan.id };
    if (actor.userId !== scope.userId || !hasPermission(actor, "assistant.internal_staff") ||
      !canContinueExecution(plan) || receipt.status !== plan.status) throw this.notFound();
    if (!this.repo.withTurnReservation || !this.repo.getTurnByClientRequestId || !this.repo.getContinuationContext) {
      throw new AssistantServiceError("ASSISTANT_RESERVATION_UNAVAILABLE", "Execution follow-up is unavailable. The action result was saved.", 503);
    }
    const result = await this.repo.withTurnReservation({ ...scope, conversationId }, async (reservationSignal) => {
      const signal = requestSignal ? AbortSignal.any([requestSignal, reservationSignal]) : reservationSignal;
      signal.throwIfAborted();
      const conversation = await this.getConversation(scope, conversationId, actor);
      if (conversation.status !== "active" || conversation.operatorMode !== "model_driven_v1") throw this.newChatRequired();
      const previous = await this.repo.getTurnByClientRequestId!(key);
      if (previous?.assistantMessage.cleanEvidence?.continuation?.planId === plan.id) return previous.turnId;
      const source = conversation.messages.at(-1);
      if (source?.role !== "assistant" || source.turnId !== plan.turnId || source.historyWithheld) {
        throw new AssistantServiceError("ASSISTANT_TURN_STALE", "A newer conversation turn superseded this follow-up.", 409);
      }
      const lineage = source.cleanEvidence?.continuation;
      const objectiveTurnId = lineage?.objectiveTurnId ?? source.cleanEvidence?.objectiveTurnId ?? plan.turnId!;
      const depth = (lineage?.depth ?? 0) + 1;
      const objective = conversation.messages.find(message => message.turnId === objectiveTurnId && message.role === "user" && !message.historyWithheld);
      const context = assistantContextEnvelopeSchema.safeParse(await this.repo.getContinuationContext!({ ...scope, conversationId, turnId: plan.turnId! }));
      if (!objective || !context.success) throw new AssistantServiceError("ASSISTANT_TURN_STALE", "The original request or its saved context is unavailable. The action result was saved.", 409);
      const capability = await this.getCapabilities(scope, actor);
      if (!capability.conversationsEnabled) throw new AssistantServiceError("ASSISTANT_DISABLED", "The assistant is disabled. The action result was saved.", 503);
      const earlierIds = new Set(conversation.messages.flatMap(message => {
        const prior = message.cleanEvidence?.continuation;
        return prior?.objectiveTurnId === objectiveTurnId ? [prior.planId] : [];
      }));
      const earlierTargets = authorizedPlans.filter(candidate => earlierIds.has(candidate.id) && canContinueExecution(candidate)).map(protectedExecutionTarget);
      const input = {
        scope, conversationId, actor, correlationId: crypto.randomUUID(), signal,
        request: { message: objective.content, context: context.data, attachmentIds: [], clientRequestId: key.clientRequestId },
        continuation: { planId: plan.id, objectiveTurnId, depth, evidence: approvedExecutionEvidence(plan, receipt), earlierTargets },
      };
      if (depth > maxExecutionContinuations) {
        const saved = await this.persistOperatorResponse(input, {
          response: "The approved action result is saved. Automatic follow-up reached its limit before I could verify the remaining work. Review the result and tell me which work to continue.",
          status: "failed", errorCode: "continuation_limit", cards: [], audits: [],
        }, { provider: null, model: null, evidence: { version: 3, authority: "", attachmentIds: [], observations: [], continuation: { planId: plan.id, objectiveTurnId, depth } } });
        return saved.turnId;
      }
      return (await this.createModelDrivenTurn(input, conversation, capability.toolsEnabled)).turnId;
    });
    if (result) return result;
    throw new AssistantServiceError("ASSISTANT_TURN_BUSY", "A conversation turn is already in progress. The action result was saved.", 409);
  }

  private async cleanHistoryAuthority(conversation: AssistantConversationDetailRecord, actor: AssistantActor, replay?: AssistantMessageRecord): Promise<AssistantConversationDetailRecord> {
    // Prose on later turns can repeat facts from earlier, more privileged reads.
    // A change of effective grants or role starts a new evidence lineage.
    const authority = createHash("sha256").update(JSON.stringify([conversation.organizationId, actor.userId,
      actor.organizationRole ?? null, Array.from(new Set(actor.permissions)).sort()])).digest("hex");
    if (actor.userId !== conversation.userId) {
      throw new AssistantServiceError('ASSISTANT_READ_HISTORY_FORBIDDEN', 'Your current access does not permit reading this history.', 403);
    }
    const replacements = new Map<string, AssistantMessageRecord>();
    const authorized = new Set<string>();
    const withheld = new Set<string>();
    const messages = [...conversation.messages, ...(replay && !conversation.messages.some(m => m.id === replay.id) ? [replay] : [])];
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      try {
        const evidence = message.cleanEvidence;
        if (!evidence) throw new Error();
        // A v3 answer was saved only after the signed-in owner's native turn
        // completed. It is their conversation record; fresh operations and GO
        // continue to use current PH authorization at their own boundaries.
        if (evidence.version === 3) {
          authorized.add(message.id);
          continue;
        }
        if (!hasPermission(actor, 'assistant.internal_staff') || evidence.authority !== authority) throw new Error();
        if (evidence.version === 1 && message.turnId && !message.structuredCards?.length && evidence.observations?.length === 0 &&
          !withheld.size && conversation.messages.length < 500 &&
          await this.repo.isHistoricalToolFreeTurn?.({organizationId: conversation.organizationId, userId: actor.userId, conversationId: conversation.id, turnId: message.turnId})) {
          authorized.add(message.id);
          continue;
        }
        if (evidence.version !== 2 || !Array.isArray(evidence.nativeChecks)) throw new Error();
        // Older turns did not record the ancestors supplied to the provider.
        const dependencies = evidence.historyDependencies;
        const inheritedDenial = dependencies !== undefined
          ? !Array.isArray(dependencies) || dependencies.length > 500 || dependencies.some(id => !authorized.has(id))
          : withheld.size > 0 || conversation.messages.length >= 500;
        let sourceContext;
        if (evidence.nativeChecks.length) {
          const ids = evidence.attachmentIds;
          if (!Array.isArray(ids) || ids.length > 4 || ids.some(id => typeof id !== 'string' || !id || id.length > 160) || new Set(ids).size !== ids.length) throw new Error();
          if (ids.length) {
            const turnIndex = conversation.messages.findIndex(m => m.role === 'user' && m.turnId === message.turnId);
            if (!message.turnId || message.conversationId !== conversation.id || turnIndex < 0) throw new Error();
            // An inherited original must still belong to the upload-bearing user message active at this turn.
            const upload = conversation.messages.slice(0, turnIndex + 1).reverse().find(m => m.role === 'user' && m.attachments?.length);
            if (!upload || upload.conversationId !== conversation.id || upload.attachments!.length !== ids.length || !upload.attachments!.every(a => ids.includes(a.id))) throw new Error();
            const rows = await getAssistantImageRows({organizationId:conversation.organizationId,userId:actor.userId,conversationId:conversation.id}, ids);
            if (rows.some(row => row.messageId !== upload.id)) throw new Error();
          }
          sourceContext = {conversationId: conversation.id, activeAttachmentIds: ids};
        }
        const nativeActor = {...actor, organizationId: conversation.organizationId, organizationRole: actor.organizationRole ?? null, permissions: actor.permissions ?? [], sourceContext};
        let checks = evidence.nativeChecks;
        // A missing receipt blocks the model's prose, not an independently bound PH review.
        // Older turns collapsed *all* checks into this one marker, including the review ID.
        const withholdProse = inheritedDenial || checks.some(c => c.kind === 'blocked');
        if (withholdProse) {
          const cards: AssistantStructuredCard[] = [];
          const reviews: typeof checks = [];
          for (const raw of message.structuredCards ?? []) {
            const card = raw as {kind?:string;plan?:{action?:string}} | null;
            if (card?.kind !== 'action_proposal' || card.plan?.action !== nativeReviewAction) continue;
            if (!message.turnId || message.conversationId !== conversation.id) throw new Error('Unbound review');
            const plan = readNativeReview(card.plan,{...nativeActor,conversationId:conversation.id,turnId:message.turnId});
            reviews.push({kind:'review',operation:plan.operation,proposalId:plan.proposalId});
            if (!inheritedDenial) cards.push({kind:'action_proposal',title:plan.operation,summary:plan.snapshot.preview.summary,sourceLinks:[],plan});
          }
          if (cards.length > 1) throw new Error('Ambiguous saved review');
          checks = reviews;
          replacements.set(message.id,{...message, historyWithheld:true, structuredCards:cards, attachments:[], content:'The reply was saved, but its source access cannot be verified for display. You can ask again in this conversation.', cleanEvidence:undefined});
        }
        const completion = await verifyNativeHistory(checks, message, nativeActor, conversation.id, this.staffOperations, this.repo.getNativeReviewExecution?.bind(this.repo));
        if (withholdProse) withheld.add(message.turnId ?? message.id);
        if (completion) {
          // A completion receipt is not a saved preview and never enters model continuity.
          replacements.set(message.id, {...message, historyWithheld:true, content:completion, structuredCards:[], attachments:[], cleanEvidence:undefined});
          withheld.add(message.turnId ?? message.id);
          continue;
        }
        // Human-only projection after native reauthorization. Never rewrite the
        // stored message or include these details in the next provider request.
        const visible = replacements.get(message.id) ?? message;
        const review = (visible.structuredCards as AssistantStructuredCard[] | undefined)?.find(card => card?.kind === 'action_proposal' && card.plan?.action === nativeReviewAction);
        const prose = review?.kind === 'action_proposal' && summarizeSavedNativeProposal(review.plan);
        if (prose && visible.content !== prose) replacements.set(message.id,{...visible,content:prose});
        if (!withholdProse) authorized.add(message.id);
      } catch {
        withheld.add(message.turnId ?? message.id);
        replacements.set(message.id,{...message, historyWithheld:true, structuredCards:[], attachments:[], cleanEvidence:undefined,
          content:'The reply was saved, but its source access cannot be verified for display. You can ask again in this conversation.'});
      }
    }
    return replacements.size || messages.length !== conversation.messages.length ? {...conversation,...(withheld.has(messages.find(m=>m.role==='user')?.turnId ?? '') && { title:'Conversation' }),messages:messages.map(m=>replacements.get(m.id) ?? (m.role==='user' && m.turnId && withheld.has(m.turnId)
      // The owner can see their own submitted text, but it is not model continuity.
      ? {...m,historyWithheld:true as const,structuredCards:[],attachments:[],cleanEvidence:undefined} : m))} : conversation;
  }

  private async latestMaterialReview(conversation: AssistantConversationDetailRecord, scope: AssistantScope, visible: Set<string>) {
    for (const message of [...conversation.messages].reverse()) {
      if (!visible.has(message.id) || message.cleanEvidence?.version !== 3 || !message.turnId) continue;
      const raw = message.structuredCards?.map(card => assistantStructuredCardSchema.safeParse(card))
        .find(card => card.success && card.data.kind === 'action_proposal');
      if (!raw?.success || raw.data.kind !== 'action_proposal') continue;
      if (raw.data.plan?.operation !== 'materials.create') return null;
      const key = {...scope, conversationId:conversation.id, turnId:message.turnId};
      const plan = readNativeReview(raw.data.plan, key);
      const review = presentNativeReview(plan.operation, plan.snapshot);
      if (!review) return null;
      const execution = await this.repo.getNativeReviewExecution?.({...key, proposalId:plan.proposalId});
      const status = execution?.status === 'awaiting_confirmation' && execution.expiresAt && new Date(execution.expiresAt).getTime() <= Date.now()
        ? 'expired' : execution?.status ?? 'prepared';
      return {toolName:'materials.create.saved_review', capturedAt:new Date().toISOString(),
        data:{status, title:review.title, fields:review.fields, effects:review.effects}};
    }
    return null;
  }

  private async createModelDrivenTurn(input: ModelDrivenTurnInput, conversation: AssistantConversationDetailRecord, toolsEnabled: boolean) {
    const { scope, actor, request, conversationId, correlationId, signal } = input;
    const authority = createHash('sha256').update(JSON.stringify([scope.organizationId, actor.userId, actor.organizationRole ?? null, Array.from(new Set(actor.permissions)).sort()])).digest('hex');
    const dependencies = new Set<string>();
    const history = operatorConversationHistory(conversation.messages, dependencies);
    const documents = activeDocumentContext(history, request.attachmentIds);
    const lastEvidence = conversation.messages.filter(message => message.role === "assistant").at(-1)?.cleanEvidence;
    const selectedAttachmentId = request.attachmentAction?.kind === 'inspect' ? request.attachmentAction.attachmentId : null;
    if (selectedAttachmentId) await getAssistantImageRows({ ...scope, conversationId }, [selectedAttachmentId]);
    // The bounded prose suffix may no longer contain the upload turn.
    const attachmentIds = selectedAttachmentId ? [selectedAttachmentId] : request.attachmentIds.length ? request.attachmentIds : lastEvidence?.attachmentIds ?? documents.activeAttachmentIds;
    if (!request.attachmentIds.length && attachmentIds.length) await getAssistantImageRows({ ...scope, conversationId }, attachmentIds);
    const evidence: AssistantOperatorEvidence = { version: 3, projectedHistory: true, authority, attachmentIds, ...(request.attachmentAction && {attachmentAction:request.attachmentAction}), observations: [], historyDependencies:[] };
    const continuation = input.continuation;
    if (continuation) evidence.continuation = { planId: continuation.planId, objectiveTurnId: continuation.objectiveTurnId, depth: continuation.depth };
    else if (lastEvidence?.awaitingObjectiveInput && !sourceAttachmentChanged(lastEvidence.attachmentIds, attachmentIds)) {
      evidence.objectiveTurnId = lastEvidence.continuation?.objectiveTurnId ?? lastEvidence.objectiveTurnId;
    }
    const config = toolsEnabled ? await this.operatorProviderResolver.resolveProvider({ orgId: scope.organizationId, feature: "assistant" }).catch(() => null) : null;
    const resolved = { provider: config?.provider ?? null, model: config?.model ?? null, evidence };
    if (continuation && !config?.enabled) throw new AssistantServiceError("ASSISTANT_DISABLED", "The action result was saved. A configured assistant provider is required to finish the follow-up.", 503);
    if (!config?.enabled) return this.persistOperatorResponse(input, { response: ASSISTANT_UNAVAILABLE_REPLY, status: "failed", errorCode: "operator_unavailable", cards: [{kind: "provider_unavailable", title: "Provider unavailable", summary: ASSISTANT_UNAVAILABLE_REPLY, sourceLinks: [], toolStatus: "failed"}], audits: [] }, resolved);
    const audits: AssistantToolExecutionAudit[] = [];
    const gateway = createCleanCapabilityGateway({ vision: resolveAiProviderCapabilities(config).vision, staffOperations: this.staffOperations, writeAudit: audit => { audits.push(audit); },
    });
    const runtime = new CleanAssistantOperatorRuntime(this.operatorDecisionProvider(scope.organizationId, { resolveProvider: async () => config }), gateway);
    // A sales-order review can acquire artwork after pricing. Keep its previously
    // disclosed configurations and staff corrections when the active originals change.
    const salesOrderInProgress = conversation.messages.some(message => !message.historyWithheld && message.cleanEvidence?.version===3 &&
      (message.cleanEvidence.orderPriceComparisons?.length || message.structuredCards?.some(raw=>{
        const card=assistantStructuredCardSchema.safeParse(raw);
        return card.success && card.data.kind==='action_proposal' && card.data.plan?.operation==='orders.createConfigured';
      })));
    const sourceChanged = lastEvidence && sourceAttachmentChanged(lastEvidence.attachmentIds, attachmentIds);
    const retainedHistory = salesOrderInProgress ? history : sourceChanged ? [] : documents.history;
    evidence.historyDependencies = retainedHistory.length ? Array.from(dependencies) : [];
    const staffSuppliedUrls = new Set<string>();
    for (const staffText of [...retainedHistory.filter(m => m.role === 'user').map(m => m.content), request.message]) {
      for (const match of staffText.match(/https?:\/\/[^\s<>"']+/gi) ?? []) {
        const url = match.replace(/[.,;!?]+$/, '').replace(/\)$/, value => match.includes('(') ? value : '');
        if (url.length <= 2000) staffSuppliedUrls.add(url);
      }
    }
    const savedReview = !selectedAttachmentId && !sourceChanged
      ? await this.latestMaterialReview(conversation, scope, dependencies) : null;
    const shopInstructions = await listActiveShopInstructions(scope.organizationId).catch(() => []);
    const run = await runtime.run({ goal: request.message, taskId: correlationId, signal, shopInstructions,
      ...(continuation && { approvedExecution: { operation: continuation.evidence.operation, input: continuation.evidence.input },
        earlierApprovedExecutions: continuation.earlierTargets }),
      ...(selectedAttachmentId && {initialCalls:[{toolName:'application.dispatch',arguments:{operation:'attachments.inspect',arguments:{attachmentId:selectedAttachmentId}}}]}),
      conversationMessages: retainedHistory, initialWorkingSummary: null,
       trustedContext: { scope, conversationId, actor, permissions: actor.permissions ?? [], context: request.context, readOnly: Boolean(selectedAttachmentId),
        priorReplyUnavailable: conversation.messages.some(message=>message.role==='assistant' && message.historyWithheld),
        correlationId, goal: request.message, activeAttachmentIds: attachmentIds, staffSuppliedUrls: Array.from(staffSuppliedUrls),
        publicSearchContext: retainedHistory.map(message => message.content),
        task: { id: conversationId, domain: null, canonicalProductIntentProposalId: null, entityReferences: [],
          trustedObservations: continuation ? [continuation.evidence.observation] : savedReview ? [savedReview] : [] } } });
    signal?.throwIfAborted();
    if (run.status === "awaiting_input" && (continuation || evidence.objectiveTurnId)) evidence.awaitingObjectiveInput = true;
    if (continuation && run.status === "failed" && run.diagnostics.terminalFailure === "operator_decision_unavailable") {
      throw new AssistantServiceError("ASSISTANT_CONTINUATION_UNAVAILABLE", "The action result was saved. The model could not continue. Retry the follow-up.", 503);
    }
    const cards = run.observations.flatMap(observation => observation.presentation?.cards ?? []);
    if (continuation) cards.push({kind:"partial_result", title:"Approved action result",
      summary:continuation.evidence.observation.data.summary, sourceLinks:continuation.evidence.links});
    const publicPages = new Map<string, { label: string; href: string }>();
    for (const observation of run.observations) {
      if (['web.open', 'web.render'].includes(observation.toolName) && observation.status === 'succeeded' && publicPages.size < 10) {
        const page = observation.result?.data as { url?: string; title?: string | null; domain?: string } | undefined;
        const source = assistantPublicPageSourceSchema.safeParse({ href: page?.url, label: (page?.title || page?.domain || '').slice(0, 160) });
        if (source.success) publicPages.set(source.data.href, source.data);
      }
      const result = observation.result;
      const links = result?.provenance?.sourceLinks.slice(0,10);
      if (links?.length && !observation.presentation?.cards.length && (observation.status==='succeeded' || observation.status==='partial')) {
        cards.push({kind:'partial_result',title:observation.toolName,summary:'Sources used in this response.',sourceLinks:links});
      }
    }
    if (publicPages.size && cards.length < 20) {
      cards.push({ kind: 'public_web_sources', sources: Array.from(publicPages.values()) });
    }
    const failed = run.status === "failed" || run.status === "step_limit";
    if (failed) cards.push({ kind: "tool_warning", title: "Operator did not finish", summary: run.response.slice(0, 2000), sourceLinks: [], toolStatus: "failed" });
    if (!failed) {
      for (const observation of [...run.observations].reverse()) {
        if (observation.toolName !== 'orders.compareCustomerPrices' || observation.status !== 'succeeded') continue;
        const report = observation.result?.data as {orderKey:string;poNumber?:string;customerId?:string;entryHeader:unknown;requestId?:string;header:{printedTotalCents:number|null}; lines:{source:{number:number};configuration:unknown; revision:string; resolution?:unknown;catalogTotalCents:number;customerTotalCents:number|null;differenceCents:number|null; notice:string}[]};
        if(report?.lines) evidence.observations.push({toolName:'orders.compareCustomerPrices',capturedAt:new Date().toISOString(),
          data:{orderKey:report.orderKey,poNumber:report.poNumber,customerId:report.customerId,header:report.entryHeader,requestId:report.requestId,lines:report.lines.map(l=>({poLine:l.source,configuration:l.configuration,revision:l.revision,resolution:l.resolution,catalogTotalCents:l.catalogTotalCents,customerTotalCents:l.customerTotalCents}))}});

        for (const line of (report?.lines ?? []).slice().sort((a,b)=>Math.abs(b.differenceCents ?? 0)-Math.abs(a.differenceCents ?? 0))) {
          const comparisons = evidence.orderPriceComparisons ??= [];
          if (comparisons.some(c=>c.orderKey===report.orderKey && c.line===line.source.number)) continue;
          if (line.differenceCents) {
            // Only acknowledge a comparison that was actually shown in this conversation.
            if (cards.length >= 20) continue;
            cards.push({kind:'notice',tone:'warning',title:'Customer PO line '+line.source.number+' price comparison',detailSummary:'Line '+line.source.number+' calculation · PH $'+(line.catalogTotalCents/100).toFixed(2)+' · PO $'+(line.customerTotalCents!/100).toFixed(2),body:line.notice});
          }
          comparisons.push({orderKey:report.orderKey,line:line.source.number,revision:line.revision,...(report.header.printedTotalCents!=null && {printedTotalCents:report.header.printedTotalCents})});
        }
      }
    }
    recordOperatorCompletion(!failed);
    const saved = await this.persistOperatorResponse(input, { response: run.response, status: failed ? "failed" : "responded",
      errorCode: failed ? run.diagnostics.terminalFailure ?? run.status : null, audits, cards }, { ...resolved, observations: run.observations });
    console.info("[ASSISTANT_OPERATOR_RUNTIME] Model-driven turn saved.", { conversationId, turnId: saved.turnId, correlationId,
      provider: resolved.provider, model: resolved.model, outcome: run.status, ...run.diagnostics,
      calls: run.observations.map(o => ({ step: o.step, gateway: o.gatewayToolName, tool: o.diagnosticToolName ?? o.toolName, status: o.status, code: o.failureCode })),
      savedCards: saved.assistantMessage.structuredCards?.length ?? 0 });
    return saved;
  }

  private async persistOperatorResponse(
    input: ModelDrivenTurnInput,
    result: { response: string; status: "responded" | "failed"; errorCode: string | null; cards: AssistantStructuredCard[]; audits: AssistantToolExecutionAudit[] },
    clean: { provider: string | null; model: string | null; evidence: AssistantOperatorEvidence; observations?: readonly AssistantOperatorObservation[] },
  ): Promise<AssistantTurnResult> {
    input.signal?.throwIfAborted();
    // Defense in depth: a known raw control decision is never a presentable
    // assistant message. Do not broadly suppress JSON, because users may
    // legitimately ask for JSON; this catches only exact schema-valid
    // Operator protocol text.
    if (parseAssistantOperatorDecisionText(result.response)) {
      console.warn("[ASSISTANT_OPERATOR] Prevented raw control protocol from persistence.", {
        correlationId: input.correlationId,
      });
      result = {
        response: "I couldn't safely present an internal investigation result. Please try again.",
        status: "failed",
        errorCode: "operator_protocol_leak_prevented",
        cards: [],
        audits: result.audits,
      };
    }
    const persisted = await this.persistFoundationTurn({
      ...input.scope, conversationId: input.conversationId, actor: input.actor, message: input.request.message, context: input.request.context,
      continuation: Boolean(input.continuation),
      clientRequestId: input.request.clientRequestId, attachmentIds: input.request.attachmentIds, response: result.response, correlationId: input.correlationId, status: result.status,
      structuredCards: result.cards, initialTitle: input.request.message.trim().slice(0, 96),
      provider: clean.provider, model: clean.model,
      mode: "model_driven_v1", promptVersion: "model-driven-v1", errorCode: result.errorCode,
      cleanEvidence: clean.evidence,
      errorMessage: result.status === "failed" ? result.response : null,
      toolExecutions: clean.observations?.map(observation => ({
        toolName: observation.toolName, toolVersion: "v1", auditStatus: observation.status,
        status: ["succeeded", "partial", "not_found"].includes(observation.status) ? "succeeded" : observation.status === "rejected" ? "disabled" : "failed",
        errorCode: observation.failureCode, failureCategory: observation.failureCategory, failingStep: observation.failingStep,
        durationMs: observation.durationMs ?? 0,
        operationalMetadata: result.audits.find(a => a.toolName === observation.toolName && a.status === observation.status)?.operationalMetadata,
      })),
    });
    if (!persisted) throw this.notFound();
    const conversation = await this.cleanHistoryAuthority(persisted.conversation, input.actor, persisted.assistantMessage);
    const assistantMessage = conversation.messages.find(message => message.id === persisted.assistantMessage.id);
    if (!assistantMessage) throw this.notFound();
    return {...persisted, conversation, assistantMessage,
      userMessage:conversation.messages.find(m=>m.id===persisted.userMessage.id) ?? persisted.userMessage};
  }

  private notFound(): AssistantServiceError {
    // The same response covers cross-user, cross-org, and unknown IDs.
    return new AssistantServiceError("ASSISTANT_CONVERSATION_NOT_FOUND", "Conversation not found.", 404);
  }

  private newChatRequired() {
    return new AssistantServiceError("ASSISTANT_NEW_CHAT_REQUIRED", "This conversation is read-only. Start a New chat to send a message.", 409);
  }

  /**
   * A read result and the durable conversation response are separate concerns.
   * We cannot claim a lookup failed when only response persistence failed.
   */
  private async persistFoundationTurn(input: Parameters<AssistantRepository["createFoundationTurn"]>[0]) {
    try {
      return await this.repo.createFoundationTurn(input);
    } catch (error) {
      // Keep database detail out of the client response and business content
      // out of logs, while preserving enough to diagnose a failed write.
      const failure = error && typeof error === "object" ? error as { code?: unknown; constraint?: unknown; table?: unknown; assistantPersistenceStage?: unknown } : null;
      console.error("[Assistant] Turn persistence failed", {
        correlationId: input.correlationId,
        stage: typeof failure?.assistantPersistenceStage === "string" ? failure.assistantPersistenceStage : "reload_conversation_or_unknown",
        databaseCode: typeof failure?.code === "string" ? failure.code : null,
        constraint: typeof failure?.constraint === "string" ? failure.constraint : null,
        table: typeof failure?.table === "string" ? failure.table : null,
      });
      await this.repo.recordTurnPersistenceFailure?.({ organizationId: input.organizationId, userId: input.userId,
        conversationId: input.conversationId, correlationId: input.correlationId,
        stage: typeof failure?.assistantPersistenceStage === "string" ? failure.assistantPersistenceStage : "reload_conversation_or_unknown",
        databaseCode: typeof failure?.code === "string" ? failure.code : null,
        constraint: typeof failure?.constraint === "string" ? failure.constraint : null,
        table: typeof failure?.table === "string" ? failure.table : null,
      }).catch(() => undefined);
      throw new AssistantServiceError(
        "ASSISTANT_MESSAGE_PERSISTENCE_FAILED",
        "The assistant response could not be saved. Refresh the conversation and retry.",
        503,
      );
    }
  }
}

function displayToolTitle(toolName: string): string {
  const titles: Record<string, string> = {
    "production.get_queue_summary": "Production queue",
    "operations.get_attention_summary": "Production attention",
    "reports.operational_summary": "Operational summary",
    "orders.get_summary": "Order summary",
    "orders.search": "Orders",
    "orders.current_status": "Current order status",
    "orders.current_readiness": "Current order readiness",
    "orders.get_due_summary": "Order due summary",
    "production.get_completed_jobs": "Completed production jobs",
    "products.get_summary": "Product summary",
    "customers.get_summary": "Customer summary",
    "search.global": "Record search",
    "navigation.get_current_context": "Current workspace",
    "analytics.resolve_customer": "Customer resolution",
    "analytics.customer_product_sales": "Customer product sales",
    "analytics.customer_uninvoiced_orders": "Uninvoiced orders",
    "analytics.customer_balance": "Current invoice outstanding",
    "analytics.invoice_activity": "Invoice activity",
    "analytics.invoice_filter_total": "Invoice filter total",
  };
  return titles[toolName] ?? "Assistant result";
}

export function responsePresentationForCards(cards: readonly unknown[]): AssistantResponsePresentation {
  const legacyPresentation = cards.find((card): card is { kind: string; presentation?: AssistantResponsePresentation } => Boolean(card && typeof card === "object" && (card as { kind?: unknown }).kind === "response_presentation"));
  if (legacyPresentation?.presentation) return legacyPresentation.presentation;
  const visibleCards = cards.filter((card): card is { kind: string } => Boolean(card && typeof card === "object" && typeof (card as { kind?: unknown }).kind === "string" && (card as { kind: string }).kind !== "response_presentation"));
  const kinds = new Set(visibleCards.map((card) => card.kind));
  return kinds.has("action_plan") || kinds.has("action_proposal") ? "proposed_action"
      : kinds.has("execution_result") ? "execution_result"
        : kinds.has("operational_metrics") || kinds.has("production_queue_summary") || kinds.has("station_comparison") || kinds.has("attention_summary") || kinds.has("completed_job_summary") || kinds.has("customer_product_sales") || kinds.has("uninvoiced_order_summary") ? "analytical"
          : kinds.has("search_results") ? "collection"
            : kinds.has("order_summary") || kinds.has("customer_summary") || kinds.has("product_summary") ? "record_summary"
              : kinds.has("provider_unavailable") || kinds.has("tool_warning") || kinds.has("permission_denied") ? "diagnostic"
                : "conversational";
}

/** Classify each persisted response independently. Presentation cards can
 * carry provenance or warnings, but may never make a successful response
 * retryable merely because an earlier turn failed. */
export function responseStateForCards(cards: readonly unknown[]): AssistantResponseState {
  const values = cards.filter((card): card is { kind: string; toolStatus?: string } => Boolean(card && typeof card === "object" && typeof (card as { kind?: unknown }).kind === "string"));
  const kinds = new Set(values.map((card) => card.kind));
  const canonicalContinuationDiagnostic = values.some((card) => {
    if (card.kind !== "product_validation_errors") return false;
    const details = card && typeof card === "object" && "details" in card ? (card as { details?: unknown }).details : null;
    const errors = details && typeof details === "object" && !Array.isArray(details) ? (details as { errors?: unknown }).errors : null;
    return Array.isArray(errors) && errors.some((value) => typeof value === "string" && /\bpic-[0-9a-f-]{36}\b/i.test(value));
  });
  if (kinds.has("provider_unavailable")) return { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true };
  if (values.some(card => card.toolStatus === "succeeded") && values.some(card => card.kind === "not_found" || card.kind === "tool_warning" || card.kind === "permission_denied")) {
    return { kind: "partial", retryable: false, diagnosticsAvailable: true };
  }
  if (values.some((card) => card.kind === "tool_warning" && card.toolStatus === "failed")) {
    return { kind: "retryable_failure", retryable: true, diagnosticsAvailable: true };
  }
  if (kinds.has("permission_denied") || values.some((card) => card.kind === "tool_warning" && card.toolStatus === "permission_denied")) {
    return { kind: "permission_denied", retryable: false, diagnosticsAvailable: false };
  }
  if (kinds.has("not_found")) return { kind: "not_found", retryable: false, diagnosticsAvailable: false };
  if (kinds.has("partial_result")) return { kind: "partial", retryable: false, diagnosticsAvailable: true };
  if (kinds.has("tool_warning")) return { kind: "validation_error", retryable: false, diagnosticsAvailable: false };
  if (canonicalContinuationDiagnostic) return { kind: "validation_error", retryable: false, diagnosticsAvailable: true };
  return { kind: "success", retryable: false, diagnosticsAvailable: false };
}
