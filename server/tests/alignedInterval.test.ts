import { afterEach, expect, jest, test } from '@jest/globals';
import { startAlignedInterval } from '../services/alignedInterval';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

afterEach(() => { jest.useRealTimers(); });

test('four-hour recovery and daily maintenance share a UTC window', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-08T23:59:00Z') });
  const recovery = jest.fn(async () => undefined);
  const maintenance = jest.fn(async () => undefined);
  const stopRecovery = startAlignedInterval(4 * HOUR, recovery, () => undefined);
  const stopMaintenance = startAlignedInterval(DAY, maintenance, () => undefined);
  await jest.advanceTimersByTimeAsync(59_999);
  expect(recovery).not.toHaveBeenCalled();
  expect(maintenance).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(recovery).toHaveBeenCalledTimes(1);
  expect(maintenance).toHaveBeenCalledTimes(1);
  stopRecovery();
  stopMaintenance();
});

test('a slow run cannot overlap or create catch-up queries', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-08T00:30:00Z') });
  let finish!: () => void;
  const run = jest.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const stop = startAlignedInterval(HOUR, run, () => undefined);
  await jest.advanceTimersByTimeAsync(30 * 60_000);
  expect(run).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(HOUR + 5 * 60_000);
  expect(run).toHaveBeenCalledTimes(1);
  finish();
  await jest.advanceTimersByTimeAsync(0);
  await jest.advanceTimersByTimeAsync(55 * 60_000);
  expect(run).toHaveBeenCalledTimes(2);
  finish();
  stop();
});

test('failure is reported and the next aligned window remains scheduled', async () => {
  jest.useFakeTimers({ now: new Date('2026-12-08T03:00:00Z') });
  let fail = true;
  const run = jest.fn(async () => {
    if (fail) { fail = false; throw new Error('failure'); }
  });
  const onError = jest.fn(() => undefined);
  const stop = startAlignedInterval(4 * HOUR, run, onError);
  await jest.advanceTimersByTimeAsync(HOUR);
  expect(onError).toHaveBeenCalledTimes(1);
  await jest.advanceTimersByTimeAsync(4 * HOUR);
  expect(run).toHaveBeenCalledTimes(2);
  stop();
  await jest.advanceTimersByTimeAsync(4 * HOUR);
  expect(run).toHaveBeenCalledTimes(2);
});
