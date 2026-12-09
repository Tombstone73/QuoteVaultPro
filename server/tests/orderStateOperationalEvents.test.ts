import { beforeAll, expect, jest, test } from '@jest/globals';
import { subscribeToOperationalEvents, type OperationalDependencyEvent } from '../services/operationalDependencyEvents';

const db: any = {};
jest.unstable_mockModule('../db', () => ({ db }));
let transition: typeof import('../services/orderStateService').transitionOrderState;
let reopen: typeof import('../services/orderStateService').reopenOrder;
beforeAll(async () => {
  const service = await import('../services/orderStateService');
  transition = service.transitionOrderState;
  reopen = service.reopenOrder;
});

function mockState(current: string, status = 'in_production') {
  const order = { id: 'order-1', organizationId: 'tenant-a', state: current, status, closedAt: null };
  db.select = () => ({ from: () => ({ where: () => ({ limit: async () => [order] }) }) });
  db.update = () => ({ set: (patch: any) => ({ where: () => ({ returning: async () => [{ ...order, ...patch }] }) }) });
  db.insert = () => ({ values: async () => {} });
}

test('completion and reopening publish only after a successful state write', async () => {
  const events: OperationalDependencyEvent[] = [];
  const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
  mockState('open');
  await transition({ organizationId: 'tenant-a', orderId: 'order-1', nextState: 'production_complete', actorUserId: 'staff' });
  expect(events[0]).toMatchObject({ organizationId: 'tenant-a', dependencies:
    ['design.queue', 'fulfillment.queue', 'invoices.ready', 'orders.open', 'prepress.queue', 'proofing.queue'] });
  mockState('closed', 'completed');
  await reopen({ organizationId: 'tenant-a', orderId: 'order-1', actorUserId: 'staff', reason: 'Correction', targetState: 'open' });
  expect(events[1].dependencies).toEqual(
    ['design.queue', 'fulfillment.queue', 'invoices.ready', 'orders.open', 'prepress.queue', 'proofing.queue']);
  unsubscribe();
});

test('no-op transition and failed write do not publish', async () => {
  const events: OperationalDependencyEvent[] = [];
  const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
  mockState('open');
  await transition({ organizationId: 'tenant-a', orderId: 'order-1', nextState: 'open', actorUserId: 'staff' });
  expect(events).toHaveLength(0);
  db.update = () => ({ set: () => ({ where: () => ({ returning: async () => { throw new Error('write failed'); } }) }) });
  await expect(transition({ organizationId: 'tenant-a', orderId: 'order-1', nextState: 'closed', actorUserId: 'staff' })).rejects.toThrow('write failed');
  expect(events).toHaveLength(0);
  unsubscribe();
});
