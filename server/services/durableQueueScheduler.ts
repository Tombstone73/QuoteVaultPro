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
  let recoveryTimer: ReturnType<typeof setInterval> | null = null;
  let lastProcessedAt = Number.NEGATIVE_INFINITY;

  function schedule(at: number) {
    if (!started || (dueTimer && dueAt <= at)) return;
    if (dueTimer) clearTimeout(dueTimer);
    dueAt = at;
    dueTimer = setTimeout(() => {
      dueTimer = null;
      dueAt = Number.POSITIVE_INFINITY;
      void tick();
    }, Math.min(2_147_483_647, Math.max(0, at - Date.now())));
    dueTimer.unref?.();
  }

  async function tick() {
    if (!started) return;
    if (running) {
      pendingWake = true;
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
      // An uncertain database result is retried; an empty queue has no timer.
      schedule(Date.now() + options.activeIntervalMs);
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
      recoveryTimer = setInterval(() => schedule(Date.now()), options.recoveryIntervalMs);
      recoveryTimer.unref?.();
      schedule(Date.now()); // restart recovery of durable jobs and expired claims
    },
    wake() {
      thisWake();
    },
    stop() {
      started = false;
      if (dueTimer) clearTimeout(dueTimer);
      if (recoveryTimer) clearInterval(recoveryTimer);
      dueTimer = null;
      recoveryTimer = null;
      dueAt = Number.POSITIVE_INFINITY;
      pendingWake = false;
    },
  };
}
