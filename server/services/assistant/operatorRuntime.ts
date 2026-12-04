import { z } from "zod";
import { measureOperatorTool, recordResponseParseFailure, recordFinalDecisionDuration, recordToolEvidence } from "./operatorTurnMetrics";
import type { AiConversationMessage, AiProviderFailureKind } from "../ai/providers/AiProviderAdapter";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS, type AssistantContextEnvelope, type AssistantStructuredCard, type AssistantToolResultEnvelope } from "@shared/assistantContracts";
import type { ActiveSemanticProductDraftContext } from "./productManagementSkill";
import { currentTurnProductResolution, taskForCurrentProductEvidence } from "./trustedProductState";
import { existingProductEditOperationsSchema } from "./existingProductEditContract";
import { TARGET_BINDING_REJECTED } from "./gatewayTargetBinding";
import type { OperatorConversationResourceContext, PendingOperatorActionContext } from "./operatorConversationContext";
import { materialPartialCandidateSchema, validateMaterialPartialCandidate, type MaterialPartialCandidate } from "./materialPendingReview";

/**
 * The operator loop is intentionally separate from provider transport and
 * persistence.  The model owns the next safe business step; server-owned
 * tools own authorization, validation, tenancy, and observations.
 */
export const DEFAULT_ASSISTANT_OPERATOR_MAX_STEPS = 16;
export const ASSISTANT_OPERATOR_MAX_STEPS = 24;
/** Native providers may return one bounded call per requested comparison.
 * Keep this aligned with the largest supported pricing scenario batch. */
export const ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION = 12;

/** Optional per-deployment investigation budget. It stays finite even when
 * configured incorrectly, while the default permits real multi-source work. */
export function resolveAiOperatorMaxSteps(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.AI_OPERATOR_MAX_STEPS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_ASSISTANT_OPERATOR_MAX_STEPS;
  return Math.max(1, Math.min(ASSISTANT_OPERATOR_MAX_STEPS, Math.floor(configured)));
}

const operatorToolCallSchema = z.object({
  toolName: z.string().trim().min(1).max(120),
  arguments: z.record(z.unknown()),
}).strict();

/** Safe structural facts about a provider result. This deliberately excludes
 * provider text, arguments, reasoning, and any business payload. */
const providerDecisionShapeSchema = z.object({
  responseItemCount: z.number().int().nonnegative().max(64).nullable(),
  responseItemTypes: z.array(z.string().trim().min(1).max(80)).max(32),
  unknownItemTypes: z.array(z.string().trim().min(1).max(80)).max(16),
  outputTextPresent: z.boolean(),
  outputTextItemCount: z.number().int().nonnegative().max(64).nullable().optional().default(null),
  outputTextLengths: z.array(z.number().int().nonnegative().max(1_000_000)).max(32).optional().default([]),
  textBeginsKnownTransportMarker: z.boolean().optional().default(false), textEndsKnownTransportMarker: z.boolean().optional().default(false),
  finalTextRemainingAfterTransportStripping: z.boolean().optional().default(false),
  finalTextLength: z.number().int().nonnegative().max(1_000_000).nullable(),
  functionCallItemCount: z.number().int().nonnegative().max(24).nullable().optional().default(null),
  functionCallCount: z.number().int().nonnegative().max(24).nullable(),
  functionArgumentDecodeSucceeded: z.boolean().nullable(),
  responseStatus: z.string().trim().min(1).max(80).nullable(),
  terminalClassification: z.string().trim().min(1).max(80).nullable(), decisionDiscriminator: z.string().trim().min(1).max(80).nullable().optional().default(null),
  structuredDecisionPresent: z.boolean().optional().default(false),
  parseClassification: z.string().trim().min(1).max(80).nullable(),
  controlProtocolDetected: z.boolean(),
  decisionParseStage: z.literal("operator_decision_parse"),
}).strict();
export type ProviderDecisionShape = z.infer<typeof providerDecisionShapeSchema>;

export const assistantOperatorDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("call_tools"), calls: z.array(operatorToolCallSchema).min(1).max(ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  /** A provider-native capability made progress but needs another Responses
   * request before it can produce a user-visible decision. */
  z.object({ kind: z.literal("continue"), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("ask_user"), question: z.string().trim().min(1).max(1_000), missingInformation: z.array(z.string().trim().min(1).max(160)).min(1).max(12), clarification: z.object({ kind: z.enum(["binary_confirmation", "single_field"]) }).strict().optional(), materialCandidate: materialPartialCandidateSchema.optional(), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("complete"), response: z.string().trim().min(1).max(ASSISTANT_MESSAGE_MAX_CONTENT_CHARS), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("fail"), response: z.string().trim().min(1).max(1_000), recoverySummary: z.string().trim().min(1).max(2_000).optional(), providerDecisionShape: providerDecisionShapeSchema.optional() }).strict(),
]);
export type AssistantOperatorDecision = z.infer<typeof assistantOperatorDecisionSchema>;

