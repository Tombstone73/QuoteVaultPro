import { afterEach, describe, expect, jest, test } from '@jest/globals';
import {
  InProcessOperationalEventPublisher, recordOperationalDependency,
  setOperationalEventPublisher, subscribeToOperationalEvents, withOperationalEventScope,
  type OperationalDependencyEvent,
} from '../services/operationalDependencyEvents';

afterEach(() => setOperationalEventPublisher(new InProcessOperationalEventPublisher()));

describe('post-commit operational dependencies', () => {
  test('collects tenant-scoped dependencies and nested changes into one event after the outer commit', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    let commit!: () => void;
    const committed = new Promise<void>(resolve => { commit = resolve; });
    const operation = withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], entityId: 'order-1', origin: 'staff' });
      await withOperationalEventScope(async () => {
        recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open', 'fulfillment.queue'], entityId: 'order-1', origin: 'staff' });
      });
      expect(events).toHaveLength(0);
      await committed;
    });
    expect(events).toHaveLength(0);
    commit();
    await operation;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ organizationId: 'tenant-a', dependencies: ['fulfillment.queue', 'orders.open'], entityIds: ['order-1'], sequence: expect.any(Number) });
    unsubscribe();
  });

  test('failure and rollback discard every pending dependency', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    await expect(withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'staff' });
      throw new Error('transaction rolled back');
    })).rejects.toThrow('transaction rolled back');
    expect(events).toHaveLength(0);
    await withOperationalEventScope(async () => {
      await expect(withOperationalEventScope(async () => {
        recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'staff' });
        throw new Error('savepoint rolled back');
      })).rejects.toThrow('savepoint rolled back');
    });
    expect(events).toHaveLength(0);
    unsubscribe();
  });

  test('subscriber and transport failures cannot fail an already committed operation', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    const delivered: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(() => { throw new Error('subscriber failed'); });
    const second = subscribeToOperationalEvents(event => { delivered.push(event); });
    await expect(withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'system' });
      return 42;
    })).resolves.toBe(42);
    expect(delivered).toHaveLength(1);
    expect(log).toHaveBeenCalled();
    unsubscribe(); second(); log.mockRestore();
  });

  test('an asynchronous transport rejection is observed without rejecting the committed mutation', async () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    setOperationalEventPublisher({
      subscribe: () => () => {},
      publish: async () => { throw new Error('transport unavailable'); },
    });
    await expect(withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'system' });
      return 'committed';
    })).resolves.toBe('committed');
    await Promise.resolve();
    expect(log).toHaveBeenCalledWith('[OperationalEvents] Publisher failed after commit', expect.objectContaining({ error: expect.any(Error) }));
    log.mockRestore();
  });

  test('registration is passive and recording outside a commit scope fails', () => {
    const unsubscribe = subscribeToOperationalEvents(() => {});
    expect(() => recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'staff' })).toThrow('outside a commit scope');
    unsubscribe();
  });

  test('a portal outer scope preserves origin through a nested canonical service', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    await withOperationalEventScope(async () => {
      await withOperationalEventScope(async () => {
        recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['orders.open'], origin: 'staff' });
      });
    }, { origin: 'portal' });
    expect(events[0].origin).toBe('portal');
    unsubscribe();
  });

  test('retention clock changes consolidate by ticket and survive only a committed scope', async () => {
    const events: OperationalDependencyEvent[] = [];
    const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
    await withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['fulfillment.queue'], entityId: 'order-1', origin: 'staff',
        retentionChange: { kind: 'pickup', entityId: 'ticket-1', effectiveAt: '2026-12-02T10:00:00.000Z' } });
      await withOperationalEventScope(async () => {
        recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['fulfillment.queue'], entityId: 'order-1', origin: 'staff',
          retentionChange: { kind: 'pickup', entityId: 'ticket-1', effectiveAt: null } });
      });
    });
    expect(events[0].retentionChanges).toEqual([{ kind: 'pickup', entityId: 'ticket-1', effectiveAt: null }]);
    await expect(withOperationalEventScope(async () => {
      recordOperationalDependency({ organizationId: 'tenant-a', dependencies: ['fulfillment.queue'], origin: 'staff',
        retentionChange: { kind: 'shipped', entityId: 'order-2', effectiveAt: '2026-12-02T11:00:00.000Z' } });
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(events).toHaveLength(1);
    unsubscribe();
  });
});
