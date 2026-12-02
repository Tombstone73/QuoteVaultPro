import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import {
  recordOperationalDependency, recordOperationalRecovery, withOperationalEventScope,
} from '../services/operationalDependencyEvents';

jest.unstable_mockModule('../services/operationalSummary', () => ({
  SIDEBAR_COUNT_DEPENDENCIES: ['orders.open', 'fulfillment.queue'],
  computeOperationalCounts: async () => ({}),
}));
jest.unstable_mockModule('../services/operationalRetentionScheduler', () => ({
  OperationalRetentionScheduler: class {
    start() {} stop() {} refresh() {} dispose() {}
  },
}));
const { OperationalCountCoordinator } = await import('../services/operationalCountCoordinator');
type Message = { kind: string; counts?: Record<string, number>; version: number; generation: string };
let coordinator: InstanceType<typeof OperationalCountCoordinator>;
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { coordinator?.dispose(); jest.useRealTimers(); });

async function event(org: string, dependency: 'orders.open' | 'fulfillment.queue' | 'invoices.pendingSend' = 'orders.open') {
  await withOperationalEventScope(async () => {
    recordOperationalDependency({ organizationId: org, dependencies: [dependency], origin: 'staff' });
  });
}
async function settle() { await jest.advanceTimersByTimeAsync(100); }

describe('shared operational count coordination', () => {
  test.each([1, 3, 10])('%i clients share initialization and each affected calculation', async clients => {
    const calculate = jest.fn(async (_org: string, deps: readonly string[]) =>
      Object.fromEntries(deps.map(dep => [dep, 4])));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    const listeners = Array.from({ length: clients }, () => jest.fn());
    listeners.forEach(listener => coordinator.subscribe('tenant-a', listener));
    await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
    listeners.forEach(listener => expect(listener).toHaveBeenCalledWith(expect.objectContaining({ kind: 'snapshot' })));
    await event('tenant-a');
    await settle();
    expect(calculate).toHaveBeenCalledTimes(2);
    expect(calculate.mock.calls[1]?.[1]).toEqual(['orders.open']);
    listeners.forEach(listener => expect(listener).toHaveBeenCalledTimes(2));
    await jest.advanceTimersByTimeAsync(3_600_000);
    expect(calculate).toHaveBeenCalledTimes(2);
  });

  test('isolates tenants and suppresses work after the last subscriber leaves', async () => {
    const calculate = jest.fn(async () => ({ 'orders.open': 1 }));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    const a = jest.fn(), b = jest.fn();
    const leave = coordinator.subscribe('a', a);
    coordinator.subscribe('b', b);
    await settle();
    calculate.mockClear();
    await event('a'); await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    leave(); await event('a'); await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
  });

  test('non-sidebar dependencies do not calculate sidebar counts', async () => {
    const calculate = jest.fn(async () => ({ 'orders.open': 1 }));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    coordinator.subscribe('a', () => {});
    await settle(); calculate.mockClear();
    await event('a', 'invoices.pendingSend');
    await settle();
    expect(calculate).not.toHaveBeenCalled();
  });

  test('event during in-flight snapshot produces a newer targeted update', async () => {
    let finish!: (value: Record<string, number>) => void;
    const calculate = jest.fn((_org: string, _deps: readonly string[]) =>
      calculate.mock.calls.length === 1
        ? new Promise<Record<string, number>>(resolve => { finish = resolve; })
        : Promise.resolve({ 'orders.open': 2 }));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    const messages: Message[] = [];
    coordinator.subscribe('a', message => messages.push(message as Message));
    await jest.advanceTimersByTimeAsync(11);
    await event('a');
    finish({ 'orders.open': 1 });
    await settle();
    expect(messages.map(m => m.counts?.['orders.open'])).toEqual([1, 2]);
    expect(messages[1].version).toBeGreaterThan(messages[0].version);
  });

  test('failed calculation sends stale then retries without losing dependencies', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const calculate = jest.fn()
      .mockRejectedValueOnce(new Error('database busy') as never)
      .mockResolvedValue({ 'orders.open': 3 } as never);
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    const messages: Message[] = [];
    coordinator.subscribe('a', message => messages.push(message as Message));
    await jest.advanceTimersByTimeAsync(700);
    expect(messages.map(m => m.kind)).toEqual(['stale', 'snapshot']);
    log.mockRestore();
  });

  test('a failing subscriber does not retry counts or block other subscribers', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const calculate = jest.fn(async () => ({ 'orders.open': 3 }));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    coordinator.subscribe('a', () => { throw new Error('disconnected response'); });
    const healthy = jest.fn();
    coordinator.subscribe('a', healthy);
    await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(healthy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'snapshot' }));
    await jest.advanceTimersByTimeAsync(30_000);
    expect(calculate).toHaveBeenCalledTimes(1);
    await event('a');
    await settle();
    expect(calculate).toHaveBeenCalledTimes(2);
    expect(healthy).toHaveBeenCalledTimes(2);
    log.mockRestore();
  });

  test('committed recovery coalesces a single full calculation', async () => {
    const calculate = jest.fn(async () => ({ 'orders.open': 0, 'fulfillment.queue': 0 }));
    coordinator = new OperationalCountCoordinator(calculate as any, 10);
    coordinator.subscribe('a', () => {});
    await settle(); calculate.mockClear();
    await withOperationalEventScope(async () => {
      recordOperationalRecovery('a');
      recordOperationalDependency({ organizationId: 'a', dependencies: ['orders.open'], origin: 'system' });
    });
    await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(calculate.mock.calls[0]?.[1]).toEqual(expect.arrayContaining(['orders.open', 'fulfillment.queue']));
    await expect(withOperationalEventScope(async () => {
      recordOperationalRecovery('a'); throw new Error('rollback');
    })).rejects.toThrow('rollback');
    await settle();
    expect(calculate).toHaveBeenCalledTimes(1);
  });
});