const [callTools, continuation, clarification, complete, failure] = assistantOperatorDecisionSchema.options;
export const cleanOperatorDecisionSchema = z.discriminatedUnion("kind", [
  callTools, continuation, clarification.pick({ kind: true, question: true, missingInformation: true, workingSummary: true, clarification: true }), complete, failure,
]);

/**
 * Parse only a complete, schema-valid Operator control message.  This is
 * intentionally narrow: ordinary JSON remains an ordinary user-facing
 * response, while a known control shape can stay inside the Operator loop.
 */
export function parseAssistantOperatorDecisionText(value: string, schema: typeof assistantOperatorDecisionSchema | typeof cleanOperatorDecisionSchema = assistantOperatorDecisionSchema): AssistantOperatorDecision | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const first = JSON.parse(trimmed) as unknown;
    // Some Responses payloads have returned the protocol JSON as one JSON
    // string value. Accept exactly one additional layer, never an unbounded
    // recursive decoder, and only consume a schema-valid control message.
    const normalized = typeof first === "string" ? JSON.parse(first) : first;
    const parsed = schema.safeParse(normalized);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type AssistantOperatorObservation = {
  step: number;
  toolName: string;
  diagnosticToolName?: string;
  gatewayToolName?: string;
  durationMs?: number;
  recoveredInputError?: boolean;
  status: "succeeded" | "not_found" | "permission_denied" | "partial" | "failed" | "rejected" | "timed_out";
  result?: AssistantToolResultEnvelope;
  warning?: string;
  /** Safe execution classifications only; argument values and provider text
   * never enter observations or persisted diagnostics. */
  failureCategory?: string;
  failureCode?: string;
  failingStep?: string;
  validationSchema?: string;
  validationIssuePaths?: string[];
  validationIssueCodes?: string[];
  operationType?: string;
  /** Trusted handler determined that staff input, not another model step, is needed. */
  pendingQuestion?: { subject: string; question: string };
  /** Server-to-browser presentation only. It is intentionally excluded from
   * subsequent provider decisions so the model never receives GO tokens,
   * plan identifiers, fingerprints, or command payloads. */
  presentation?: { cards: AssistantStructuredCard[] };
};

/** A bounded, already-authorized read result retained for presentation-only
 * follow-ups. It is never authorization, freshness, or mutation authority. */
export type AssistantOperatorTrustedObservation = {
  toolName: string;
  data: unknown;
  capturedAt: string;
  warning?: string;
};

/** The durable, reduced task contract supplied on every Operator turn. It is
 * descriptive rather than executable: canonical product state, command
 * plans, and authorization remain behind server-owned tool boundaries. */
export type AssistantOperatorBusinessContext = {
  taskType: string;
  businessStateSummary: string | null;
  recentCompletedTurn?: { goal: string; response: string; workingSummary: string | null; capturedAt: string } | null;
  unresolvedDecisions: Array<{ item: string; question?: string; choices?: string[] }>;
  recentOperations: string[];
  trustedSelections: Array<{ field: string; label: string; provenance: string }>;
  readiness: "ready" | "needs_input" | "in_progress" | "unknown";
  constraints: string[];
  capabilities: string[];
  /** A server-refreshed existing product, intentionally label-only. Product
   * identity stays in the trusted execution context, never a model argument. */
  existingProduct?: { name: string; lifecycle: "active" | "inactive"; pricingLifecycle: "DRAFT" | "ACTIVE" | "UNAVAILABLE"; optionGroups: Array<{ label: string; defaultValue: string | null; values: string[] }> } | null;
};

export interface AssistantOperatorToolExecutor {
  replayIdentity?(input: { toolName: string; arguments: Record<string, unknown> }): { kind: "preparation" | "tool"; name: string; arguments: Record<string, unknown> };
  verifiedTargetArguments?(input: { toolName: string; arguments: Record<string, unknown>; context: AssistantOperatorTrustedContext }): Record<string, unknown> | null;
  catalog(context?: AssistantOperatorTrustedContext): ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
  execute(input: { toolName: string; arguments: Record<string, unknown>; context: AssistantOperatorTrustedContext }): Promise<Omit<AssistantOperatorObservation, "step">>;
}

