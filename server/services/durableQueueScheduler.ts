import { startAlignedInterval } from './alignedInterval';

/** A local wakeup for a durable queue. The database remains the authority;
 * the timer only avoids querying it while no work is expected. */
export function createDurableQueueScheduler(options: {
  run: () => Promise<number>;
  nextDueAt: () => Promise<Date | null>;
  recoveryIntervalMs: number;
  activeIntervalMs: number;
  onError: (error: unknown) => void;
}) {
  let started = false;
  let running = false;
  let pendingWake = false;
  let dueTimer: ReturnType<typeof setTimeout> | null = null;
  let dueAt = Number.POSITIVE_INFINITY;
  let dueReason: 'work' | 'recovery' = 'recovery';
  let stopRecovery: (() => void) | null = null;
  let lastProcessedAt = Number.NEGATIVE_INFINITY;

  function schedule(at: number, reason: 'work' | 'recovery' = 'work') {
    if (!started) return;
    if (dueTimer && dueAt <= at) {
      if (dueAt === at && reason === 'work') dueReason = 'work';
      return;
    }
    if (dueTimer) clearTimeout(dueTimer);
    dueAt = at;
    dueReason = reason;
    dueTimer = setTimeout(() => {
      const firedReason = dueReason;
      dueTimer = null;
      dueAt = Number.POSITIVE_INFINITY;
      void tick(firedReason);
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
    dueTimer.unref?.();
  }

  async function tick(reason: 'work' | 'recovery') {
    if (!started) return;
    if (running) {
      if (reason === 'work') pendingWake = true;
      return;
    }
    running = true;
    try {
      const processed = await options.run();
      if (processed > 0) lastProcessedAt = Date.now();
      const next = await options.nextDueAt();
      if (next) schedule(Math.max(next.getTime(), lastProcessedAt + options.activeIntervalMs,
        processed === 0 ? Date.now() + 1_000 : 0));
    } catch (error) {
      options.onError(error);
      // Explicit work retries promptly. A failed idle recovery waits for the
      // next aligned safety sweep instead of polling an unavailable database.
      if (reason === 'work') schedule(Date.now() + options.activeIntervalMs);
    } finally {
      running = false;
      if (pendingWake) {
        pendingWake = false;
        thisWake();
      }
    }
  }

  function thisWake() {
    if (running) {
      pendingWake = true;
      return;
    }
    schedule(Math.max(Date.now(), lastProcessedAt + options.activeIntervalMs));
  }

  return {
    start() {
      if (started) return;
      started = true;
      stopRecovery = startAlignedInterval(options.recoveryIntervalMs, () => tick('recovery'), options.onError);
      schedule(Date.now(), 'recovery'); // restart recovery of durable jobs and expired claims
    },
    wake() {
      thisWake();
    },
    stop() {
      started = false;
      if (dueTimer) clearTimeout(dueTimer);
      stopRecovery?.();
      dueTimer = null;
      stopRecovery = null;
      dueAt = Number.POSITIVE_INFINITY;
      pendingWake = false;
    },
  };
}
