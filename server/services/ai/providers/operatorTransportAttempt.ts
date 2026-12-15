import type { AiProviderFailureKind } from "./AiProviderAdapter";
import { operatorModel } from "@shared/operatorProviderAttempt";

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Only fixed labels and UTF-8 counts cross the transport measurement boundary. */
export function nativeAttempt(input: {
  chat: boolean; model: string; sequence?: number; retry?: boolean; timeoutMs: number; maxOutputTokens: number;
  body: string; messages: readonly unknown[]; tools: readonly unknown[]; continuation: readonly unknown[];
}) {
  const model = input.model.trim().toLowerCase().replace(/-\d{4}-\d{2}-\d{2}$/, "");
  const messageBytes = jsonBytes(input.messages);
  const continuationBytes = input.continuation.length ? jsonBytes(input.continuation) : 0;
  return {
    requestSequence: Number.isSafeInteger(input.sequence) && input.sequence! > 0 ? input.sequence! : null,
    retry: input.retry === true, apiSurface: input.chat ? "chat_completions" : "deepseek_responses",
    provider: input.chat ? "openai" : "openai_compatible", model: operatorModel.safeParse(model).success ? model : "unknown",
    // The wire array always starts with a system message. Joining two JSON
    // arrays replaces their adjacent closing/opening brackets with one comma.
    requestBodyBytes: Buffer.byteLength(input.body), inputBytes: messageBytes + (continuationBytes ? continuationBytes - 1 : 0), messageBytes,
    schemaBytes: input.tools.length ? jsonBytes(input.tools) : 0, continuationBytes,
    continuationCount: input.continuation.length, maxOutputTokens: input.maxOutputTokens, timeoutMs: input.timeoutMs,
    inputTokens: undefined as number|undefined, outputTokens: undefined as number|undefined, reasoningTokens: undefined as number|undefined,
    recoveredReadCalls: undefined as number | undefined, discardedToolCalls: undefined as number | undefined,
    incompleteToolCalls: undefined as number | undefined,
    elapsedMs: 0, httpStatus: null as number | null, responseStatus: null as string | null, reason: null as string | null,
    outputItemTypes: [] as string[], outputItemStatuses: [] as string[], outcome: "success" as AiProviderFailureKind | "success" | "timeout" | "cancelled",
  };
}
