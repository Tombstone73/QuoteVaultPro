/** Run nonurgent work at UTC epoch-aligned windows. No timer is left running
 * between windows, and a slow run skips missed windows instead of overlapping. */
export function startAlignedInterval(
  intervalMs: number,
  run: () => Promise<void> | void,
  onError: (error: unknown) => void,
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0 || intervalMs > 2_147_483_647) {
    throw new Error('Invalid aligned interval');
  }
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const arm = () => {
    if (stopped) return;
    const delay = intervalMs - (Date.now() % intervalMs);
    timer = setTimeout(async () => {
      timer = null;
      try {
        await run();
      } catch (error) {
        onError(error);
      } finally {
        arm();
      }
    }, delay);
    timer.unref?.();
  };

  arm();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
}
