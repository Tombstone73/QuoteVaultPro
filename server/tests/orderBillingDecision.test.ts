import { expect, jest, test } from '@jest/globals';

jest.unstable_mockModule('../db', () => ({ db: {} }));
const { readOrderBillingDecision, recomputeOrderBillingStatus } = await import('../services/orderBillingService');

function fixture(overrides: Record<string, unknown> = {}, lines = [{ workflowIntent: 'service_fee', totalPrice: '35' }]) {
  const rows = [{ billingStatus: 'not_ready', billingReadyAt: null, billingReadyPolicy: 'all_line_items_done', billingReadyOverride: false, ...overrides }];
  const set = jest.fn(() => ({ where: async () => undefined }));
  const executor = {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => rows }), leftJoin: () => ({ where: async () => lines }) }) }),
    update: jest.fn(() => ({ set })),
  };
  return { scope: { organizationId: 'org', orderId: 'order', executor }, set };
}

test('reading fresh eligibility does not persist a billing event or timestamp', async () => {
  const { scope } = fixture();
  expect(await readOrderBillingDecision(scope)).toMatchObject({ current: 'not_ready', target: 'ready' });
  expect(scope.executor.update).not.toHaveBeenCalled();
});

test('the explicit billing writer persists the same decision', async () => {
  const { scope, set } = fixture();
  expect(await recomputeOrderBillingStatus(scope)).toEqual({ updated: true, from: 'not_ready', to: 'ready' });
  expect(set).toHaveBeenCalledWith(expect.objectContaining({ billingStatus: 'ready', billingReadyAt: expect.any(Date) }));
});

test('manual override and final billed status retain native precedence', async () => {
  const override = fixture({ billingReadyOverride: true }, []);
  await recomputeOrderBillingStatus(override.scope);
  expect(override.set).toHaveBeenCalledWith(expect.objectContaining({ billingReadyOverrideAt: expect.any(Date), billingReadyAt: expect.any(Date) }));
  const billed = fixture({ billingStatus: 'billed', billingReadyOverride: true });
  expect(await recomputeOrderBillingStatus(billed.scope)).toEqual({ updated: false });
  expect(billed.set).not.toHaveBeenCalled();
});