export interface AssistantOperatorTrustedContext {
  activeAttachmentIds?: readonly string[];
  /** Scoped staff text from the interrupted request, for preparing (never executing) the same operation. */
  recoveredStaffInstruction?: { operation: string; attachmentId: string; message: string };
  scope: { organizationId: string; userId: string };
  conversationId: string;
  actor: { userId: string; email: string | null; organizationRole?: string | null };
  permissions: readonly string[];
  context: AssistantContextEnvelope;
  correlationId: string;
  /** Original user goal is trusted conversational input, never a model tool
   * argument. Semantic adapters can use it without asking the model to repeat
   * it in a persistence-shaped payload. */
  goal: string;
  task?: {
    id: string;
    domain: string | null;
    canonicalProductIntentProposalId: string | null;
    /** Server-derived business state for an active direct Product Builder
     * draft. It is enough for a capable provider to answer outstanding
     * decisions without regenerating or re-reading the product. */
    activeSemanticProductDraft?: ActiveSemanticProductDraftContext | null;
    /** Safe task context common to every domain. It is regenerated from
     * durable state at the start of each turn, never model-written state. */
    businessContext?: AssistantOperatorBusinessContext;
    /** Reduced, server-derived references from prior observations in this
     * conversation. They support unambiguous follow-ups, never authorization. */
    entityReferences: Array<{ type: string; id: string; label?: string }>;
    /** Current typed conversation subject, derived only from validated tool
     * observations and scoped by the durable Operator task. */
    activeResourceContext?: OperatorConversationResourceContext | null;
    displayedOrderGroup?: import("./displayedOrderGroup").DisplayedOrderGroup;
    /** Non-executable action preparation. It cannot authorize or invoke a
     * mutation and is retained only while its canonical target remains active. */
    pendingAction?: PendingOperatorActionContext | null;
    /** Validated read data from recent turns. It lets the provider answer a
     * harmless transformation directly without refetching changing state. */
    trustedObservations?: AssistantOperatorTrustedObservation[];
    /** A repeated identical clarification is a recovery signal, not a reason
     * to keep asking the same question after a user replies. */
    missingInformation?: string[];
  };
  /** Prior tool observations in this runtime only. Semantic tools may inspect
   * these released facts, never ambient services or untrusted model state. */
  analysisObservations?: readonly AssistantOperatorObservation[];
}

export type OperatorDecisionFailure = {
  kind: AiProviderFailureKind | "provider_timeout" | "provider_config_resolution_failed" | "provider_unavailable" | "operator_internal_failure" | "invalid_operator_decision";
  responseState: "unknown" | "received" | "not_received" | "empty" | "parse_failed" | "contract_failed";
};

export interface AssistantOperatorDecisionProvider {
  decide(input: {
    activeAttachmentIds?: readonly string[];
    pageContext?: AssistantContextEnvelope;
    correlationId?: string;
    trustedObservations?: readonly AssistantOperatorTrustedObservation[];
    // Server adapter callback, intentionally outside the model's decision schema.
    onTerminalFailure?: (failure: OperatorDecisionFailure) => void;
    signal?: AbortSignal;
    goal: string;
    conversationMessages?: readonly AiConversationMessage[];
    currentImages?: readonly { mimeType: string; dataUrl: string }[];
    taskId: string;
    step: number;
    remainingSteps: number;
    toolCatalog: ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
    observations: readonly AssistantOperatorObservation[];
    safeWorkingSummary: string | null;
    task?: AssistantOperatorTrustedContext["task"];
    /** Final evidence-only response opportunity after the investigation
     * budget is exhausted. It always has an empty tool catalog. */
    finalSynthesis?: boolean;
  }): Promise<unknown>;
}

export type AssistantOperatorRunResult = {
  status: "completed" | "awaiting_input" | "failed" | "step_limit";
  response: string;
  observations: AssistantOperatorObservation[];
  safeWorkingSummary: string | null;
  missingInformation: string[];
  clarification?: "binary_confirmation" | "single_field" | null;
  materialCandidate?: MaterialPartialCandidate;
  diagnostics: {
    configuredMaxSteps: number;
    stepsConsumed: number;
    providerDecisionCount: number;
    printersHeroToolDecisionCount: number;
    continuationCount: number;
    finalSynthesisUsed: boolean;
    terminalFailure?: "operator_tool_selection_missing" | "operator_decision_schema_rejected" | "operator_fail_decision" | "operator_decision_unavailable";
    providerDecisionShape?: ProviderDecisionShape;
    decisionFailure?: OperatorDecisionFailure;
    decisionValidation?: { toolName: string | null; paths: string[]; codes: string[] };
  };
};

function runtimeDiagnostics(input: AssistantOperatorRunResult["diagnostics"]) { return input; }

function retainedResultLimitation(observations: readonly AssistantOperatorObservation[]): string | null {
  if (!observations.some(item => (item.result || item.presentation?.cards.length) && ["succeeded", "partial", "not_found"].includes(item.status))) return null;
  return "I could not finish the request. The tool results shown are from the steps that ran; they may not answer the full question.";
}

