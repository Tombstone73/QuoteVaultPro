import { types } from "node:util";
import { buildAssistantVisionMessages } from "./assistantVisionPayload";
import { clarificationFunction, decodeClarification } from "./operatorClarification";
import {
  AiProviderResponseError,
  AiProviderTimeoutError,
  AiProviderUnavailableError,
  type AiProviderAdapter,
  type AiProviderOperatorRequest,
  type AiProviderRequest,
  type AiProviderResponse,
} from "./AiProviderAdapter";
import { resolveAiProviderCapabilities } from "./providerCapabilities";
import { resolveOpenAiCompatibleRequestPolicy } from "./providerRequestPolicy";
import { ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION } from "../../assistant/operatorRuntime";
import { recordProviderAttempt, recordOperatorTransportAttempt } from "../../assistant/operatorTurnMetrics";
import { nativeAttempt } from "./operatorTransportAttempt";

const DEFAULT_AI_JSON_MAX_TOKENS = 2048;
const MIN_AI_JSON_MAX_TOKENS = 128;
const MAX_AI_JSON_MAX_TOKENS = 4096;
export const DEFAULT_AI_OPERATOR_PROVIDER_TIMEOUT_MS = 120_000;
export const DEFAULT_AI_OPERATOR_MAX_OUTPUT_TOKENS = 8_192;
export const MAX_AI_OPERATOR_MAX_OUTPUT_TOKENS = 16_384;

const RESPONSE_STATUSES = ["completed", "incomplete", "failed", "in_progress", "queued", "cancelled"];
const RESPONSE_ITEM_TYPES = ["message", "output_text", "reasoning", "function_call", "web_search_call"];
const OPERATOR_FIELDS = ["calls", "response", "workingSummary", "question", "missingInformation", "clarification", "materialCandidate", "recoverySummary", "providerDecisionShape", "toolName", "arguments"];

function diagnosticEnum(value: unknown, allowed: readonly string[]): string {
  return typeof value === "string" && allowed.includes(value) ? value : "unknown";
}

export function resolveAiProviderTimeoutMs(overrideMs?: number): number {
  if (Number.isFinite(overrideMs) && Number(overrideMs) > 0) return Number(overrideMs);
  const parsed = Number(process.env.AI_PROVIDER_TIMEOUT_MS || process.env.AI_BUG_REVIEW_TIMEOUT_MS || 30000);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30000;
}

/** Keep longer Operator decisions independent from generic AI request timeouts. */
export function resolveAiOperatorProviderTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.AI_OPERATOR_PROVIDER_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_AI_OPERATOR_PROVIDER_TIMEOUT_MS;
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** Operator reports are not small structured-JSON tasks. Keep this separate
 * from AI_PROVIDER_JSON_MAX_TOKENS while retaining a hard resource ceiling. */
export function resolveAiOperatorMaxOutputTokens(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.AI_OPERATOR_MAX_OUTPUT_TOKENS);
  if (!Number.isFinite(configured) || configured <= 0) return DEFAULT_AI_OPERATOR_MAX_OUTPUT_TOKENS;
  return clampInteger(configured, MIN_AI_JSON_MAX_TOKENS, MAX_AI_OPERATOR_MAX_OUTPUT_TOKENS);
}

export function resolveAiJsonMaxTokens(overrideTokens?: number, env: NodeJS.ProcessEnv = process.env, feature?: AiProviderRequest["feature"]): number {
  if (Number.isFinite(overrideTokens) && Number(overrideTokens) > 0) {
    return clampInteger(Number(overrideTokens), MIN_AI_JSON_MAX_TOKENS, feature === "order_parsing" ? 12_288 : MAX_AI_JSON_MAX_TOKENS);
  }
  const raw = env.AI_PROVIDER_JSON_MAX_TOKENS;
  if (raw == null || raw.trim() === "") return DEFAULT_AI_JSON_MAX_TOKENS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_AI_JSON_MAX_TOKENS;
  return clampInteger(parsed, MIN_AI_JSON_MAX_TOKENS, MAX_AI_JSON_MAX_TOKENS);
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Native wire description shared by durable request review and delivery. No credentials. */
export function describeConfiguredJsonRequest(request: AiProviderRequest, config: NonNullable<AiProviderRequest['providerConfig']>) {
  const endpoint = composeOpenAiChatCompletionsEndpoint(config.endpoint ?? '',config.provider);
  const requestPolicy = resolveOpenAiCompatibleRequestPolicy(endpoint);
  const maxTokens = resolveAiJsonMaxTokens(request.maxTokens,process.env,request.feature);
  const body: Record<string,unknown> = {model:config.model,temperature:0.1,messages:[{role:'system',content:request.system},...buildAssistantVisionMessages({surface:'chat',history:request.conversationMessages,currentText:request.user,currentImages:request.currentImages})],response_format:{type:'json_object'},max_tokens:maxTokens};
  if (requestPolicy.disableThinking) {
    const effort=resolveAiProviderCapabilities(config).reasoning==='deepseek_toggle' ? request.reasoning ?? 'none' : 'none';
    body.thinking={type:effort==='none'?'disabled':'enabled'};
    if (effort!=='none') body.reasoning_effort=effort;
  }
  return {endpoint,body,maxTokens,requestPolicy,timeoutMs:resolveAiProviderTimeoutMs(request.timeoutMs)};
}

export function composeOpenAiChatCompletionsEndpoint(endpoint: string, provider: string | null): string {
  const trimmed = endpoint.trim();
  if (!trimmed) return trimmed;

  try {
    const url = new URL(trimmed);
    const path = trimTrailingSlashes(url.pathname || "");
    const isOpenAi = provider === "openai";
    const isOpenAiCompatible = provider === "openai_compatible";

    if (isOpenAi && (path === "" || path === "/")) {
      url.pathname = "/v1/chat/completions";
      return url.toString();
    }

    if ((isOpenAi || isOpenAiCompatible) && path === "/v1") {
      url.pathname = "/v1/chat/completions";
      return url.toString();
    }

    if (isOpenAi && path === "/chat/completions") {
      url.pathname = "/v1/chat/completions";
      return url.toString();
    }

    return trimmed;
  } catch {
    return trimmed;
  }
}

/** The managed DeepSeek setting historically stores a Chat Completions URL.
 * Responses is a sibling endpoint, so translate only the known official
 * DeepSeek paths; arbitrary compatible-provider endpoints remain untouched. */
export function composeDeepSeekResponsesEndpoint(endpoint: string): string {
  try {
    const url = new URL(endpoint.trim());
    if (url.hostname.toLowerCase() !== "api.deepseek.com") return endpoint;
    const path = trimTrailingSlashes(url.pathname || "");
    if (path === "" || path === "/" || path === "/v1" || path === "/chat/completions" || path === "/v1/chat/completions") {
      url.pathname = "/responses";
      url.search = "";
      return url.toString();
    }
    return endpoint;
  } catch {
    return endpoint;
  }
}

function safeEndpointParts(endpoint: string): { host: string; path: string; label: string } {
  try {
    const url = new URL(endpoint);
    const path = url.pathname || "/";
    return { host: url.host, path, label: `${url.host}${path}` };
  } catch {
    return { host: "invalid-endpoint-url", path: "", label: "invalid-endpoint-url" };
  }
}

function safeEndpointDiagnostic(endpoint: string): string {
  return safeEndpointParts(endpoint).label;
}

function safeProviderDiagnosticToken(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 120).replace(/[^a-zA-Z0-9_.:-]/g, "_");
}

