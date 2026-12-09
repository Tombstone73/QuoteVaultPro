import { expect, test, jest } from "@jest/globals";
import { operatorProviderAttemptSchema } from "@shared/operatorProviderAttempt";
import { getOperatorTransportAttempts, measureOperatorTurn, recordOperatorTransportAttempt } from "../services/assistant/operatorTurnMetrics";

test("attempt history is bounded, turn-local and accepts only the strict structural contract", async () => {
  const log = jest.spyOn(console, "info").mockImplementation(() => {});
  const event = operatorProviderAttemptSchema.parse({ requestSequence: 1, retry: false, apiSurface: "deepseek_responses", provider: "openai_compatible", model: "deepseek-v4-flash", requestBodyBytes: 1024, inputBytes: 512, messageBytes: 400, schemaBytes: 200, continuationBytes: 112, continuationCount: 2, maxOutputTokens: 2048, timeoutMs: 30000, elapsedMs: 20, httpStatus: 413, responseStatus: null, reason: null, outputItemTypes: [], outcome: "http_failure" });
  try {
    await Promise.all([measureOperatorTurn("test-a", async () => {
      for (let i = 1; i <= 25; i++) recordOperatorTransportAttempt({ ...event, requestSequence: i });
      recordOperatorTransportAttempt({ ...event, reason: "private fixture" });
      recordOperatorTransportAttempt({ ...event, body: "private fixture" });
      await Promise.resolve();
      expect(getOperatorTransportAttempts().map(a => a.requestSequence)).toEqual(Array.from({ length: 24 }, (_, i) => i + 2));
    }), measureOperatorTurn("test-b", async () => {
      await Promise.resolve(); expect(getOperatorTransportAttempts()).toEqual([]);
    })]);
    expect(getOperatorTransportAttempts()).toEqual([]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("private fixture");
  } finally { log.mockRestore(); }
});
