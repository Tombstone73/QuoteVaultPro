import { notifyPrintAgentOfQueuedWork, observePrintAgentWake } from '../services/printAgentWakeDelivery';
import { getPrintAgentRealtimeConfiguration, getPrintAgentWakeTopic, publishPrintAgentWake } from "../services/printAgentWake";
import { jest, describe, test, expect } from "@jest/globals";

const tokenHash = "a".repeat(64);
const env = {
  SUPABASE_URL: "https://example.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
  SUPABASE_SERVICE_ROLE_KEY: "service-role-only-on-server",
};

describe("Print Agent Supabase wake publisher", () => {
  test("returns only the public subscription configuration to an agent", () => {
    expect(getPrintAgentRealtimeConfiguration(env)).toEqual({ url: "https://example.supabase.co", publishableKey: "sb_publishable_test" });
    expect(JSON.stringify(getPrintAgentRealtimeConfiguration(env))).not.toContain("service-role");
  });

  test("uses a unique high-entropy agent capability topic", () => {
    expect(getPrintAgentWakeTopic(tokenHash)).toBe(`printershero:traveler-wake:${tokenHash}`);
    expect(getPrintAgentWakeTopic("b".repeat(64))).not.toBe(getPrintAgentWakeTopic(tokenHash));
    expect(() => getPrintAgentWakeTopic("not-a-token-hash")).toThrow("Invalid Print Agent token identity");
  });

  test("publishes a data-free queue_changed wake with a bounded retry", async () => {
    const fetchImpl = jest.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status:503}))
      .mockResolvedValueOnce(new Response(null,{status:200}));
    const wake = await publishPrintAgentWake(tokenHash, { env, fetchImpl, sleep: async () => undefined });
    expect(wake).toEqual({ published: true, attempts: 2 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(String(url)).toContain("/realtime/v1/api/broadcast/");
    expect(String(url)).not.toContain("service-role-only-on-server");
    expect(options?.body).toBe(JSON.stringify({ type: "queue_changed" }));
    expect((options as RequestInit).signal).toBeInstanceOf(AbortSignal);
    expect(options?.body).not.toContain(tokenHash);
  });

  test("does not turn a durable job into a failure when realtime is not configured", async () => {
    await expect(publishPrintAgentWake(tokenHash, { env: {} })).resolves.toEqual({ published: false, attempts: 0, reason: "realtime_not_configured" });
  });
});

test('retries failed or unacknowledged broadcasts only for committed work until an empty queue is confirmed', async () => {
  jest.useFakeTimers();
  const publish = jest.fn<typeof publishPrintAgentWake>()
    .mockResolvedValueOnce({ published: false, attempts: 2, reason: 'publish_failed' })
    .mockResolvedValue({ published: true, attempts: 1 });
  try {
    await jest.advanceTimersByTimeAsync(300_000);
    expect(publish).not.toHaveBeenCalled();
    await notifyPrintAgentOfQueuedWork(tokenHash, publish);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledTimes(2);

    const staleConfirmation = observePrintAgentWake(tokenHash);
    await notifyPrintAgentOfQueuedWork(tokenHash, publish);
    staleConfirmation();
    await jest.advanceTimersByTimeAsync(5_000);
    expect(publish).toHaveBeenCalledTimes(4);
    observePrintAgentWake(tokenHash)();
    await jest.advanceTimersByTimeAsync(300_000);
    expect(publish).toHaveBeenCalledTimes(4);
  } finally {
    observePrintAgentWake(tokenHash)();
    jest.useRealTimers();
  }
});
