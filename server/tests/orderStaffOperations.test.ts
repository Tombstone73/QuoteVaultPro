import { beforeAll, expect, jest, test } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';

const lookup = jest.fn(async (_org: string, _id: string) => ({ id: 'one', billingStatus: 'not_ready', carrierAccountNumber: 'synthetic', createdByUser: { id: 'u', passwordHash: 'synthetic' } }));
const diagnostic = jest.fn(async () => ({}));
const updateHeader = jest.fn(async (_input: unknown, _tx: unknown) => ({ id: 'o', poNumber: 'After' }));
jest.unstable_mockModule('../services/orders/canonicalOrderOperations', () => ({ canonicalOrderOperations: { updateEditableHeader: updateHeader } }));
jest.unstable_mockModule('../storage', () => ({ storage: { getOrderById: lookup } }));
jest.unstable_mockModule('../db', () => ({ db: {} }));
jest.unstable_mockModule('../services/orderBillingService', () => ({ readOrderBillingDecision: async () => ({ target: 'ready' }) }));
jest.unstable_mockModule('../services/orderReconciliationDiagnostic', () => ({ getOrderReconciliationDiagnostic: diagnostic }));
jest.unstable_mockModule('../services/orderCreditHoldService', () => ({ projectOrderCreditHolds: async (_org: string, orders: unknown[]) => orders }));
jest.unstable_mockModule('../services/shipmentTrackingService', () => ({ projectOrderShipmentTracking: async (_org: string, orders: unknown[]) => orders }));
jest.unstable_mockModule('../services/orderCancellationService', () => ({ assessOrderCancellationEligibility: jest.fn() }));
jest.unstable_mockModule('../services/designCostSummaryService', () => ({ listOrderDesignBillingVisibility: jest.fn() }));
jest.unstable_mockModule('../services/orderDueDateService', () => ({ getOrganizationTimezone: jest.fn() }));
jest.unstable_mockModule('../services/ups/upsPayers', () => ({ getOrderUpsPayerView: jest.fn() }));

type Module = typeof import('../operations/orders');
let orderDetail: Module['orderDetail'], orderDiagnostic: Module['orderDiagnostic'], reorderOrderLines: Module['reorderOrderLines'], setOrderListNote: Module['setOrderListNote'];
const actor = { organizationId: 'org', userId: 'u', organizationRole: 'employee', permissions: [] };
const registry = new StaffOperationRegistry();
const list = jest.fn(async () => []);
beforeAll(async () => {
  const module = await import('../operations/orders');
  ({ orderDetail, orderDiagnostic, reorderOrderLines, setOrderListNote } = module);
  for (const op of [orderDetail, orderDiagnostic, module.orderListContract(list), reorderOrderLines, setOrderListNote, module.voidOrderComponent, module.editOrderMetadata]) registry.register(op);
});

test('order detail reads current eligibility, scopes by actor, and omits joined credentials and carrier accounts', async () => {
  const detail = await registry.read(orderDetail.id, actor, { orderId: 'one' });
  expect(detail).toMatchObject({ id: 'one', billingStatus: 'ready', createdByUser: { id: 'u' } });
  expect(JSON.stringify(detail)).not.toContain('synthetic');
  expect(lookup).toHaveBeenCalledWith('org', 'one');
  await expect(registry.read(orderDetail.id, actor, { orderId: 'one', organizationId: 'other' })).rejects.toMatchObject({ status: 400 });
});

test('order discovery excludes owner-only diagnostics, and the list cannot request signed URLs', async () => {
  expect((await registry.discover(actor)).map(o => o.id)).not.toContain(orderDiagnostic.id);
  await expect(registry.read(orderDiagnostic.id, actor, {})).rejects.toMatchObject({ status: 404 });
  expect(diagnostic).not.toHaveBeenCalled();
  await expect(registry.read('orders.list', actor, { includeThumbnails: true })).rejects.toMatchObject({ status: 400 });
  await registry.read('orders.list', actor, { statusPillIds: [], page: 1 });
  expect(list).toHaveBeenCalledWith('org', { statusPillIds: [], page: 1 });
});

test('protected edits reject repeated line targets and actor injection before any mutation', async () => {
  await expect(registry.preview('orders.voidComponent', actor, { componentId: 'c' })).rejects.toMatchObject({ status: 404 });
  await expect(registry.execute(reorderOrderLines.id, actor, { orderId: 'o', items: [{ id: 'a', sortOrder: 0 }, { id: 'a', sortOrder: 1 }] }, {} as never)).rejects.toMatchObject({ status: 400 });
  await expect(registry.preview(setOrderListNote.id, actor, { orderId: 'o', listLabel: 'label', userId: 'other' })).rejects.toMatchObject({ status: 400 });
});

