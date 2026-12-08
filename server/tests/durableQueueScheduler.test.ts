import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { createDurableQueueScheduler } from '../services/durableQueueScheduler';

const start = new Date('2026-12-08T00:00:00.000Z');

beforeEach(() => jest.useFakeTimers({ now: start }));
afterEach(() => jest.useRealTimers());

describe('durable queue wakeups', () => {
  test('an empty queue is read at startup and only at the bounded recovery interval', async () => {
    const run = jest.fn(async () => 0);
    const nextDueAt = jest.fn(async () => null);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt, recoveryIntervalMs: 30 * 60_000,
      activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(29 * 60_000);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_001);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  test('a committed enqueue wakes immediately and scheduled work waits for its due time', async () => {
    let due: Date | null = null;
    const run = jest.fn(async () => {
      if (!due || due.getTime() > Date.now()) return 0;
      due = null;
      return 1;
    });
    const nextDueAt = jest.fn(async () => due);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt, recoveryIntervalMs: 30 * 60_000,
      activeIntervalMs: 60_000, onError: () => undefined });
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

  test('a live backlog keeps the existing one-minute send spacing', async () => {
    let remaining = 2;
    const run = jest.fn(async () => remaining-- > 0 ? 1 : 0);
    const scheduler = createDurableQueueScheduler({ run,
      nextDueAt: async () => remaining > 0 ? new Date(Date.now()) : null,
      recoveryIntervalMs: 30 * 60_000, activeIntervalMs: 60_000, onError: () => undefined });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(run).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  test('failed recovery retries without losing durable work', async () => {
    const run = jest.fn(async () => { throw new Error('database temporarily unavailable'); });
    const onError = jest.fn(() => undefined);
    const scheduler = createDurableQueueScheduler({ run, nextDueAt: async () => null,
      recoveryIntervalMs: 30 * 60_000, activeIntervalMs: 60_000, onError });
    scheduler.start();
    await jest.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});
