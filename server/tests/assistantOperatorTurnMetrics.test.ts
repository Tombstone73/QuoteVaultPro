import { expect, jest, test } from "@jest/globals";
import { measureOperatorTurn, measureOperatorTool, recordOperatorCompletion, recordProviderAttempt, recordResponseParseFailure, recordToolEvidence } from "../services/assistant/operatorTurnMetrics";

test("overlapping turns get separate, content-free counters even on failure", async () => {
  const trace = jest.spyOn(console, "info").mockImplementation(() => {});
  try {
    await Promise.allSettled([
      measureOperatorTurn("turn-a", async () => {
        recordProviderAttempt(); await measureOperatorTool(async () => "private tool result");
        recordToolEvidence({ pagination: {}, private: "fixture" }, true);
        recordProviderAttempt(); recordOperatorCompletion(true);
      }),
      measureOperatorTurn("turn-b", async () => {
        recordProviderAttempt(); recordResponseParseFailure();
        await measureOperatorTool(async () => { throw new Error("private diagnostic"); });
      }),
    ]);
    const metrics = trace.mock.calls.map(([, event]) => event);
    expect(metrics).toEqual(expect.arrayContaining([
      { stage: "turn_metrics", correlationId: "turn-a", providerAttempts: 2, toolCalls: 1, responseParseFailures: 0, finalAnswerAccepted: true, durationMs: expect.any(Number), toolDurationMs: expect.any(Number), repeatedToolCalls: 1, pagedResults: 1, resultBytes: Buffer.byteLength(JSON.stringify({ pagination: {}, private: "fixture" })), finalDecisionMs: 0 },
      { stage: "turn_metrics", correlationId: "turn-b", providerAttempts: 1, toolCalls: 1, responseParseFailures: 1, finalAnswerAccepted: false, durationMs: expect.any(Number), toolDurationMs: expect.any(Number), repeatedToolCalls: 0, pagedResults: 0, resultBytes: 0, finalDecisionMs: 0 },
    ]));
    expect(metrics).toHaveLength(2);
  } finally { trace.mockRestore(); }
});