test('a paged order summary rechecks the displayed fields, not unrelated data on the full record', async () => {
  const {orderListContract}=await import('../operations/orders');
  const scoped=new StaffOperationRegistry();
  const record={id:'ede1cefe-a51b-4744-921f-ddaaa1dab2f4',orderNumber:'42',state:'open',statusPillValue:'Design',privateField:'internal'};
  scoped.register(orderListContract(async(org,_args,_media,ids)=>({items:org===actor.organizationId&&(!ids||ids.includes(record.id))?[record]:[],totalCount:45,page:2,pageSize:1,totalPages:45,hasNext:true,hasPrev:true})));
  const {receipt}=await scoped.readWithReceipt('orders.list',actor,{view:'summary',page:2,pageSize:1});
  expect(receipt).not.toBeNull();
  record.privateField='changed';
  await expect(scoped.verifyReadReceipt('orders.list',actor,receipt)).resolves.toBeUndefined();
  record.statusPillValue='Production';
  await expect(scoped.verifyReadReceipt('orders.list',actor,receipt)).rejects.toMatchObject({status:403});
});

test('metadata review cannot change commercial fields and canonical header and timeline writes share the transaction', async () => {
  await expect(registry.preview('orders.editMetadata', actor, { orderId: 'o', changes: { discount: '5' } })).rejects.toMatchObject({ status: 400 });
  const row = { orderNumber: '102', poNumber: 'Before', customerId: 'c', updatedAt: new Date(0) };
  const audit = jest.fn();
  const tx = { select: () => ({from: () => ({where: () => ({limit: () => Object.assign(Promise.resolve([{first:'Sam'}]), {for: async () => [row]})})})}), insert: () => ({values: audit}) } as never;
  const input = { orderId: 'o', changes: { poNumber: 'After' } };
  const snapshot = await registry.preview('orders.editMetadata', actor, input, tx);
  expect(snapshot.preview.details).toEqual({ orderId: 'o', orderNumber: '102', previous: {poNumber: 'Before'}, next: input.changes });
  expect(updateHeader).not.toHaveBeenCalled();
  await registry.execute('orders.editMetadata', actor, input, tx);
  expect(updateHeader).toHaveBeenCalledWith(expect.objectContaining({ organizationId: actor.organizationId, actorUserId: actor.userId, orderId: 'o', changes: input.changes }), tx);
  expect(audit).toHaveBeenCalledWith(expect.objectContaining({metadata: {structuredEvent: expect.objectContaining({fieldKey:'poNumber', fromValue:'Before', toValue:'After'})}}));
});

test('label review identifies the order and exact change; both label and timeline are written through the provided transaction', async () => {
  const rows = [[{ id: 'o', displayNumber: 'A12' }], [{ listLabel: 'old', updatedAt: new Date(0) }]];
  const state = [...rows, ...rows, [{ first: 'Test', last: 'Staff' }]];
  const locks = jest.fn();
  const values = jest.fn((_value: unknown) => ({ onConflictDoUpdate: async () => {} }));
  const tx = { select: () => ({ from: () => ({ where: () => ({ limit: () => {
    const matches = state.shift();
    return Object.assign(Promise.resolve(matches), { for: (mode: string) => { locks(mode); return Promise.resolve(matches); } });
  } }) }) }), insert: () => ({ values }) } as never;
  const input = { orderId: 'o', listLabel: 'new' };
  const snapshot = await registry.preview(setOrderListNote.id, actor, input, tx);
  expect(snapshot.preview.details).toEqual({ orderId: 'o', orderNumber: 'A12', previous: 'old', next: 'new' });
  expect(values).not.toHaveBeenCalled();
  expect(await registry.execute(setOrderListNote.id, actor, input, tx)).toEqual({ success: true, listLabel: 'new' });
  expect(values.mock.calls[0][0]).toMatchObject({ organizationId: 'org', orderId: 'o', updatedByUserId: 'u', listLabel: 'new' });
  expect(values.mock.calls[1][0]).toMatchObject({ orderId: 'o', userId: 'u', userName: 'Test Staff', metadata: { structuredEvent: { fromValue: 'old', toValue: 'new' } } });
  expect(locks.mock.calls).toEqual([['update'], ['update']]);
  await expect(registry.authorizeReceipt(setOrderListNote.id, actor, snapshot, { select: () => ({from: () => ({where: () => ({limit: () => ({for: async () => []})})})}) } as never)).rejects.toMatchObject({ status: 404 });
});