function providerRequestIdFromHeaders(headers: unknown): string | null {
  if (!headers || typeof (headers as { get?: unknown }).get !== "function") return null;
  const get = (headers as { get(name: string): string | null }).get.bind(headers);
  return safeProviderDiagnosticToken(get("x-request-id"))
    ?? safeProviderDiagnosticToken(get("request-id"))
    ?? safeProviderDiagnosticToken(get("x-ds-request-id"));
}

function providerRequestIdFromBody(body: any): string | null {
  return safeProviderDiagnosticToken(body?.request_id)
    ?? safeProviderDiagnosticToken(body?.id);
}

function providerErrorCodeFromBody(body: any): { providerErrorType: string | null; providerErrorCode: string | null } {
  const error = body?.error && typeof body.error === "object" ? body.error : null;
  return {
    providerErrorType: safeProviderDiagnosticToken(error?.type),
    providerErrorCode: safeProviderDiagnosticToken(error?.code),
  };
}

async function readSafeProviderErrorDiagnostics(response: Response): Promise<{
  providerRequestId: string | null;
  providerErrorType: string | null;
  providerErrorCode: string | null;
}> {
  const headerRequestId = providerRequestIdFromHeaders(response.headers);
  try {
    const body = typeof (response as any).clone === "function"
      ? await (response as any).clone().json()
      : typeof (response as any).json === "function"
        ? await (response as any).json()
        : null;
    const errorDiagnostics = providerErrorCodeFromBody(body);
    return {
      providerRequestId: headerRequestId ?? providerRequestIdFromBody(body),
      ...errorDiagnostics,
    };
  } catch {
    return { providerRequestId: headerRequestId, providerErrorType: null, providerErrorCode: null };
  }
}

function classifyHttpFailure(status: number) {
  if (status === 401 || status === 403) return "authentication_failure" as const;
  if (status === 429) return "rate_limit" as const;
  return "http_failure" as const;
}

function logProviderFailure(args: {
  message: string;
  provider: string | null;
  model: string | null;
  endpoint: string;
  status?: number | null;
  providerRequestId?: string | null;
  providerErrorType?: string | null;
  providerErrorCode?: string | null;
  incompleteReason?: string | null;
  failureKind: string;
  timeoutMs: number;
  elapsedMs: number;
  feature?: string;
  useCase?: string;
}) {
  const endpoint = safeEndpointParts(args.endpoint);
  console.warn(args.message, {
    provider: args.provider,
    model: args.model,
    endpointHost: endpoint.host,
    endpointPath: endpoint.path,
    status: args.status ?? null,
    providerRequestId: args.providerRequestId ?? null,
    providerErrorType: args.providerErrorType ?? null,
    providerErrorCode: args.providerErrorCode ?? null,
    incompleteReason: args.incompleteReason ?? null,
    failureKind: args.failureKind,
    timeoutMs: args.timeoutMs,
    elapsedMs: args.elapsedMs,
    feature: args.feature,
    useCase: args.useCase,
  });
}

export class OpenAiCompatibleBugReviewProvider implements AiProviderAdapter {
  async generateBugReview(request: AiProviderRequest): Promise<AiProviderResponse> {
    return this.generateJson(request);
  }

  async generateTriageBrief(request: AiProviderRequest): Promise<AiProviderResponse> {
    return this.generateJson(request);
  }

