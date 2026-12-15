import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { operatorProviderAttemptSchema } from "@shared/operatorProviderAttempt";
import { OpenAiCompatibleBugReviewProvider } from "../services/ai/providers/configuredProvider";
import type { AiProviderOperatorRequest } from "../services/ai/providers/AiProviderAdapter";
import { getOperatorTransportAttempts, measureOperatorTurn } from "../services/assistant/operatorTurnMetrics";

const secret = "PRIVATE_SYNTHETIC_PAYLOAD";
const originalFetch = global.fetch;
const adapter = new OpenAiCompatibleBugReviewProvider();
function request(chat: boolean): AiProviderOperatorRequest {
  return { orgId: secret, feature: "assistant", system: secret, user: secret + "\u03c0", promptVersion: "fixture",
    toolCatalog: [{ name: "inventory.read", description: secret }], responseContinuation: [{ content: secret }], operatorRequestSequence: 2, repairAttempt: true,
    providerConfig: { enabled: true, provider: chat ? "openai" : "openai_compatible", model: chat ? "gpt-4o-mini-2024-07-18" : "deepseek-v4-flash",
      endpoint: chat ? "https://api.openai.com/v1" : `https://api.deepseek.com/${secret}`, apiKey: secret, source: "fixture", mode: "fixture" } };
}
const info = () => jest.spyOn(console, "info").mockImplementation(() => undefined);
let trace: ReturnType<typeof info>;
beforeEach(() => { trace = info(); });
afterEach(() => { global.fetch = originalFetch; jest.restoreAllMocks(); });
function attempts() { return trace.mock.calls.map(call => call[1] as any).filter(row => row?.stage === "transport_attempt"); }
function stub(fn: () => Promise<unknown>) { global.fetch = jest.fn(fn) as typeof fetch; }
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

test.each([true, false])("records exactly one safe wire measurement, chat=%s", async chat => {
  stub(async () => Response.json(chat ? { id: secret, choices: [{ finish_reason: "stop", message: { role: "assistant", content: secret } }] }
    : { id: secret, status: "completed", output: [{ type: "reasoning", content: secret }, { type: "message", content: secret }] }));
  const req = request(chat);
  const result = await adapter.generateOperatorDecision(req);
  const wire = (global.fetch as jest.MockedFunction<typeof fetch>).mock.calls[0]![1]!.body as string;
  const data = JSON.parse(wire);
  const items = data.input ?? data.messages;
  const meta = operatorProviderAttemptSchema.parse(result.requestMetadata.transportAttempt);
  expect(meta).toMatchObject({ requestBodyBytes: Buffer.byteLength(wire), inputBytes: bytes(items), messageBytes: bytes(items.slice(0, -1)),
    schemaBytes: bytes(data.tools), continuationBytes: bytes(req.responseContinuation), continuationCount: 1, maxOutputTokens: data.max_output_tokens ?? data.max_completion_tokens,
    requestSequence: 2, retry: true, httpStatus: 200, outcome: "success", model: chat ? "gpt-4o-mini" : "deepseek-v4-flash" });
  expect(attempts()).toEqual([{ stage: "transport_attempt", ...meta }]);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([trace.mock.calls, result.requestMetadata])).not.toContain(secret);
  expect(operatorProviderAttemptSchema.safeParse({ ...meta, message: secret }).success).toBe(false);
});

test.each([
  ["network_failure", async () => { throw new TypeError(secret); }, null],
  ["network_failure", async () => ({ ok: true, status: 200, json: async () => { throw new TypeError(secret); } }), 200],
  ["malformed_response_json", async () => new Response(secret), 200],
  ["internal_error", async () => ({ ok: true, status: 200, json: async () => { throw new Error(secret); } }), 200],
  ["rate_limit", async () => new Response(secret, { status: 429 }), 429],
  ["http_failure", async () => new Response(secret, { status: 413 }), 413],
  ["truncated_output", async () => Response.json({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [{ type: "function_call", status: "incomplete", arguments: secret }] }), 200],
  ["provider_protocol_failure", async () => Response.json({ status: "completed", output: [{ type: "function_call", name: "ph_0_inventory_read", call_id: "c", arguments: { x: "\u03c0".repeat(32_000) } }] }), 200],
] satisfies Array<[string, () => Promise<unknown>, number | null]>)("classifies %s without retaining wire values", async (kind, fn, status) => {
  stub(fn);
  const error = await adapter.generateOperatorDecision(request(false)).catch(e => e);
  expect(error).toMatchObject({ name: "AiProviderResponseError", kind, status, responseMetadata: { transportAttempt: { outcome: kind, httpStatus: status } } });
  expect(attempts()).toHaveLength(1);
  if (kind === "truncated_output") {
    expect(attempts()[0]).toMatchObject({ recoveredReadCalls: 0, discardedToolCalls: 1, incompleteToolCalls: 1 });
  }
  expect(JSON.stringify([error, error.message, trace.mock.calls])).not.toContain(secret);
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test("preflight serialization failure is internal, not a network attempt", async () => {
  stub(async () => { throw new Error(secret); });
  const req = request(true);
  const error = await adapter.generateOperatorDecision({ ...req, responseContinuation: [BigInt(1)] }).catch(e => e);
  expect(error).toMatchObject({ kind: "internal_error", status: null });
  expect(attempts()).toEqual([]);
  expect(global.fetch).not.toHaveBeenCalled();
});

test("real decision recovery records exactly the two fetches and flags only the retry", async () => {
  // Importing the default resolver requires a URL; this test injects its own resolver.
  process.env.DATABASE_URL ??= "postgresql://unused:unused@127.0.0.1:1/unused_test";
  const { CleanAssistantOperatorDecisionProvider } = await import("../services/assistant/operatorDecisionProvider");
  const config = request(false).providerConfig!;
  const provider = new CleanAssistantOperatorDecisionProvider("fixture", adapter, { resolveProvider: async () => config } as any);
  let n = 0;
  stub(async () => Response.json({ status: "completed", output: [{ type: "message", content: ++n === 1 ? "<think>" : "Finished." }] }));
  await measureOperatorTurn("fixture", async () => {
    const decision = await provider.decide({ goal: "Summarize", taskId: "fixture", step: 1, remainingSteps: 1, observations: [], toolCatalog: [], safeWorkingSummary: null });
    expect(decision).toMatchObject({ kind: "complete" });
    expect(getOperatorTransportAttempts().map(a => [a.requestSequence, a.retry, a.outcome])).toEqual([[1, false, "provider_protocol_failure"], [2, true, "success"]]);
  });
  expect(global.fetch).toHaveBeenCalledTimes(2);
  expect(trace).toHaveBeenCalledWith("[AI_OPERATOR_TRACE]", expect.objectContaining({ stage: "turn_metrics", providerAttempts: 2 }));
});

test("native timeout records exactly one attempt and no raw rejection", async () => {
  global.fetch = jest.fn<typeof fetch>((_, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error(secret))))) as typeof fetch;
  const error = await adapter.generateOperatorDecision({ ...request(true), timeoutMs: 5 }).catch(e => e);
  expect(error).toMatchObject({ name: "AiProviderTimeoutError", responseMetadata: { transportAttempt: { outcome: "timeout", httpStatus: null } } });
  expect(attempts()).toHaveLength(1);
  expect(JSON.stringify([error, trace.mock.calls])).not.toContain(secret);
});
