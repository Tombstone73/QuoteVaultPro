import { AsyncLocalStorage } from "node:async_hooks";

// Request-local counters only. Never attach tool arguments, results, prompts or provider metadata.
const turns = new AsyncLocalStorage<{
  providerAttempts: number; responseParseFailures: number; toolCalls: number; toolDurationMs: number; finalAnswerAccepted: boolean;
}>();

export async function measureOperatorTurn<T>(correlationId: string, run: () => Promise<T>): Promise<T> {
  const counters = { providerAttempts: 0, responseParseFailures: 0, toolCalls: 0, toolDurationMs: 0, finalAnswerAccepted: false };
  const started = performance.now();
  return turns.run(counters, async () => {
    try { return await run(); }
    finally { console.info("[AI_OPERATOR_TRACE]", { stage: "turn_metrics", correlationId, durationMs: Math.round(performance.now() - started), ...counters, toolDurationMs: Math.round(counters.toolDurationMs) }); }
  });
}

export function recordProviderAttempt(): void { const c = turns.getStore(); if (c) c.providerAttempts++; }
export function recordResponseParseFailure(): void { const c = turns.getStore(); if (c) c.responseParseFailures++; }
export function recordOperatorCompletion(accepted: boolean): void { const c = turns.getStore(); if (c) c.finalAnswerAccepted = accepted; }

export async function measureOperatorTool<T>(run: () => Promise<T>): Promise<T> {
  const c = turns.getStore();
  if (!c) return run();
  c.toolCalls++;
  const started = performance.now();
  try { return await run(); } finally { c.toolDurationMs += performance.now() - started; }
}
