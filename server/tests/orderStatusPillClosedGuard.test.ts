import { beforeAll, describe, expect, jest, test } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { subscribeToOperationalEvents, type OperationalDependencyEvent } from '../services/operationalDependencyEvents';

const db: any = {};
jest.unstable_mockModule('../db', () => ({ db }));
jest.unstable_mockModule('../services/orderStatusNotifications', () => ({
  scheduleOrderStatusNotifications: jest.fn(async () => {}),
}));
let assign: typeof import('../services/orderStatusPillService').assignOrderStatusPill;
beforeAll(async () => { assign = (await import('../services/orderStatusPillService')).assignOrderStatusPill; });

describe('persisted closed Order status-pill guard', () => {
  test.each(['system', 'user'] as const)('%s cannot replace Closed, including closure between read and write', async source => {
    const previous = { id: 'closed-pill', key: 'closed', name: 'Closed' };
    const target = { id: 'invoiced-pill', key: 'invoiced', name: 'Invoiced' };
    const rows = [[previous], [target]];
    const lock = jest.fn(); const lockWhere = jest.fn();
    const tx: any = { update: jest.fn(), insert: jest.fn(), select: () => ({ from: () => ({ where: (predicate: any) => {
      return {
        limit: async () => rows.shift(),
        for: (mode: string) => {
          lock(mode); lockWhere(predicate);
          return { limit: async () => [{ state: 'closed', statusPillId: previous.id, statusPillValue: previous.name }] };
        },
      };
    } }) }) };
    db.transaction = async (fn: any) => fn(tx); db.insert = jest.fn();
    const result = await assign({ organizationId: 'tenant', orderId: 'order', statusPillKey: 'invoiced', actorUserId: 'staff', source });
    expect(result).toEqual({ eventId: null, statusPill: previous, openCountChanged: false });
    expect(lock).toHaveBeenCalledWith('update');
    expect(new PgDialect().sqlToQuery(lockWhere.mock.calls[0][0] as any).params).toEqual(['order', 'tenant']);
    expect(tx.update).not.toHaveBeenCalled(); expect(tx.insert).not.toHaveBeenCalled(); expect(db.insert).not.toHaveBeenCalled();
  });
});

describe('Open badge membership after a committed pill assignment', () => {
  test.each([
    ['waiting_on_approval', 'approved', false],
    ['waiting_on_approval', 'complete', true],
    ['complete', 'approved', true],
    ['complete', 'complete', false],
  ] as Array<[string, string, boolean]>)('%s to %s changes Open count: %s', async (previousKey, nextKey, expected) => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    const previous = { id: `pill-${previousKey}`, key: previousKey, name: previousKey === 'complete' ? 'Complete' : 'Other' };
    const target = { id: `pill-${nextKey}`, key: nextKey, name: nextKey === 'complete' ? 'Complete' : 'Other' };
    const rows = [[{ state: 'open', statusPillId: previous.id, statusPillValue: previous.name }], [previous], [target]];
    const tx: any = {
      select: () => ({ from: () => ({ where: () => ({
        for: () => ({ limit: async () => rows.shift() }),
        limit: async () => rows.shift(),
      }) }) }),
      update: () => ({ set: () => ({ where: async () => {} }) }),
      insert: () => ({ values: () => ({ returning: async () => [{ id: 'event-1' }] }) }),
    };
    db.transaction = async (fn: any) => fn(tx);
    db.insert = () => ({ values: async () => {} });

    const result = await assign({ organizationId: 'tenant', orderId: 'order', statusPillId: target.id, actorUserId: 'staff', scheduleProductionJobs: false });
    expect(result.openCountChanged).toBe(expected);
    expect(result.eventId).toBe(previous.id === target.id ? null : 'event-1');
    expect(events.map(event => event.dependencies)).toEqual(expected ? [['invoices.ready', 'orders.open']] : []);
    if (expected) expect(events[0]).toMatchObject({ organizationId: 'tenant', entityIds: ['order'] });
    unsubscribe();
  });
});