function safeFailureResponse(observations: readonly AssistantOperatorObservation[]): string {
  const last = observations.at(-1);
  if (last?.status === "permission_denied") return "I don't have permission to inspect the information needed to complete that request.";
  if (last?.status === "rejected") return `I couldn't complete the requested operation${last.failureCode ? ` (${last.failureCode})` : ""}. Review the validation result before retrying.`;
  const retainedEvidence = observations.some((observation) => observation.status === "succeeded" || observation.status === "partial" || observation.status === "not_found");
  if (last?.status === "failed" || last?.status === "timed_out") {
    return retainedEvidence
      ? "I completed part of the request, but a later operation was unavailable. The completed results remain available above."
      : "I couldn't complete the requested operation because it was unavailable.";
  }
  return retainedEvidence
    ? "I completed part of the request, but could not finish a later step. The completed results remain available above."
    : "I couldn't complete the request because the assistant could not finish its next step.";
}

function repeatsPriorClarification(previous: readonly string[], next: readonly string[]): boolean {
  if (!previous.length || previous.length !== next.length) return false;
  const normalize = (value: string) => value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
  const prior = [...previous].map(normalize).sort();
  const requested = [...next].map(normalize).sort();
  return prior.every((value, index) => value === requested[index]);
}

function answersOutstandingChoice(goal: string, task: AssistantOperatorTrustedContext["task"], missing: string): boolean {
  const answer = goal.trim().normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ");
  const item = missing.trim().toLocaleLowerCase();
  const decisions = task?.businessContext?.unresolvedDecisions ?? task?.activeSemanticProductDraft?.outstandingDecisions.map((decision) => ({ item: decision.path, question: decision.question, choices: decision.choices })) ?? [];
  return decisions.some((decision) => {
    if (![decision.item, decision.question].some((value) => value?.toLocaleLowerCase().includes(item) || item.includes(value?.toLocaleLowerCase() ?? "\u0000"))) return false;
    return decision.choices?.some((choice) => choice.trim().normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ") === answer) ?? false;
  });
}

/** Runtime-only equivalence for loop prevention. It is never logged or
 * persisted, and normalizes object key order so semantically identical model
 * calls cannot consume the full investigation budget after one deterministic
 * failure. */
function equivalentToolCallKey(toolName: string, argumentsValue: Record<string, unknown>, kind: "preparation" | "tool" = "tool"): string {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize);
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize((value as Record<string, unknown>)[key])]));
  };
  const parsed = toolName === "products.apply_existing_operations" && existingProductEditOperationsSchema.safeParse(argumentsValue);
  return JSON.stringify([kind, toolName, normalize(parsed && parsed.success ? parsed.data : argumentsValue)]);
}

// A read can change a binding, not the validity of arguments, native business
// rules, permissions or GO. Evidence is never used to initiate an operation.
function targetRetryEvidence(call: z.infer<typeof operatorToolCallSchema>, failure: Omit<AssistantOperatorObservation, "step">, context: AssistantOperatorTrustedContext, observations: readonly AssistantOperatorObservation[], tools: AssistantOperatorToolExecutor): string | null {
  if (failure.status !== "rejected") return null;
  if (failure.failureCode === TARGET_BINDING_REJECTED) {
    const bound = tools.verifiedTargetArguments?.({ toolName: call.toolName, arguments: call.arguments, context: { ...context, analysisObservations: observations } });
    return bound ? equivalentToolCallKey("bound_target", bound) : null;
  }
  const operation = call.toolName === "application.prepare_change" ? call.arguments.operation : call.toolName;
  if (operation === "products.apply_existing_operations" && failure.failureCode === "existing_product_target_unresolved") {
    return currentTurnProductResolution(observations).productId;
  }
  return null;
}

function isDeterministicToolFailure(observation: Pick<AssistantOperatorObservation, "status" | "failureCode">): boolean {
  return observation.status === "rejected"
    || observation.status === "permission_denied"
    || observation.failureCode === "PLAN_STALE"
    || observation.failureCode === "COMPOSITE_PLAN_STALE"
    || observation.failureCode === "draft_already_active"
    || observation.failureCode === "initial_operations_required"
    || observation.failureCode === "invalid_arguments"
    || observation.failureCode === "core_query_failed"
    || observation.failureCode === "adapter_failed"
    || observation.failureCode === "result_validation_failed";
}

function latestRecoverableProductValidation(observations: readonly AssistantOperatorObservation[]): AssistantOperatorObservation | null {
  for (let index = observations.length - 1; index >= 0; index -= 1) {
    const observation = observations[index]!;
    if (observation.toolName === "products.apply_operations" && observation.status === "rejected" && observation.failureCategory === "recoverable_validation") return observation;
    if (observation.toolName === "products.apply_operations" && observation.status === "succeeded") return null;
  }
  return null;
}

