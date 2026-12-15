import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createDurableQueueScheduler } from '../services/durableQueueScheduler';

const HOUR = 60 * 60_000;
const RECOVERY = 4 * HOUR;
const start = new Date('2026-12-08T00:00:00.000Z');

beforeEach(() => { jest.useFakeTimers({ now: start }); });
afterEach(() => { jest.useRealTimers(); });

describe('durable queue wakeups', () => {
  test('an empty queue is read at startup and at the aligned four-hour window', async () => {
    const run = jest.fn(async () => 0);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => null,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(RECOVERY - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  test('a committed enqueue wakes immediately and a scheduled retry keeps its deadline', async () => {
    let due: Date | null = null;
    const run = jest.fn(async () => {
      if (!due || due.getTime() > Date.now()) return 0;
      due = null;
      return 1;
    });
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => due,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    due = new Date(Date.now() + 2 * 60_000);
    scheduler.wake();
    scheduler.wake();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(2 * 60_000 - 1);
    expect(run).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  test('a committed wake during a scan is retained and a known deadline needs no idle scan', async () => {
    let finish!: (result: { processed: number; nextDueAt: Date | null }) => void;
    const run = jest.fn<() => Promise<{ processed: number; nextDueAt: Date | null }>>()
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ processed: 1, nextDueAt: new Date(start.getTime() + 30_000) })
      .mockResolvedValue({ processed: 0, nextDueAt: null });
    const scheduler = createDurableQueueScheduler({ run, recoveryIntervalMs: RECOVERY, activeIntervalMs: 1_000,
      onError: error => { throw error; } });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    scheduler.wakeAt(Date.now());
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    finish({ processed: 0, nextDueAt: null });
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(29_998);
    expect(run).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  test('a live backlog keeps the existing one-minute send spacing', async () => {
    let remaining = 2;
    const run = jest.fn(async () => remaining-- > 0 ? 1 : 0);
    const scheduler = createDurableQueueScheduler({ run,
      nextDueAt: async () => remaining > 0 ? new Date(Date.now()) : null,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  test('failed idle recovery waits for the next four-hour window', async () => {
    const run = jest.fn(async () => { throw new Error('database unavailable'); });
    const onError = jest.fn(() => undefined);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => null,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(RECOVERY - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  test('explicit work retries after a transient error without idle polling', async () => {
    let fail = false;
    const run = jest.fn(async () => {
      if (fail) { fail = false; throw new Error('transient'); }
      return 0;
    });
    const onError = jest.fn(() => undefined);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => null,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    fail = true;
    scheduler.wake();
    await jest.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });

  test('failed recovery does not cancel an already scheduled retry', async () => {
    const retryAt = new Date(start.getTime() + 5 * HOUR);
    let recoveryFails = false;
    const run = jest.fn(async () => {
      if (recoveryFails) { recoveryFails = false; throw new Error('recovery failed'); }
      return 0;
    });
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => retryAt,
      recoveryIntervalMs: RECOVERY, activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    recoveryFails = true;
    await jest.advanceTimersByTimeAsync(RECOVERY);
    expect(run).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(HOUR);
    expect(run).toHaveBeenCalledTimes(3);
    scheduler.stop();
  });
});
