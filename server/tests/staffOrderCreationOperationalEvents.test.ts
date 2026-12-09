import { beforeAll, expect, jest, test } from '@jest/globals';
import { subscribeToOperationalEvents, withOperationalEventScope, type OperationalDependencyEvent } from '../services/operationalDependencyEvents';
import { stageCreatedOrderDependency, stageDeletedOrderDependencies } from '../services/orderOperationalDependencies';

const db: any = {};
jest.unstable_mockModule('../db', () => ({ db }));
jest.unstable_mockModule('../storage', () => ({ storage: {} }));
let run: typeof import('../services/orders/staffOrderCreateRequests').runStaffOrderCreateRequest;
beforeAll(async () => { run = (await import('../services/orders/staffOrderCreateRequests')).runStaffOrderCreateRequest; });

const request = { organizationId: 'tenant-a', actorUserId: 'staff', operation: 'orders:create' as const,
  keyHash: 'key', requestHash: 'fingerprint' };

test('a newly committed staff Order publishes once; receipt replay publishes nothing', async () => {
  const events: OperationalDependencyEvent[] = [];
  const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
  let releaseCommit!: () => void;
  const commit = new Promise<void>(resolve => { releaseCommit = resolve; });
  let receipt: any = null;
  const tx: any = {
    execute: async () => {},
    select: () => ({ from: () => ({ where: () => ({ limit: async () => receipt ? [receipt] : [] }) }) }),
    insert: () => ({ values: async () => {} }),
  };
  db.transaction = async (callback: any) => { const result = await callback(tx); await commit; return result; };
  const creation = run(request, async () => {
    stageCreatedOrderDependency({ organizationId: 'tenant-a', order: { id: 'order-1', state: 'open' }, origin: 'staff' });
    return { id: 'order-1' } as any;
  });
  await Promise.resolve();
  expect(events).toHaveLength(0);
  releaseCommit();
  expect(await creation).toMatchObject({ replayed: false, order: { id: 'order-1' } });
  expect(events).toHaveLength(1);
  receipt = { requestHash: 'fingerprint', orderId: 'order-1', followUpVerified: true };
  await run(request, async () => { throw new Error('replay must not create'); });
  expect(events).toHaveLength(1);
  await withOperationalEventScope(async () => stageCreatedOrderDependency({
    organizationId: 'tenant-a', order: { id: 'order-closed', state: 'closed' }, origin: 'staff',
  }));
  expect(events).toHaveLength(1);
  unsubscribe();
});

test('creation and deletion stage only queue inputs present in saved state', async () => {
  const events: OperationalDependencyEvent[] = [];
  const unsubscribe = subscribeToOperationalEvents(event => { events.push(event); });
  try {
    await withOperationalEventScope(async () => {
      stageCreatedOrderDependency({ organizationId: 'tenant-a', order: { id: 'order-design', state: 'open' },
        lineItems: [{ workflowState: 'needs_design', requiresProofApproval: true, requiresPrepress: true }],
        createdInvoice: { status: 'draft', isHistorical: false }, origin: 'staff' });
    });
    expect(events[0].dependencies).toEqual(['design.queue', 'invoices.pendingSend', 'orders.open', 'proofing.queue']);

    await withOperationalEventScope(async () => {
      stageDeletedOrderDependencies({ organizationId: 'tenant-a',
        order: { id: 'order-complete-pill', state: 'open', statusPillKey: 'complete' }, origin: 'staff' });
    });
    expect(events[1].dependencies).toEqual(['design.queue', 'fulfillment.queue', 'prepress.queue', 'proofing.queue']);

    await withOperationalEventScope(async () => {
      stageDeletedOrderDependencies({ organizationId: 'tenant-a',
        order: { id: 'order-closed', state: 'closed' }, origin: 'staff' });
    });
    expect(events).toHaveLength(2);
  } finally { unsubscribe(); }
});