  async generateJson(request: AiProviderRequest): Promise<AiProviderResponse> {
    const config = request.providerConfig ?? await (async () => {
      // Direct adapter tests and explicitly supplied provider configs must not
      // initialize the database-backed resolver.
      const { aiProviderResolver } = await import("../aiProviderResolver");
      return aiProviderResolver.resolveProvider({ orgId: request.orgId, feature: request.feature });
    })();

    if (!config.enabled || !config.endpoint || !config.apiKey || !config.model || !config.provider) {
      throw new AiProviderUnavailableError("AI provider is not configured.");
    }
    if (config.provider !== "openai" && config.provider !== "openai_compatible") {
      throw new AiProviderUnavailableError(`AI provider ${config.provider} is not supported by the current adapter.`);
    }

    const capabilities = resolveAiProviderCapabilities(config);
    if ((request.currentImages?.length || request.conversationMessages?.some(message => message.images?.length)) && !capabilities.vision) {
      throw new AiProviderUnavailableError("The configured provider/model has no validated image-reading capability. Select a validated vision model or review the original document manually; no visual contents were inferred.");
    }
    const {endpoint, body: requestBody, timeoutMs,maxTokens,requestPolicy} = describeConfiguredJsonRequest(request, config);
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (request.signal?.aborted) controller.abort();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();

    try {
      const response = await fetch(endpoint, {
        method: "POST",
        ...(request.feature === 'feature_review' && {redirect:'error' as const}),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${config.apiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const elapsedMs = Date.now() - started;
        const diagnostics = await readSafeProviderErrorDiagnostics(response);
        const failureKind = classifyHttpFailure(response.status);
        logProviderFailure({
          message: "[AI_PROVIDER] Provider request failed.",
          provider: config.provider,
          model: config.model,
          endpoint,
          status: response.status,
          ...diagnostics,
          failureKind,
          timeoutMs,
          elapsedMs,
          feature: request.feature,
          useCase: request.timeoutUseCase ?? request.feature,
        });
        throw new AiProviderResponseError({
          kind: failureKind,
          status: response.status,
          provider: config.provider,
          model: config.model,
          providerRequestId: diagnostics.providerRequestId,
          message:
          `AI provider endpoint/model is not configured correctly. Provider ${config.provider} returned HTTP ${response.status} for ${safeEndpointDiagnostic(endpoint)} using model ${config.model}.`,
        });
      }

      let body: any;
      try {
        body = await response.json() as any;
      } catch {
        const elapsedMs = Date.now() - started;
        const providerRequestId = providerRequestIdFromHeaders(response.headers);
        logProviderFailure({
          message: "[AI_PROVIDER] Provider response was not valid JSON.",
          provider: config.provider,
          model: config.model,
          endpoint,
          status: response.status,
          providerRequestId,
          failureKind: "malformed_response",
          timeoutMs,
          elapsedMs,
          feature: request.feature,
          useCase: request.timeoutUseCase ?? request.feature,
        });
        throw new AiProviderResponseError({
          kind: "malformed_response",
          status: response.status,
          provider: config.provider,
          model: config.model,
          providerRequestId,
          message: "AI provider response could not be parsed safely.",
        });
      }
      const providerRequestId = providerRequestIdFromHeaders(response.headers) ?? providerRequestIdFromBody(body);
      const finishReason = body?.choices?.[0]?.finish_reason ?? null;
      if (finishReason === "length") {
        const elapsedMs = Date.now() - started;
        logProviderFailure({
          message: "[AI_PROVIDER] Provider response was truncated.",
          provider: config.provider,
          model: config.model,
          endpoint,
          status: response.status,
          providerRequestId,
          failureKind: "truncated_output",
          timeoutMs,
          elapsedMs,
          feature: request.feature,
          useCase: request.timeoutUseCase ?? request.feature,
        });
        throw new AiProviderResponseError({
          kind: "truncated_output",
          status: response.status,
          provider: config.provider,
          model: config.model,
          providerRequestId,
          message: "AI provider response exceeded the configured output limit.",
        });
      }
      const rawText = body?.choices?.[0]?.message?.content;
      if (typeof rawText !== "string" || rawText.trim() === "") {
        const elapsedMs = Date.now() - started;
        logProviderFailure({
          message: "[AI_PROVIDER] Provider response did not include usable content.",
          provider: config.provider,
          model: config.model,
          endpoint,
          status: response.status,
          providerRequestId,
          failureKind: "empty_response",
          timeoutMs,
          elapsedMs,
          feature: request.feature,
          useCase: request.timeoutUseCase ?? request.feature,
        });
        throw new AiProviderResponseError({
          kind: "empty_response",
          status: response.status,
          provider: config.provider,
          model: config.model,
          providerRequestId,
          message: "AI provider response did not include usable message content.",
        });
      }

      return {
        rawText,
        provider: config.provider,
        model: config.model,
        requestMetadata: {
          latencyMs: Date.now() - started,
          promptVersion: request.promptVersion,
          repairAttempt: Boolean(request.repairAttempt),
          mode: config.mode,
          source: config.source,
          providerRequestId,
          providerResponseId: safeProviderDiagnosticToken(body?.id),
          usage: body?.usage ?? null,
          finishReason,
          maxTokens,
          timeoutMs,
          timeoutUseCase: request.timeoutUseCase ?? request.feature,
          providerFamily: requestPolicy.family,
        },
      };
    } catch (error) {
      request.signal?.throwIfAborted();
      if (controller.signal.aborted) {
        const elapsedMs = Date.now() - started;
        logProviderFailure({
          message: "[AI_PROVIDER] Provider request timed out.",
          feature: request.feature,
          useCase: request.timeoutUseCase ?? request.feature,
          timeoutMs,
          elapsedMs,
          provider: config.provider,
          model: config.model,
          endpoint,
          failureKind: "timeout",
        });
        throw new AiProviderTimeoutError({
          timeoutMs,
          elapsedMs,
          provider: config.provider,
          model: config.model,
          useCase: request.timeoutUseCase ?? request.feature,
        });
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      request.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /** Native Chat Completions and Responses transports for the existing Operator loop.
   * Function calls are returned as the runtime's ordinary call_tools decision;
   * public research uses screened server tools instead of native web_search. */
  async generateOperatorDecision(request: AiProviderOperatorRequest): Promise<AiProviderResponse> {
    try { return await this.nativeDecision(request); }
    catch (error) {
      request.signal?.throwIfAborted();
      if (error instanceof AiProviderResponseError || error instanceof AiProviderTimeoutError || error instanceof AiProviderUnavailableError) throw error;
      throw new AiProviderResponseError({ kind: "internal_error", message: "Native Operator request could not be processed." });
    }
  }

  private async nativeDecision(request: AiProviderOperatorRequest): Promise<AiProviderResponse> {
    const config = request.providerConfig ?? await (async () => {
      const { aiProviderResolver } = await import("../aiProviderResolver");
      return aiProviderResolver.resolveProvider({ orgId: request.orgId, feature: request.feature });
    })();
    const capabilities = resolveAiProviderCapabilities(config);
    const chat = config.provider === "openai" && capabilities.functionTools;
    if (!config.enabled || !config.endpoint || !config.apiKey || !config.model || !config.provider || (!chat && !capabilities.responsesApi)) {
      throw new AiProviderUnavailableError("Native Operator tools are not configured for this provider.");
    }
    if ((request.currentImages?.length || request.conversationMessages?.some(message => message.images?.length)) && !capabilities.vision) {
      throw new AiProviderUnavailableError("The configured provider/model does not support visual document reading.");
    }
    const endpoint = chat ? composeOpenAiChatCompletionsEndpoint(config.endpoint, config.provider) : composeDeepSeekResponsesEndpoint(config.endpoint);
    const timeoutMs = resolveAiProviderTimeoutMs(request.timeoutMs);
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    request.signal?.addEventListener("abort", onExternalAbort, { once: true });
    if (request.signal?.aborted) controller.abort();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    let attempt: ReturnType<typeof nativeAttempt> | undefined;
    try {
      const providerFunctions = request.toolCatalog.map((tool, index) => ({ providerName: nativeFunctionName(index, tool.name), tool }));
      const providerFunctionNames = new Map(providerFunctions.map(({ providerName, tool }) => [providerName, tool.name]));
      const functions = providerFunctions.map(({ providerName: name, tool }) => ({ name, description: `${tool.name}: ${tool.description}`, parameters: chat ? tool.inputSchema ?? { type: "object", properties: {} } : deepSeekFunctionParameters(tool.inputSchema) }));
      if (request.allowClarification) {
        functions.push(clarificationFunction);
        providerFunctionNames.set(clarificationFunction.name, clarificationFunction.name);
      }
      const messages = [{ role: "system", content: request.system }, ...buildAssistantVisionMessages({ surface: chat ? "chat" : "responses", history: request.conversationMessages, currentText: request.user, currentImages: request.currentImages })];
      const continuation = request.responseContinuation ?? [];
      const items = [...messages, ...continuation];
      const tools = functions.map(fn => chat ? { type: "function", function: fn } : { type: "function", ...fn });
      const maxOutputTokens = resolveAiOperatorMaxOutputTokens();
      const wire = JSON.stringify({ model: config.model, ...(tools.length ? { tools, tool_choice: "auto" } : {}), ...(chat ? {
          messages: items, max_completion_tokens: maxOutputTokens,
          ...(/^gpt-5/i.test(config.model) ? { reasoning_effort: request.reasoning === "none" ? "minimal" : request.reasoning ?? "low" } : {}),
        } : {
          input: items,
          // Keep reasoning bounded and ephemeral; continuation already carries
          // provider reasoning without persisting or exposing it to the user.
          reasoning: { effort: request.reasoning ?? "low" },
          max_output_tokens: maxOutputTokens,
        }) });
      request.signal?.throwIfAborted();
      attempt = nativeAttempt({ chat, model: config.model, sequence: request.operatorRequestSequence, retry: request.repairAttempt, timeoutMs, maxOutputTokens, messages, tools, continuation, body: wire });
      recordProviderAttempt();
      let response: Response;
      try {
        response = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` }, signal: controller.signal, body: wire });
      } catch {
        throw new AiProviderResponseError({ kind: "network_failure", message: "Native Operator transport failed." });
      }
      attempt.httpStatus = response.status;
      if (!response.ok) {
        const failureKind = classifyHttpFailure(response.status);
        void response.body?.cancel().catch(() => {});
        throw new AiProviderResponseError({ kind: failureKind, status: response.status, message: `Native Operator request returned HTTP ${response.status}.` });
      }
      let body: any;
      try { body = await response.json(); }
      catch (error) {
        // Undici may create errors in another JS realm.
        const name = types.isNativeError(error) ? error.name : null;
        if (name === "TypeError") throw new AiProviderResponseError({ kind: "network_failure", message: "Native Operator response body could not be received." });
        if (name === "SyntaxError") throw new AiProviderResponseError({ kind: "malformed_response_json", message: "Native Operator response was not valid JSON." });
        throw error;
      }
      const tokenCount=(value:unknown)=>typeof value==='number' && Number.isSafeInteger(value) && value>=0 ? value : undefined;
      attempt.inputTokens=tokenCount(body?.usage?.input_tokens ?? body?.usage?.prompt_tokens);
      attempt.outputTokens=tokenCount(body?.usage?.output_tokens ?? body?.usage?.completion_tokens);
      attempt.reasoningTokens=tokenCount(body?.usage?.output_tokens_details?.reasoning_tokens ?? body?.usage?.completion_tokens_details?.reasoning_tokens);
      if (chat) {
        const choice = body?.choices?.[0];
        attempt.reason = diagnosticEnum(choice?.finish_reason, ["stop", "length", "content_filter", "tool_calls", "function_call"]);
        attempt.outputItemTypes = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls.slice(0, 32).map((call: any) => diagnosticEnum(call?.type, ["function"])) : choice?.message ? ["message"] : [];
        const result = parseNativeChat(body, providerFunctionNames, attempt.model, attempt.requestSequence ?? undefined, request.allowClarification);
        attempt.responseStatus = "completed";
        result.requestMetadata.transportAttempt = attempt;
        result.model = config.model;
        return result;
      }
      const providerRequestId = null;
      const receivedOutput = Array.isArray(body?.output) ? body.output : [];
      const responseStatus = diagnosticEnum(body?.status, RESPONSE_STATUSES);
      const incompleteReason = body?.incomplete_details?.reason == null ? null : diagnosticEnum(body.incomplete_details.reason, ["max_output_tokens", "content_filter"]);
      const outputItemTypes = receivedOutput.slice(0, 32).map((item: any) => diagnosticEnum(item?.type, RESPONSE_ITEM_TYPES));
      const outputItemStatuses = receivedOutput.slice(0, 32).map((item: any) => diagnosticEnum(item?.status, RESPONSE_STATUSES));
      const cutoffReads = responseStatus === "incomplete" && incompleteReason === "max_output_tokens" && body?.error == null && request.completedReadOperationIds
        ? completedOperatorReads(receivedOutput,providerFunctionNames,request.completedReadOperationIds)
        : [];
      const recoveredCompletedReads = cutoffReads.length > 0;
      if (responseStatus === "incomplete" && incompleteReason === "max_output_tokens") {
        const calls = (receivedOutput as Array<{ type?: unknown; status?: unknown } | null>).filter(item => item?.type === "function_call");
        attempt.recoveredReadCalls = cutoffReads.length;
        attempt.discardedToolCalls = calls.length - cutoffReads.length;
        attempt.incompleteToolCalls = calls.filter(item => item?.status !== "completed").length;
      }
      const output = recoveredCompletedReads ? cutoffReads : receivedOutput;
      Object.assign(attempt, { responseStatus, reason: incompleteReason, outputItemTypes, outputItemStatuses });
      const functionCallItems = output.filter((item: any) => item?.type === "function_call");
      const functionCalls: Array<{ name: string; arguments?: unknown; call_id?: unknown }> = functionCallItems.filter((item: { name?: unknown; arguments?: unknown; call_id?: unknown }): item is { name: string; arguments?: unknown; call_id?: unknown } =>
        typeof item.name === "string" && providerFunctionNames.has(item.name),
      );
      const decodedFunctionCalls: Array<{ toolName: string; arguments: Record<string, unknown>; argumentDecodeSucceeded: boolean }> = functionCalls.map((item) => ({
        toolName: providerFunctionNames.get(item.name)!,
        ...decodeDeepSeekFunctionArguments(item.arguments),
      }));
      const nativeWebSearchCalls = output.filter((item: any) => item?.type === "web_search_call");
      const outputTextFragments = deepSeekOutputTextFragments(output);
      const finalText = outputTextFragments.join("");
      // DeepSeek can put a complete reasoning block in the same visible
      // message item as its terminal answer. It is never user-facing output.
      // Remove it only when a non-empty, control-free terminal payload remains;
      // incomplete or unknown control text stays on the safe-rejection path.
      const normalizedTerminalText = normalizeDeepSeekTerminalText(finalText);
      const incompleteEnvelope = !recoveredCompletedReads && (responseStatus !== "completed" || body?.incomplete_details != null ||
        body?.error != null || !Array.isArray(body?.output) ||
        output.some((item: any) => !item || typeof item !== "object" || ("status" in item && item.status !== "completed")));
      const invalidFunctionCalls = functionCallItems.length !== functionCalls.length || functionCalls.length > ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION
        || decodedFunctionCalls.some(call => !call.argumentDecodeSucceeded)
        || functionCalls.some(call => !validCallId(call.call_id))
        || new Set(functionCalls.map(call => call.call_id)).size !== functionCalls.length;
      console.info("[AI_OPERATOR_TRACE]", {
        stage: "provider_decision_received", requestSequence: request.operatorRequestSequence ?? null,
        responseStatus, outputItemTypes, structuredToolCallDetected: decodedFunctionCalls.length > 0,
        toolCallCount: decodedFunctionCalls.length,
      });
      if (decodedFunctionCalls.length) {
        console.info("[AI_OPERATOR_TRACE]", {
          stage: "tool_call_detected", requestSequence: request.operatorRequestSequence ?? null,
          toolCallCount: decodedFunctionCalls.length,
        });
        console.info("[AI_OPERATOR_TRACE]", {
          stage: "argument_decode", requestSequence: request.operatorRequestSequence ?? null,
          succeeded: decodedFunctionCalls.every((call) => call.argumentDecodeSucceeded),
          successCount: decodedFunctionCalls.filter((call) => call.argumentDecodeSucceeded).length,
          failureCount: decodedFunctionCalls.filter((call) => !call.argumentDecodeSucceeded).length,
        });
      }
      const malformedControlEnvelope = resemblesOperatorControlEnvelope(normalizedTerminalText);
      const controlProtocol = hasProviderControlProtocol(normalizedTerminalText);
      const terminalText = malformedControlEnvelope || controlProtocol ? "" : normalizedTerminalText;
      const terminalClassification = terminalText ? "provider_message" : null;
      const parseClassification = incompleteEnvelope ? "incomplete_envelope" : invalidFunctionCalls ? "invalid_function_calls" : functionCalls.length ? "function_calls"
        : malformedControlEnvelope ? "invalid_control_envelope" : controlProtocol ? "provider_control_protocol" : terminalText ? "terminal_completion" : "empty_response";
      const responseMetadata = deepSeekOperatorResponseMetadata({
        output, outputItemTypes, outputItemStatuses, functionCallItems, functionCalls, decodedFunctionCalls,
        outputTextFragments, finalText, responseStatus, terminalClassification, parseClassification, controlProtocolDetected: controlProtocol || malformedControlEnvelope,
      });
      if (incompleteEnvelope) {
        const failureKind = responseStatus === "incomplete" && incompleteReason === "max_output_tokens" ? "truncated_output" : "malformed_response";
        throw new AiProviderResponseError({ kind: failureKind, status: response.status, provider: config.provider, model: config.model, providerRequestId, message: "DeepSeek Responses did not return a complete Operator result.", responseMetadata });
      }
      if (invalidFunctionCalls || nativeWebSearchCalls.length || output.some((item: any) => !RESPONSE_ITEM_TYPES.includes(item.type))) {
        throw new AiProviderResponseError({ kind: "provider_protocol_failure", status: response.status, provider: config.provider, model: config.model, providerRequestId, message: "DeepSeek returned an invalid function-call batch.", responseMetadata });
      }
      if (!functionCalls.length && (controlProtocol || malformedControlEnvelope)) {
        throw new AiProviderResponseError({ kind: "provider_protocol_failure", status: response.status, provider: config.provider, model: config.model, providerRequestId, message: "DeepSeek returned an unconsumed tool-control protocol.", responseMetadata });
      }
      const ask = functionCalls.findIndex(call => call.name === clarificationFunction.name);
      if (ask !== -1) return { provider: config.provider, model: config.model, operatorClarification: true,
        rawText: decodeClarification(decodedFunctionCalls[ask]!.arguments, request.allowClarification, functionCalls.length), requestMetadata: { ...responseMetadata, transportAttempt: attempt } };
      const rawText = functionCalls.length
        ? JSON.stringify({ kind: "call_tools", calls: decodedFunctionCalls.map((call) => ({ toolName: call.toolName, arguments: call.arguments })), workingSummary: "Continuing authorized investigation." })
        : terminalText ? JSON.stringify({ kind: "complete", response: terminalText }) : "";
      if (!rawText.trim()) throw new AiProviderResponseError({ kind: "empty_response", status: response.status, provider: config.provider, model: config.model, providerRequestId, message: "DeepSeek Responses did not include a usable function call, web-search continuation, or final answer.", responseMetadata });
      const result: AiProviderResponse = {
        rawText,
        ...(recoveredCompletedReads && {recoveredCompletedReads: true}),
        provider: config.provider,
        model: config.model,
        requestMetadata: {
          latencyMs: Date.now() - started, promptVersion: request.promptVersion, mode: config.mode, source: config.source,
          transportAttempt: attempt,
          apiSurface: "deepseek_responses", toolChoice: "auto", nativeWebSearch: false,
          configuredOperatorMaxOutputTokens: resolveAiOperatorMaxOutputTokens(),
          requestSequence: request.operatorRequestSequence ?? null, responseStatus, httpStatus: response.status,
          ...responseMetadata,
          functionCallCount: functionCalls.length,
          functionArgumentDecodeSucceeded: decodedFunctionCalls.length ? decodedFunctionCalls.every((call) => call.argumentDecodeSucceeded) : null,
          continuationReason: functionCalls.length ? "function_calls" : null,
          timeoutMs, timeoutUseCase: request.timeoutUseCase ?? request.feature,
        },
      };
      if (functionCalls.length) {
        // The loop reads this field directly. Keep replay data out of generic
        // result diagnostics (object spread, JSON serialization and inspection).
        const continuation = { functionCalls: functionCalls.map(item => ({ callId: item.call_id, toolName: providerFunctionNames.get(item.name)! })) };
        const items = output.flatMap((item: any) => {
          if (item.type === "function_call") return [{ type: item.type, call_id: item.call_id, name: item.name, arguments: typeof item.arguments === "string" ? item.arguments : JSON.stringify(item.arguments) }];
          if (item.type !== "reasoning") return [];
          return [Object.fromEntries(Object.entries(item).filter(([key]) => ["type", "id", "status", "summary", "content", "encrypted_content"].includes(key)))];
        });
        Object.defineProperty(continuation, "items", { value: items });
        Object.defineProperty(result, "operatorContinuation", { value: continuation });
      }
      return result;
    } catch (error) {
      if (request.signal?.aborted) {
        if (attempt) attempt.outcome = "cancelled";
        request.signal.throwIfAborted();
      }
      if (controller.signal.aborted) {
        const elapsedMs = Date.now() - started;
        if (attempt) attempt.outcome = "timeout";
        const timeoutError = new AiProviderTimeoutError({ timeoutMs, elapsedMs, provider: attempt?.provider ?? null, model: attempt?.model ?? null, useCase: "assistant_operator_decision" });
        if (attempt) timeoutError.responseMetadata = { transportAttempt: attempt };
        throw timeoutError;
      }
      const safe = error instanceof AiProviderResponseError ? error : new AiProviderResponseError({ kind: "internal_error", message: "Native Operator request could not be processed." });
      if (attempt) {
        attempt.outcome = safe.kind;
        safe.status = attempt.httpStatus;
        safe.model = attempt.model;
        safe.provider = attempt.provider;
        safe.responseMetadata = { ...safe.responseMetadata, transportAttempt: attempt };
      }
      throw safe;
    } finally {
      clearTimeout(timeout); request.signal?.removeEventListener("abort", onExternalAbort);
      if (attempt) {
        attempt.elapsedMs = Math.max(0, Date.now() - started);
        recordOperatorTransportAttempt(attempt);
        console.info("[AI_OPERATOR_TRACE]", { stage: "transport_attempt", ...attempt });
      }
    }
  }
}

function validCallId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(id);
}


// The envelope is incomplete. Only an explicitly completed read item is
// independently eligible. Even valid-looking JSON in an incomplete item is ignored.
function completedOperatorReads(output: any[], names: ReadonlyMap<string,string>, reads: ReadonlySet<string>) {
  const calls=output.filter(item=>item?.type==="function_call");
  if (calls.length>ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION) return [];
  return calls.filter(item=>{
    if (item.status!=="completed" || !validCallId(item.call_id) ||
      calls.filter(other=>other.call_id===item.call_id).length!==1) return false;
    const name=names.get(item.name);
    const decoded=decodeDeepSeekFunctionArguments(item.arguments);
    if (!name || !decoded.argumentDecodeSucceeded) return false;
    if (name==="application.inspect" || name==="application.discover") return true;
    return name==="application.dispatch" && typeof decoded.arguments.operation==="string" && reads.has(decoded.arguments.operation);
  });
}

function parseNativeChat(body: any, names: Map<string, string>, model: string, sequence?: number, allowClarification?: boolean): AiProviderResponse {
  const reject = (kind: "malformed_response" | "truncated_output" | "provider_protocol_failure" = "malformed_response"): never => {
    throw new AiProviderResponseError({ provider: "openai", model, kind, message: "Invalid native Chat Completions response." });
  };
  if (body?.error || !Array.isArray(body?.choices) || body.choices.length !== 1) return reject();
  const choice = body.choices[0];
  if (choice?.finish_reason === "length") return reject("truncated_output");
  const message = choice?.message;
  if (message?.role !== "assistant" || message.function_call != null || message.refusal != null) return reject();
  const result: AiProviderResponse = { provider: "openai", model, rawText: "", requestMetadata: { apiSurface: "chat_completions", requestSequence: sequence, responseStatus: "completed" } };
  if (choice.finish_reason === "stop" && message.tool_calls === undefined) {
    const text = message.content;
    if (typeof text !== "string" || !text.trim() || resemblesOperatorControlEnvelope(text) || hasProviderControlProtocol(text)) return reject("provider_protocol_failure");
    result.rawText = JSON.stringify({ kind: "complete", response: text.trim() });
    return result;
  }
  const batch = message.tool_calls;
  if (choice.finish_reason !== "tool_calls" || !Array.isArray(batch) || !batch.length || batch.length > ASSISTANT_OPERATOR_MAX_TOOL_CALLS_PER_DECISION) return reject();
  const ids = new Set<string>();
  const calls = batch.map(call => {
    const fn = call?.function;
    if (call?.type !== "function" || !validCallId(call.id) || ids.has(call.id) || !names.has(fn?.name) || typeof fn.arguments !== "string") return reject();
    ids.add(call.id);
    const decoded = decodeDeepSeekFunctionArguments(fn.arguments);
    if (!decoded.argumentDecodeSucceeded) return reject();
    return { toolName: names.get(fn.name)!, arguments: decoded.arguments };
  });
  const ask = batch.findIndex(call => call.function.name === clarificationFunction.name);
  if (ask !== -1) return { ...result, operatorClarification: true, rawText: decodeClarification(calls[ask]!.arguments, allowClarification, calls.length) };
  result.rawText = JSON.stringify({ kind: "call_tools", calls });
  const continuation = { functionCalls: batch.map((call, i) => ({ callId: call.id, toolName: calls[i]!.toolName })) };
  const tool_calls = batch.map(({ id, function: fn }) => ({ id, type: "function", function: { name: fn.name, arguments: fn.arguments } }));
  Object.defineProperty(continuation, "items", { value: [{ role: "assistant", content: null, tool_calls }] });
  Object.defineProperty(result, "operatorContinuation", { value: continuation });
  return result;
}

function decodeDeepSeekFunctionArguments(value: unknown): { arguments: Record<string, unknown>; argumentDecodeSucceeded: boolean } {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    if (Buffer.byteLength(JSON.stringify(value)) > 64_000) return { arguments: {}, argumentDecodeSucceeded: false };
    return { arguments: value as Record<string, unknown>, argumentDecodeSucceeded: true };
  }
  if (typeof value !== "string" || Buffer.byteLength(value) > 64_000) return { arguments: {}, argumentDecodeSucceeded: false };
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { arguments: parsed as Record<string, unknown>, argumentDecodeSucceeded: true }
      : { arguments: {}, argumentDecodeSucceeded: false };
  } catch {
    return { arguments: {}, argumentDecodeSucceeded: false };
  }
}

/** DeepSeek's Responses output may represent visible text as ordinary message
 * parts or a top-level output_text item. Preserve item order and never read
 * reasoning content. */
function deepSeekOutputTextFragments(output: readonly any[]): string[] {
  return output.flatMap((item) => {
    if (item?.type === "output_text" && typeof item.text === "string") return [item.text];
    if (item?.type !== "message" || (item.role !== undefined && item.role !== "assistant")) return [];
    if (typeof item.content === "string") return [item.content];
    return Array.isArray(item.content)
      ? item.content.filter((part: any) => part?.type === "output_text" && typeof part.text === "string").map((part: any) => part.text)
      : [];
  });
}

function stripKnownDeepSeekTransportSuffix(value: string): { text: string; stripped: boolean } {
  const trimmed = value.trim();
  const text = trimmed.replace(/<\/parameter>\s*$/i, "").trim();
  return { text, stripped: text !== trimmed };
}

/**
 * Remove only complete reasoning blocks when an ordinary terminal response
 * remains. An unclosed marker, a reasoning-only output, or any other control
 * protocol remains untouched so the established safe-rejection boundary owns
 * it. This never exposes the removed provider reasoning to the Operator.
 */
function normalizeDeepSeekTerminalText(value: string): string {
  const trimmed = value.trim();
  // Only discard a leading block. Never edit JSON fields (especially tool
  // arguments), or join arbitrary prose on either side of a reasoning block.
  const block = /^<think(?:\s[^>]*)?>([\s\S]*?)<\/think>/i.exec(trimmed);
  if (!block || /<think\b/i.test(block[1]!)) return trimmed;
  const withoutCompleteReasoning = trimmed.slice(block[0].length).trim();
  if (withoutCompleteReasoning === trimmed || !withoutCompleteReasoning || hasProviderControlProtocol(withoutCompleteReasoning)) return trimmed;
  return withoutCompleteReasoning;
}

function deepSeekOperatorResponseMetadata(input: {
  output: readonly any[];
  outputItemTypes: string[];
  outputItemStatuses: string[];
  functionCallItems: readonly any[];
  functionCalls: readonly any[];
  decodedFunctionCalls: ReadonlyArray<{ argumentDecodeSucceeded: boolean }>;
  outputTextFragments: readonly string[];
  finalText: string;
  responseStatus: string;
  terminalClassification: string | null;
  parseClassification: string;
  controlProtocolDetected: boolean;
}): Record<string, unknown> {
  const trimmed = input.finalText.trim();
  const suffix = stripKnownDeepSeekTransportSuffix(input.finalText);
  return {
    outputItemCount: Math.min(input.output.length, 64), outputItemTypes: input.outputItemTypes, outputItemStatuses: input.outputItemStatuses,
    functionCallItemCount: Math.min(input.functionCallItems.length, 24), functionCallCount: Math.min(input.functionCalls.length, 24),
    functionArgumentDecodeSucceeded: input.decodedFunctionCalls.length ? input.decodedFunctionCalls.every((call) => call.argumentDecodeSucceeded) : null,
    messageOutputTextPresent: input.outputTextFragments.length > 0, outputTextItemCount: Math.min(input.outputTextFragments.length, 64), outputTextLengths: input.outputTextFragments.slice(0, 32).map((fragment) => Math.min(fragment.length, 1_000_000)),
    textBeginsKnownTransportMarker: /^<\/?parameter>/i.test(trimmed), textEndsKnownTransportMarker: /<\/parameter>\s*$/i.test(trimmed),
    finalTextRemainingAfterTransportStripping: Boolean(suffix.text), finalTextLength: Math.min(input.finalText.length, 1_000_000),
    responseStatus: input.responseStatus, terminalClassification: input.terminalClassification,
    decisionDiscriminator: null, structuredDecisionPresent: false,
    parseClassification: input.parseClassification, controlProtocolDetected: input.controlProtocolDetected,
  };
}

export function resemblesOperatorControlEnvelope(value: string): boolean {
  if (!value.trimStart().startsWith("{") && /\{\s*"kind"\s*:/.test(value)) return true;
  if (/"(?:tool_calls|function_call|reasoning_content|calls|toolName|workingSummary)"\s*:|"type"\s*:\s*"(?:function_call(?:_output)?|reasoning)"|"kind"\s*:\s*"(?:complete|fail|call_tools|ask_user|continue)"/i.test(value)) return true;
  let candidate = value.trim();
  if (candidate.startsWith("```")) candidate = candidate.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  if (candidate.startsWith('"')) {
    try { candidate = JSON.parse(candidate); } catch { candidate = candidate.slice(1).replace(/\\"/g, '"'); }
  }
  if (!candidate.trimStart().startsWith("{")) return false;
  try {
    const object = JSON.parse(candidate);
    return Object.prototype.hasOwnProperty.call(object, "kind") && (["continue", "call_tools", "ask_user", "complete", "fail"].includes(object.kind)
      || OPERATOR_FIELDS.some(field => Object.prototype.hasOwnProperty.call(object, field)));
  } catch {
    return /"kind"\s*(?::|$)/.test(candidate);
  }
}

/** DeepSeek V4's tool transport is less reliable with discriminated oneOf
 * arrays. This adapter-only projection preserves all business fields while
 * using one permissive object envelope; runtime schemas remain authoritative. */
export function deepSeekFunctionParameters(schema: Record<string, unknown> | undefined): Record<string, unknown> {
  const transform = (value: unknown): unknown => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.oneOf)) {
      const variants = record.oneOf.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item));
      const variantProperties = variants.map((variant) => transform(variant.properties) as Record<string, unknown>);
      const properties = Object.fromEntries(Array.from(new Set(variantProperties.flatMap((variant) => Object.keys(variant)))).map((key) => {
        const values = variantProperties.flatMap((variant) => Object.prototype.hasOwnProperty.call(variant, key) ? [variant[key]] : []);
        const unique = Array.from(new Map(values.map((item) => [JSON.stringify(item), item])).values());
        return [key, unique.length === 1 ? unique[0] : { anyOf: unique }];
      }));
      // Do not copy a branch-specific discriminator const: the final branch
      // would otherwise make all earlier operations impossible to emit.
      properties.op = { type: "string" };
      return { type: "object", additionalProperties: false, required: ["op"], properties };
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, transform(item)]));
  };
  return (transform(schema ?? { type: "object", additionalProperties: true }) ?? { type: "object", additionalProperties: true }) as Record<string, unknown>;
}

export function hasProviderControlProtocol(text: string): boolean {
  return /DSML|<\/?(?:think|thinking|reasoning|parameter|tool(?:_calls?|_use|_result)?|function(?:_calls?)?|invoke)\b|<\/?[|｜]/i.test(text);
}

/** Dotted PrintersHero namespaces are invalid DeepSeek function identifiers.
 * The index makes the transport alias unambiguous without changing registry names. */
function nativeFunctionName(index: number, toolName: string): string {
  return `ph_${index}_${toolName.replace(/[^a-zA-Z0-9_-]/g, "_")}`.slice(0, 64);
}

export function createConfiguredAiProvider(): AiProviderAdapter {
  return new OpenAiCompatibleBugReviewProvider();
}
