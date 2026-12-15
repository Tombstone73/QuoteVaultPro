import { z } from "zod";

const count = z.number().int().nonnegative().safe();
const responseStatus = z.enum(["completed", "incomplete", "failed", "in_progress", "queued", "cancelled", "unknown"]);
export const operatorModel = z.enum(["deepseek-flash", "deepseek-v4-flash-vision-exp", "deepseek-v4-pro", "deepseek-v4-flash", "gpt-4o", "gpt-4o-mini", "gpt-4.1", "gpt-4.1-mini", "gpt-4.1-nano", "gpt-5", "gpt-5-mini", "gpt-5-nano", "unknown"]);
export const operatorProviderAttemptSchema = z.object({
  requestSequence: count.nullable(), retry: z.boolean(), apiSurface: z.enum(["chat_completions", "deepseek_responses"]),
  provider: z.enum(["openai", "openai_compatible"]), model: operatorModel,
  requestBodyBytes: count, inputBytes: count, messageBytes: count, schemaBytes: count, continuationBytes: count,
  continuationCount: count, maxOutputTokens: count, timeoutMs: z.number().finite().positive(), elapsedMs: count,
  httpStatus: z.number().int().min(100).max(599).nullable(),
  inputTokens: count.optional(), outputTokens: count.optional(), reasoningTokens: count.optional(),
  recoveredReadCalls: count.optional(), discardedToolCalls: count.optional(), incompleteToolCalls: count.optional(),
  responseStatus: responseStatus.nullable(), outputItemStatuses: z.array(responseStatus).max(32).optional(),
  reason: z.enum(["max_output_tokens", "content_filter", "stop", "length", "tool_calls", "function_call", "unknown"]).nullable(),
  outputItemTypes: z.array(z.enum(["message", "output_text", "reasoning", "function_call", "web_search_call", "function", "unknown"])).max(32),
  outcome: z.enum(["success", "cancelled", "timeout", "http_failure", "authentication_failure", "rate_limit", "malformed_response", "empty_response", "truncated_output", "provider_protocol_failure", "network_failure", "malformed_response_json", "internal_error"]),
}).strict();
export type OperatorProviderAttempt = z.infer<typeof operatorProviderAttemptSchema>;
