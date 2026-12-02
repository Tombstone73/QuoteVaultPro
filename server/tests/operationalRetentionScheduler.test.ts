import { afterEach, describe, expect, jest, test } from '@jest/globals';
jest.unstable_mockModule('../db', () => ({ db: {} }));
jest.unstable_mockModule('../services/fulfillment/repository', () => ({
  getPickupRetentionDaysFromSettings: () => 7,
}));
const { OperationalRetentionScheduler } = await import('../services/operationalRetentionScheduler');

afterEach(() => jest.useRealTimers());

describe('fulfillment retention scheduling', () => {
  test('fires at the boundary, then schedules the next without idle polling', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-02T00:00:00Z'));
    const start = Date.now();
    const next = jest.fn(async () => next.mock.calls.length === 1 ? start + 1_000 : null);
    const onBoundary = jest.fn();
    const scheduler = new OperationalRetentionScheduler(next, onBoundary);
    scheduler.start('a');
    await Promise.resolve();
    expect(next).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(999);
    expect(onBoundary).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(2);
    expect(onBoundary).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(86_400_000);
    expect(onBoundary).toHaveBeenCalledTimes(1);
    scheduler.dispose();
  });

  test('reversal replaces a deadline and last subscriber cancels it', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-02T00:00:00Z'));
    const start = Date.now();
    const next = jest.fn(async () => next.mock.calls.length === 1 ? start + 1_000 : start + 5_000);
    const onBoundary = jest.fn();
    const scheduler = new OperationalRetentionScheduler(next, onBoundary);
    scheduler.start('a'); await Promise.resolve();
    await scheduler.refresh('a');
    await jest.advanceTimersByTimeAsync(1_001);
    expect(onBoundary).not.toHaveBeenCalled();
    scheduler.stop('a');
    await jest.advanceTimersByTimeAsync(5_000);
    expect(onBoundary).not.toHaveBeenCalled();
  });
});
