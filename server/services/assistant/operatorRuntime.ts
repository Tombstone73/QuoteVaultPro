import type { ShopInstructionPromptEntry } from "@shared/shopInstructions";
import { z } from "zod";
import type { AiConversationMessage, AiProviderFailureKind } from "../ai/providers/AiProviderAdapter";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS, type AssistantContextEnvelope, type AssistantStructuredCard, type AssistantToolResultEnvelope } from "@shared/assistantContracts";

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

export const cleanOperatorDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("call_tools"), calls: z.array(operatorToolCallSchema).min(1).max(ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  /** A provider-native capability made progress but needs another Responses
   * request before it can produce a user-visible decision. */
  z.object({ kind: z.literal("continue"), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("ask_user"), question: z.string().trim().min(1).max(1_000), missingInformation: z.array(z.string().trim().min(1).max(160)).min(1).max(12), clarification: z.object({ kind: z.enum(["binary_confirmation", "single_field"]) }).strict().optional(), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("complete"), response: z.string().trim().min(1).max(ASSISTANT_MESSAGE_MAX_CONTENT_CHARS), workingSummary: z.string().trim().min(1).max(2_000).optional() }).strict(),
  z.object({ kind: z.literal("fail"), response: z.string().trim().min(1).max(1_000), recoverySummary: z.string().trim().min(1).max(2_000).optional(), providerDecisionShape: providerDecisionShapeSchema.optional() }).strict(),
]);
export type AssistantOperatorDecision = z.infer<typeof cleanOperatorDecisionSchema>;

/**
 * Parse only a complete, schema-valid Operator control message.  This is
 * intentionally narrow: ordinary JSON remains an ordinary user-facing
 * response, while a known control shape can stay inside the Operator loop.
 */
export function parseAssistantOperatorDecisionText(value: string): AssistantOperatorDecision | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  try {
    const first = JSON.parse(trimmed) as unknown;
    // Some Responses payloads have returned the protocol JSON as one JSON
    // string value. Accept exactly one additional layer, never an unbounded
    // recursive decoder, and only consume a schema-valid control message.
    const normalized = typeof first === "string" ? JSON.parse(first) : first;
    const parsed = cleanOperatorDecisionSchema.safeParse(normalized);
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
  inputIssues?: { path: string; code: string; reason?: string }[];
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
  initialCatalog?(context: AssistantOperatorTrustedContext): Promise<readonly { id:string; kind:'read'|'preparation'; description:string; input:string }[]>;
  replayIdentity?(input: { toolName: string; arguments: Record<string, unknown> }): { kind: "preparation" | "tool"; name: string; arguments: Record<string, unknown> };
  verifiedTargetArguments?(input: { toolName: string; arguments: Record<string, unknown>; context: AssistantOperatorTrustedContext }): Record<string, unknown> | null;
  catalog(context?: AssistantOperatorTrustedContext): ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
  execute(input: { toolName: string; arguments: Record<string, unknown>; context: AssistantOperatorTrustedContext }): Promise<Omit<AssistantOperatorObservation, "step">>;
}

export interface AssistantOperatorTrustedContext {
  staffSuppliedUrls?: readonly string[];
  /** Recent PH conversation text for the egress check. Never sent to the search provider. */
  publicSearchContext?: readonly string[];
  readOnly?: boolean;
  priorReplyUnavailable?: boolean;
  activeAttachmentIds?: readonly string[];
  /** Scoped staff text from the interrupted request, for preparing (never executing) the same operation. */
  recoveredStaffInstruction?: { operation: string; attachmentId: string; message: string };
  scope: { organizationId: string; userId: string };
  conversationId: string;
  actor: { userId: string; email: string | null; organizationRole?: string | null; previewReads?: import('../staffPreviewReadAuthority').PreviewReadAuthority; platformSession?: import('../platformSessionAuthority').PlatformSessionAuthority; previewLifecycle?:ReturnType<typeof import('../previewLifecycleAuthority').bindPreviewLifecycle>; diagnosticCart?: ReturnType<typeof import('../diagnosticCartAuthority').bindDiagnosticCart> };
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
    /** Reduced, server-derived references from prior observations in this
     * conversation. They support unambiguous follow-ups, never authorization. */
    entityReferences: Array<{ type: string; id: string; label?: string }>;
    /** Validated read data from recent turns. It lets the provider answer a
     * harmless transformation directly without refetching changing state. */
    trustedObservations?: AssistantOperatorTrustedObservation[];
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
    afterApprovedExecution?: boolean;
    readOnly?: boolean;
    shopInstructions?: readonly ShopInstructionPromptEntry[];
    operationCatalog?: readonly { id:string; kind:'read'|'preparation'; description:string; input:string }[];
    readOperationIds?: ReadonlySet<string>;
    priorReplyUnavailable?: boolean;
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

export type AssistantOperatorRunInput = { shopInstructions?: readonly ShopInstructionPromptEntry[]; goal: string; taskId: string; trustedContext: AssistantOperatorTrustedContext; initialCalls?: readonly {toolName:string;arguments:Record<string,unknown>}[]; initialWorkingSummary?: string | null; conversationMessages?: readonly AiConversationMessage[]; currentImages?: readonly { mimeType: string; dataUrl: string }[]; signal?: AbortSignal;
  approvedExecution?: { operation: string; input: Record<string, unknown> };
  earlierApprovedExecutions?: readonly { operation: string; input: Record<string, unknown> }[];
};
