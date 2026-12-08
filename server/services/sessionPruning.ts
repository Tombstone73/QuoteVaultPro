import { startAlignedInterval } from './alignedInterval';

export const SESSION_PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** connect-pg-simple filters expired rows on every get. This only removes
 * expired physical rows; it does not decide whether a session is valid. */
export function startDailySessionPruning(store: {
  pruneSessions(callback: (error: Error) => void): void;
}): () => void {
  return startAlignedInterval(SESSION_PRUNE_INTERVAL_MS,
    () => new Promise<void>((resolve, reject) => {
      store.pruneSessions(error => error ? reject(error) : resolve());
    }),
    error => console.error('[SessionPruning] Failed:', error));
}
