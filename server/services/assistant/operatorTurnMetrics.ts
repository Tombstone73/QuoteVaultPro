import { AsyncLocalStorage } from "node:async_hooks";

// Request-local counters only. Never attach tool arguments, results, prompts or provider metadata.
const turns = new AsyncLocalStorage<{
  providerAttempts: number; responseParseFailures: number; toolCalls: number; toolDurationMs: number; finalAnswerAccepted: boolean;
  repeatedToolCalls: number; resultBytes: number; pagedResults: number; finalDecisionMs: number;
}>();

export async function measureOperatorTurn<T>(correlationId: string, run: () => Promise<T>): Promise<T> {
  const counters = { providerAttempts: 0, responseParseFailures: 0, toolCalls: 0, toolDurationMs: 0, finalAnswerAccepted: false, repeatedToolCalls: 0, resultBytes: 0, pagedResults: 0, finalDecisionMs: 0 };
  const started = performance.now();
  return turns.run(counters, async () => {
    try { return await run(); }
    finally { console.info("[AI_OPERATOR_TRACE]", { stage: "turn_metrics", correlationId, durationMs: Math.round(performance.now() - started), ...counters, toolDurationMs: Math.round(counters.toolDurationMs) }); }
  });
}

export function recordProviderAttempt(): void { const c = turns.getStore(); if (c) c.providerAttempts++; }
export function recordResponseParseFailure(): void { const c = turns.getStore(); if (c) c.responseParseFailures++; }
export function recordOperatorCompletion(accepted: boolean): void { const c = turns.getStore(); if (c) c.finalAnswerAccepted = accepted; }

export function recordToolEvidence(data: unknown, repeated: boolean): void {
  const c = turns.getStore();
  if (!c) return;
  if (repeated) c.repeatedToolCalls++;
  if (data == null) return;
  if (typeof data === "object" && "pagination" in data) c.pagedResults++;
  try { c.resultBytes += Buffer.byteLength(JSON.stringify(data)); } catch { /* Measurement must not invalidate a read. */ }
}

export function recordFinalDecisionDuration(start: number): void {
  const c = turns.getStore(); if (c) c.finalDecisionMs = Math.round(performance.now() - start);
}

export async function measureOperatorTool<T>(run: () => Promise<T>): Promise<T> {
  const c = turns.getStore();
  if (!c) return run();
  c.toolCalls++;
  const started = performance.now();
  try { return await run(); } finally { c.toolDurationMs += performance.now() - started; }
}