/** Keep diagnostics useful without recording provider text, arguments, or
 * business data. These facts identify the boundary that rejected a decision. */
function decisionDiagnosticShape(value: unknown): { decisionKind: string | null; toolCallCount: number | null } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { decisionKind: null, toolCallCount: null };
  const record = value as Record<string, unknown>;
  return {
    decisionKind: typeof record.kind === "string" && ["call_tools", "continue", "ask_user", "complete", "fail"].includes(record.kind) ? record.kind : null,
    toolCallCount: Array.isArray(record.calls) ? record.calls.length : null,
  };
}

/** A bounded sequential tool loop. It deliberately has no mutation executor:
 * protected work remains a proposal/confirmation/GO responsibility of the
 * existing deterministic command layer. */
export class AssistantOperatorRuntime {
  constructor(
    private readonly provider: AssistantOperatorDecisionProvider,
    private readonly tools: AssistantOperatorToolExecutor,
    private readonly maxSteps = resolveAiOperatorMaxSteps(),
  ) {}

  async run(input: { goal: string; taskId: string; trustedContext: AssistantOperatorTrustedContext; initialWorkingSummary?: string | null; conversationMessages?: readonly AiConversationMessage[]; currentImages?: readonly { mimeType: string; dataUrl: string }[]; signal?: AbortSignal }): Promise<AssistantOperatorRunResult> {
    input.signal?.throwIfAborted();
    const observations: AssistantOperatorObservation[] = [];
    let safeWorkingSummary = input.initialWorkingSummary ?? null;
    const boundedSteps = Math.max(1, Math.min(ASSISTANT_OPERATOR_MAX_STEPS, this.maxSteps));
    let providerDecisionCount = 0;
    let printersHeroToolDecisionCount = 0;
    let continuationCount = 0;
    const deterministicFailures = new Map<string, { prior: Omit<AssistantOperatorObservation, "step">; attemptedEvidence: Set<string> }>();
    const executedKeys = new Set<string>();
    let previousRoundOnlyBlocked = false;
    const inputErrors = new Map<string, AssistantOperatorObservation[]>();
    // A rejected semantic product operation is often a correct canonical
    // safety result, not a terminal workflow failure.  Require one explicit
    // reconsideration per rejected observation before accepting a terminal
    // provider decision; the finite step budget still bounds bad providers.
    let forcedProductReplanForObservationStep = -1;
    let clarifiedChoiceReplanUsed = false;

    let decisionFailure: OperatorDecisionFailure | undefined;
    const onTerminalFailure = (failure: OperatorDecisionFailure) => { decisionFailure = failure; };
    const failedDecision = (decision: Extract<AssistantOperatorDecision, { kind: "fail" }>, step: number, finalSynthesisUsed: boolean): AssistantOperatorRunResult => ({
      status: "failed", response: retainedResultLimitation(observations) ?? decision.response, observations, safeWorkingSummary, missingInformation: [],
      diagnostics: { configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed, terminalFailure: "operator_fail_decision", decisionFailure, providerDecisionShape: decision.providerDecisionShape },
    });

    for (let step = 1; step <= boundedSteps; step += 1) {
      decisionFailure = undefined;
      input.signal?.throwIfAborted();
      let decision: AssistantOperatorDecision;
      let offeredNames: Set<string>;
      try {
        providerDecisionCount += 1;
        if (observations.length) console.info("[AI_OPERATOR_TRACE]", { stage: "provider_continuation_started", taskId: input.taskId, step, observationCount: observations.length });
        const productEvidence = currentTurnProductResolution(observations);
        const decisionStarted = performance.now();
        const toolCatalog = this.tools.catalog(input.trustedContext);
        offeredNames = new Set(toolCatalog.map(tool => tool.name));
        const received = await this.provider.decide({
          onTerminalFailure,
          signal: input.signal,
          goal: input.goal, taskId: input.taskId, step, remainingSteps: boundedSteps - step,
          conversationMessages: input.conversationMessages,
          currentImages: input.currentImages,
          toolCatalog, observations, safeWorkingSummary: productEvidence.attempted ? null : safeWorkingSummary, task: taskForCurrentProductEvidence(input.trustedContext.task, observations),
        });
        input.signal?.throwIfAborted();
        const parsed = assistantOperatorDecisionSchema.safeParse(received);
        const shape = decisionDiagnosticShape(received);
        console.info("[AI_OPERATOR_TRACE]", { stage: "runtime_schema_validation", taskId: input.taskId, step, succeeded: parsed.success, ...shape });
        if (!parsed.success) {
          recordResponseParseFailure();
          console.warn("[AI_OPERATOR_TRACE]", { stage: "final_result_validation", taskId: input.taskId, step, succeeded: false, reason: "operator_decision_schema" });
          const candidate = received && typeof received === "object" && "calls" in received && Array.isArray(received.calls) ? received.calls[0] : null;
          const name = candidate && typeof candidate === "object" && "toolName" in candidate ? candidate.toolName : null;
          const toolName = typeof name === "string" ? offeredNames.has(name) ? name : "unknown_tool" : null;
          const decisionValidation = { toolName, paths: parsed.error.issues.slice(0, 20).map(issue => issue.path.join(".").slice(0, 160) || "root"), codes: parsed.error.issues.slice(0, 20).map(issue => issue.code) };
          const missingSelection = shape.decisionKind === "call_tools" && (shape.toolCallCount === 0 || parsed.error.issues.some(issue => issue.code === "invalid_type" && issue.received === "undefined" && (issue.path.join(".") === "calls" || issue.path.at(-1) === "toolName")));
          const response = missingSelection ? "The Assistant did not select a tool. No tool was run for that decision." : "The Assistant produced an invalid decision. No tool was run for that decision.";
          return { status: "failed", response: [response, retainedResultLimitation(observations)].filter(Boolean).join(" "), observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false, decisionValidation, terminalFailure: missingSelection ? "operator_tool_selection_missing" : "operator_decision_schema_rejected" }) };
        }
        decision = parsed.data;
        if (decision.kind === "complete") recordFinalDecisionDuration(decisionStarted);
      } catch {
        input.signal?.throwIfAborted();
        console.warn("[AI_OPERATOR_TRACE]", { stage: "runtime_schema_validation", taskId: input.taskId, step, succeeded: false, reason: "provider_decision_unavailable" });
        return { status: "failed", response: retainedResultLimitation(observations) ?? safeFailureResponse(observations), observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false, terminalFailure: "operator_decision_unavailable", decisionFailure: decisionFailure ?? { kind: "operator_internal_failure", responseState: "unknown" } }) };
      }
      safeWorkingSummary = decision.kind === "fail" ? decision.recoverySummary ?? safeWorkingSummary : decision.workingSummary ?? safeWorkingSummary;
      if (decision.kind === "continue") { continuationCount += 1; continue; }
      const recoverableProductValidation = latestRecoverableProductValidation(observations);
      if ((decision.kind === "complete" || decision.kind === "fail")
        && recoverableProductValidation
        && recoverableProductValidation.step !== forcedProductReplanForObservationStep
        && step < boundedSteps) {
        forcedProductReplanForObservationStep = recoverableProductValidation.step;
        observations.push({
          step,
          toolName: "operator.replan_required",
          status: "partial",
          warning: "A product operation was rejected by recoverable canonical validation. Inspect its safe validation feedback and refreshed draft context, then use a changed products.apply_operations plan or ask only for a genuinely missing business choice.",
          failureCategory: "recoverable_validation",
          failureCode: "product_plan_revision_required",
          failingStep: recoverableProductValidation.failingStep,
        });
        console.info("[AI_OPERATOR_TRACE]", { stage: "recoverable_product_replan_required", taskId: input.taskId, step, failedStep: recoverableProductValidation.failingStep ?? null });
        continue;
      }
      if (decision.kind === "complete") {
        console.info("[AI_OPERATOR_TRACE]", { stage: "final_result_validation", taskId: input.taskId, step, succeeded: true });
        return { status: "completed", response: decision.response, observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
      }
      if (decision.kind === "ask_user") {
        const capabilityGap = [...observations].reverse().find((observation) => observation.status === "rejected" && observation.failureCode === "PBV2_UNSUPPORTED_MODEL");
        if (capabilityGap) return { status: "failed", response: `${capabilityGap.warning ?? "The current Product pricing model has no supported Assistant adapter for this choice."} No Product change was made.`, observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
        if (input.trustedContext.task?.domain === "materials" && input.trustedContext.task.pendingAction?.action !== "fulfillment_pickup"
          && decision.missingInformation.length === 1 && decision.missingInformation[0] === "confirmation") {
          const materialCandidate = validateMaterialPartialCandidate(decision.materialCandidate, input.goal);
          if (!materialCandidate) return { status: "failed", response: "I couldn't verify the proposed Material details against your message. No Material proposal was prepared. Please provide the Material details again.", observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
          return { status: "awaiting_input", response: decision.question, observations, safeWorkingSummary, missingInformation: ["confirmation"], clarification: "binary_confirmation", materialCandidate, diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
        }
        // A multi-field question makes a plain-language answer such as "yes"
        // impossible to interpret safely. Keep known task state and request
        // only the first genuinely unresolved field instead.
        if (decision.missingInformation.length > 1) {
          const item = decision.missingInformation[0]!;
          return {
            status: "awaiting_input",
            response: `Please provide the ${item}.`,
            observations,
            safeWorkingSummary,
            missingInformation: [item],
            clarification: "single_field",
            diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }),
          };
        }
        // Compare against the task context actually given to this provider
        // step. Fresh tenant Product evidence supersedes an older task's
        // clarification, including one from an unrelated subject.
        if (repeatsPriorClarification(taskForCurrentProductEvidence(input.trustedContext.task, observations)?.missingInformation ?? [], decision.missingInformation)) {
          if (!clarifiedChoiceReplanUsed && step < boundedSteps && answersOutstandingChoice(input.goal, input.trustedContext.task, decision.missingInformation[0]!)) {
            clarifiedChoiceReplanUsed = true;
            observations.push({ step, toolName: "operator.replan_required", status: "partial", warning: "The user's reply exactly matches an allowed answer to the outstanding question. Reconcile that supplied choice against current task state before asking again; do not infer any other answers.", failureCategory: "clarification_reconciliation", failureCode: "supplied_choice_requires_replan" });
            continue;
          }
          if (!clarifiedChoiceReplanUsed && step < boundedSteps && input.trustedContext.task?.pendingAction?.confirmation === "confirmed" && decision.clarification?.kind === "binary_confirmation") {
            clarifiedChoiceReplanUsed = true;
            observations.push({ step, toolName: "operator.replan_required", status: "partial", warning: "The pending pickup already has a conversational confirmation, not a protected preview. Resolve any missing target or field before preparing a review. Do not claim a GO control exists without a returned proposal.", failureCategory: "clarification_reconciliation", failureCode: "confirmed_pickup_requires_replan" });
            continue;
          }
          if (input.trustedContext.task?.activeSemanticProductDraft) {
            return {
              status: "awaiting_input",
              response: decision.question,
              observations,
              safeWorkingSummary,
              missingInformation: decision.missingInformation,
              clarification: decision.clarification?.kind ?? null,
              diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }),
            };
          }
          return {
            status: "failed",
            response: "I couldn't reconcile the information already provided with the outstanding request. I won't repeat the same clarification.",
            observations,
            safeWorkingSummary,
            missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }),
          };
        }
        return { status: "awaiting_input", response: decision.question, observations, safeWorkingSummary, missingInformation: decision.missingInformation, clarification: decision.clarification?.kind ?? null, diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
      }
      if (decision.kind === "fail") return failedDecision(decision, step, false);

      printersHeroToolDecisionCount += 1;
      let executedInBatch = false;
      let blockedReason: string | undefined;
      for (const call of decision.calls) {
        input.signal?.throwIfAborted();
        const diagnosticToolName = offeredNames.has(call.toolName) ? call.toolName : "unknown_tool";
        const identity = this.tools.replayIdentity?.(call);
        const callKey = identity ? equivalentToolCallKey(identity.name, identity.arguments, identity.kind) : equivalentToolCallKey(call.toolName, call.arguments);
        const source = identity?.kind === "preparation" ? identity.arguments : undefined;
        const correctionKey = source && (source.mode === "extract" || source.mode === "prepare") && typeof source.attachmentId === "string" && source.attachmentId
          ? JSON.stringify([identity!.name, source.mode, source.attachmentId, source.mode === "prepare" ? source.target : null]) : null;
        const recordObservation = (observation: AssistantOperatorObservation) => {
          observations.push(observation);
          if (!correctionKey) return;
          if (observation.status === "rejected" && observation.failureCategory === "argument_validation") {
            inputErrors.set(correctionKey, [...(inputErrors.get(correctionKey) ?? []), observation]);
          } else if (observation.status === "succeeded" && observation.presentation?.cards.some(card => "details" in card && card.details?.sourceAttachmentId === source?.attachmentId)) {
            // Presentation only: preserve every original observation and provider call/output pair.
            for (const prior of inputErrors.get(correctionKey) ?? []) prior.recoveredInputError = true;
            inputErrors.delete(correctionKey);
          }
        };
        const failure = deterministicFailures.get(callKey);
        const retryEvidence = failure && targetRetryEvidence(call, failure.prior, input.trustedContext, observations, this.tools);
        if (failure && (!retryEvidence || failure.attemptedEvidence.has(retryEvidence))) {
          const prior = failure.prior;
          const guidance = prior.status === "permission_denied" ? "Respect the permission denial; report the limitation." : "Use the original validation feedback to correct the inputs, resolve a missing target with an authorized read, or ask for the missing fact.";
          recordObservation({ step, toolName: call.toolName, diagnosticToolName, status: prior.status === "permission_denied" ? "permission_denied" : "rejected", warning: `This equivalent operation already failed deterministically; it was not attempted again. ${guidance}`, failureCategory: prior.failureCategory ?? "deterministic_rejection", failureCode: prior.failureCode ?? "equivalent_operation_rejected", failingStep: prior.failingStep });
          blockedReason = prior.warning ?? guidance;
          console.warn("[AI_OPERATOR_TRACE]", { stage: "duplicate_deterministic_tool_failure_blocked", taskId: input.taskId, step, toolName: diagnosticToolName });
          continue;
        }
        executedInBatch = true;
        if (failure && retryEvidence) failure.attemptedEvidence.add(retryEvidence);
        try {
          console.info("[AI_OPERATOR_TRACE]", { stage: "handler_entered", taskId: input.taskId, step, toolName: diagnosticToolName });
          const execution = await measureOperatorTool(() => this.tools.execute({ toolName: call.toolName, arguments: call.arguments, context: { ...input.trustedContext, analysisObservations: observations } }));
          recordToolEvidence(execution.result?.data, executedKeys.has(callKey));
          executedKeys.add(callKey);
          input.signal?.throwIfAborted();
          if (isDeterministicToolFailure(execution)) {
            const attemptedEvidence = failure?.attemptedEvidence ?? new Set<string>();
            const evidence = targetRetryEvidence(call, execution, input.trustedContext, observations, this.tools);
            if (evidence) attemptedEvidence.add(evidence);
            deterministicFailures.set(callKey, { prior: execution, attemptedEvidence });
          }
          recordObservation({ step, ...execution, diagnosticToolName });
          console.info("[AI_OPERATOR_TRACE]", { stage: "observation_returned", taskId: input.taskId, step, toolName: diagnosticToolName, status: execution.status });
          if (execution.pendingQuestion && execution.status !== "permission_denied" && execution.status !== "failed") {
            return { status: "awaiting_input", response: execution.pendingQuestion.question, missingInformation: [execution.pendingQuestion.subject], clarification: "single_field", observations, safeWorkingSummary,
              diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
          }
        } catch {
          input.signal?.throwIfAborted();
          // Provider/model execution faults are still bounded observations.
          // Returning them to the model lets it choose a safe alternative or
          // a truthful partial answer without exposing implementation detail.
          observations.push({ step, toolName: call.toolName, diagnosticToolName, status: "failed", warning: "The requested capability was temporarily unavailable." });
          console.warn("[AI_OPERATOR_TRACE]", { stage: "observation_returned", taskId: input.taskId, step, toolName: diagnosticToolName, status: "failed" });
        }
      }
      if (!executedInBatch && previousRoundOnlyBlocked && blockedReason) {
        return { status: "failed", response: blockedReason, observations, safeWorkingSummary, missingInformation: [],
          diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: step, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: false }) };
      }
      previousRoundOnlyBlocked = !executedInBatch;
    }
    // This is intentionally not another investigation step: it has existing
    // evidence only and an empty catalog, so it cannot create more work.
    decisionFailure = undefined;
    try {
      input.signal?.throwIfAborted();
      providerDecisionCount += 1;
      const productEvidence = currentTurnProductResolution(observations);
      const synthesisStarted = performance.now();
      const synthesis = assistantOperatorDecisionSchema.parse(await this.provider.decide({
        onTerminalFailure,
        signal: input.signal,
        goal: input.goal, taskId: input.taskId, step: boundedSteps + 1, remainingSteps: 0,
        conversationMessages: input.conversationMessages,
        currentImages: input.currentImages,
        toolCatalog: [], observations, safeWorkingSummary: productEvidence.attempted ? null : safeWorkingSummary, task: taskForCurrentProductEvidence(input.trustedContext.task, observations), finalSynthesis: true,
      }));
      input.signal?.throwIfAborted();
      if (synthesis.kind === "complete") recordFinalDecisionDuration(synthesisStarted);
      safeWorkingSummary = synthesis.kind === "fail" ? synthesis.recoverySummary ?? safeWorkingSummary : synthesis.workingSummary ?? safeWorkingSummary;
      if (synthesis.kind === "complete") return { status: "completed", response: synthesis.response, observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: boundedSteps, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: true }) };
      if (synthesis.kind === "fail") return failedDecision(synthesis, boundedSteps, true);
    } catch (error) {
      input.signal?.throwIfAborted();
      // The completed observations remain persisted and available in cards.
      decisionFailure ??= error instanceof z.ZodError ? { kind: "invalid_operator_decision", responseState: "contract_failed" } : { kind: "operator_internal_failure", responseState: "unknown" };
    }
    return { status: "step_limit", response: observations.length
      ? "I completed the available steps but could not safely summarize the results. The completed results remain available above."
      : "I could not complete the request within the configured step limit.", observations, safeWorkingSummary, missingInformation: [], diagnostics: runtimeDiagnostics({ configuredMaxSteps: boundedSteps, stepsConsumed: boundedSteps, providerDecisionCount, printersHeroToolDecisionCount, continuationCount, finalSynthesisUsed: true, decisionFailure }) };
  }
}
