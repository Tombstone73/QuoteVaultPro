import type { AiFeature } from "@shared/aiFoundationContracts";

export interface AiConversationMessage {
  role: "user" | "assistant";
  content: string;
  attachmentIds?: string[];
  images?: readonly { mimeType: string; dataUrl: string }[];
}

export interface AiProviderRequest {
  /** Task intent, independent of provider transport. Defaults to fast JSON. */
  reasoning?: "none" | "low" | "high";
  /** Cancels an ordinary assistant turn when its client disconnects. */
  signal?: AbortSignal;
  orgId: string;
  feature: AiFeature;
  system: string;
  user: string;
  /** Persisted conversational text only, never authority or provider reasoning. */
  conversationMessages?: readonly AiConversationMessage[];
  currentImages?: readonly { mimeType: string; dataUrl: string }[];
  promptVersion: string;
  repairAttempt?: boolean;
  timeoutMs?: number;
  timeoutUseCase?: string;
  maxTokens?: number;
  providerConfig?: {
    enabled: boolean;
    provider: string | null;
    model: string | null;
    endpoint: string | null;
    apiKey: string | null;
    mode: string;
    source: string;
  };
}

export interface AiProviderResponse {
  rawText: string;
  provider: string;
  model: string;
  requestMetadata: Record<string, unknown>;
  /** Set only after decoding a native, non-executable clarification call. */
  operatorClarification?: true;
  /** Only explicitly completed, offered read calls were salvaged from a cutoff. */
  recoveredCompletedReads?: true;
  /** Ephemeral protocol-native continuation for a single live Operator runtime.
   * Never persist, log, or return this field to a client. */
  operatorContinuation?: {
    items: unknown[];
    functionCalls: Array<{ callId: string; toolName: string }>;
  };
}

export interface AiProviderOperatorRequest extends AiProviderRequest {
  /** Final synthesis must not offer any native functions, including clarification. */
  allowClarification?: boolean;
  toolCatalog: ReadonlyArray<{ name: string; description: string; inputSchema?: Record<string, unknown> }>;
  /** Safe, in-memory sequence number for one bounded Operator turn. */
  operatorRequestSequence?: number;
  completedReadOperationIds?: ReadonlySet<string>;
  /** Call/output pairs retained only for this live Operator turn. History is never
   * persisted and may include provider reasoning needed for continuation. */
  responseContinuation?: readonly unknown[];
}

export interface AiProviderAdapter {
  generateJson(request: AiProviderRequest): Promise<AiProviderResponse>;
  generateBugReview(request: AiProviderRequest): Promise<AiProviderResponse>;
  generateTriageBrief(request: AiProviderRequest): Promise<AiProviderResponse>;
  generateOperatorDecision?(request: AiProviderOperatorRequest): Promise<AiProviderResponse>;
}

export class AiProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiProviderUnavailableError";
  }
}

export class AiProviderTimeoutError extends Error {
  responseMetadata?: Record<string, unknown>;
  timeoutMs: number;
  elapsedMs: number;
  provider: string | null;
  model: string | null;
  useCase: string;

  constructor(args: {
    timeoutMs: number;
    elapsedMs: number;
    provider: string | null;
    model: string | null;
    useCase: string;
  }) {
    super(`AI provider request timed out after ${Math.round(args.timeoutMs / 1000)} seconds.`);
    this.name = "AiProviderTimeoutError";
    this.timeoutMs = args.timeoutMs;
    this.elapsedMs = args.elapsedMs;
    this.provider = args.provider;
    this.model = args.model;
    this.useCase = args.useCase;
  }
}

export type AiProviderFailureKind =
  | "network_failure"
  | "malformed_response_json"
  | "internal_error"
  | "http_failure"
  | "authentication_failure"
  | "rate_limit"
  | "malformed_response"
  | "empty_response"
  | "truncated_output"
  | "provider_protocol_failure";

export class AiProviderResponseError extends Error {
  kind: AiProviderFailureKind;
  status: number | null;
  provider: string | null;
  model: string | null;
  providerRequestId: string | null;
  /** Adapter-owned, safe structural facts only. Never include provider text,
   * arguments, reasoning, credentials, or customer data. */
  responseMetadata: Record<string, unknown> | null;

  constructor(args: {
    kind: AiProviderFailureKind;
    message: string;
    status?: number | null;
    provider?: string | null;
    model?: string | null;
    providerRequestId?: string | null;
    responseMetadata?: Record<string, unknown> | null;
  }) {
    super(args.message);
    this.name = "AiProviderResponseError";
    this.kind = args.kind;
    this.status = args.status ?? null;
    this.provider = args.provider ?? null;
    this.model = args.model ?? null;
    this.providerRequestId = args.providerRequestId ?? null;
    this.responseMetadata = args.responseMetadata ?? null;
  }
}
