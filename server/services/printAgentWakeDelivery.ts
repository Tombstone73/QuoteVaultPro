import { publishPrintAgentWake, type WakeResult } from './printAgentWake';

// Realtime's HTTP success confirms publication, not receipt by a workstation.
// Keep a short-lived signal for committed work, and stop once the authorized
// agent observes an empty queue. No job or credential data goes in the signal.
const deliveryRetryDelays = [5_000, 15_000, 40_000];
type PendingWake = { timer?: ReturnType<typeof setTimeout> };
const pendingWakes = new Map<string, PendingWake>();

export async function notifyPrintAgentOfQueuedWork(tokenHash: string, publish = publishPrintAgentWake): Promise<WakeResult> {
  const previous = pendingWakes.get(tokenHash);
  if (previous?.timer) clearTimeout(previous.timer);
  const wake: PendingWake = {};
  pendingWakes.set(tokenHash, wake);

  function retry(index: number) {
    if (pendingWakes.get(tokenHash) !== wake) return;
    if (index === deliveryRetryDelays.length) {
      pendingWakes.delete(tokenHash);
      console.warn('[PRINT AGENT WAKE] Queue drain unconfirmed; durable queue retained for catch-up.');
      return;
    }
    wake.timer = setTimeout(async () => {
      await attempt(index + 1);
    }, deliveryRetryDelays[index]);
    wake.timer.unref?.();
  }

  async function attempt(index: number): Promise<WakeResult> {
    let result: WakeResult;
    try {
      result = await publish(tokenHash);
    } catch {
      result = { published: false, attempts: 0, reason: 'publish_failed' };
    }
    if (result.reason === 'realtime_not_configured') {
      if (pendingWakes.get(tokenHash) === wake) pendingWakes.delete(tokenHash);
      if (index === 0) console.warn('[PRINT AGENT WAKE] Realtime unavailable; durable queue retained for catch-up.');
    } else retry(index);
    return result;
  }

  return attempt(0);
}

export function observePrintAgentWake(tokenHash: string): () => void {
  const observed = pendingWakes.get(tokenHash);
  return () => {
    // Do not acknowledge a commit that happened while the queue read was in flight.
    if (!observed || pendingWakes.get(tokenHash) !== observed) return;
    if (observed.timer) clearTimeout(observed.timer);
    pendingWakes.delete(tokenHash);
  };
}
