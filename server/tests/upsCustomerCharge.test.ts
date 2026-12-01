import { beforeEach, expect, jest, test } from '@jest/globals';
import { invoices, shipments } from '@shared/schema';

const selectRows = jest.fn<() => unknown[]>();
const invoiceRows = jest.fn<() => unknown[]>();
const updateOrder = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const recalculate = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const upsRateCredentials = jest.fn<() => Promise<unknown>>();
const resolveUpsShippingContext = jest.fn<() => Promise<unknown>>();
const readShipmentUpsPayer = jest.fn<() => Promise<unknown>>();
const shipment = { status: 'DRAFT', updatedAt: new Date('2026-10-19T12:00:00Z') };
const order = { orderId: 'order-1', orderNumber: 'QA-1', shippingCents: 0, shippingChargeDecision: 'unset',
  shippingChargeRateQuoteId: null, updatedAt: shipment.updatedAt };
const tx = {
  select: () => ({ from: (table: unknown) => ({
    where: () => table === invoices ? invoiceRows() : { for: () => ({ limit: async () => table === shipments ? [shipment] : [] }) },
    innerJoin: () => ({ where: () => ({ for: async () => [{ order: { ...order, id: order.orderId, shippingMethod: 'ship' } }] }) }),
  }) }),
  insert: () => ({ values: async () => [] }),
};
const db = {
  select: () => ({ from: (table: unknown) => ({
    innerJoin: () => ({ where: async () => selectRows() }),
    where: () => table === invoices ? invoiceRows() : { limit: async () => selectRows() },
  }) }),
  transaction: async (operation: (runner: typeof tx) => Promise<unknown>) => operation(tx),
};
jest.unstable_mockModule('../db', () => ({ db }));
jest.unstable_mockModule('../services/ups/upsPayers', () => ({ readShipmentUpsPayer }));
jest.unstable_mockModule('../invoicesService', () => ({
  lockInvoiceOrderCreation: async () => undefined, createInvoiceFromOrderInTransaction: jest.fn(),
}));
jest.unstable_mockModule('../storage/orders.repo', () => ({ OrdersRepository: class { updateOrder = updateOrder; } }));
jest.unstable_mockModule('../services/orders/orderTaxCalculationService', () => ({
  recalculateEditableOrderFinancialsInTransaction: recalculate,
}));
jest.unstable_mockModule('../services/fulfillment/shipmentRepackEvidence', () => ({ readRepackLink: async () => null }));
jest.unstable_mockModule('../services/ups/upsConnection', () => ({ upsRateCredentials }));
jest.unstable_mockModule('../services/ups/upsRates', () => ({ resolveUpsShippingContext,
  upsShippingFingerprint: () => 'current-fingerprint',
  selectedUpsQuoteRate: (rates: Array<{ optionId: string }>, optionId: string) => rates.find(rate => rate.optionId === optionId) ?? null }));
const { applyUpsRateToCustomerCharge } = await import('../services/ups/upsCharges');

const quote = { id: 'quote-1', environment: 'test', requestFingerprint: 'current-fingerprint', expiresAt: new Date('2099-01-01'),
  rates: [{ optionId: '0', serviceCode: '03', serviceName: 'UPS Ground', total: '18.40', currency: 'USD' }] };
const input = { organizationId: 'tenant-a', shipmentId: 'shipment-1', quoteId: 'quote-1',
  optionId: '0', intent: 'default_if_unset' as const, actorUserId: 'staff-1' };

beforeEach(() => {
  selectRows.mockReset().mockReturnValueOnce([order]).mockReturnValueOnce([quote]);
  invoiceRows.mockReset().mockReturnValue([]);
  updateOrder.mockReset();
  recalculate.mockReset();
  readShipmentUpsPayer.mockReset().mockResolvedValue({ mode: 'company' });
  upsRateCredentials.mockReset().mockResolvedValue({ accountNumber: 'QA1234', row: { mode: 'test' } });
  resolveUpsShippingContext.mockReset().mockResolvedValue({ origin: {}, sender: {}, destination: {}, packages: [],
    payer: { mode: 'company' }, shipment: { ...shipment, shipDate: null, packages: [] } });
});

test('keeps a quote for unlabeled boxes from becoming the whole customer shipping charge', async () => {
  resolveUpsShippingContext.mockResolvedValueOnce({ payer: { mode: 'company' },
    shipment: { packages: [{ manualTrackingNumber: 'EXTERNAL123' }, {}] } });
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'UPS_PARTIAL_BOX_QUOTE' });
  expect(updateOrder).not.toHaveBeenCalled();
});

test('defaults an unset charge inside the Order and Invoice transaction', async () => {
  expect((await applyUpsRateToCustomerCharge(input)).applied).toBe(true);
  expect(updateOrder).toHaveBeenCalledWith('tenant-a', 'order-1', { shippingCents: 1840, shippingChargeDecision: 'ups_rate',
    shippingChargeRateQuoteId: 'quote-1', shippingChargeRateServiceCode: '03', shippingChargeRateOptionId: '0' });
  expect(recalculate).toHaveBeenCalledWith(tx, expect.objectContaining({ organizationId: 'tenant-a', orderId: 'order-1' }));
});

test('uses the selected option when two quotes share the same service code', async () => {
  selectRows.mockReset().mockReturnValueOnce([order]).mockReturnValueOnce([{ ...quote, rates: [
    quote.rates[0], { ...quote.rates[0], optionId: '1', total: '23.77' },
  ] }]);
  await applyUpsRateToCustomerCharge({ ...input, optionId: '1' });
  expect(updateOrder).toHaveBeenCalledWith('tenant-a', 'order-1',
    expect.objectContaining({ shippingCents: 2377, shippingChargeRateOptionId: '1' }));
});

test('rejects a quote from another UPS environment', async () => {
  upsRateCredentials.mockResolvedValueOnce({ accountNumber: 'QA1234', row: { mode: 'live' } });
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'UPS_RATE_STALE' });
  expect(updateOrder).not.toHaveBeenCalled();
});

test.each([['free', 0], ['manual', 900], ['legacy', 0], ['ups_rate', 1840]])(
  'preserves an existing %s decision unless staff explicitly chooses a UPS rate', async (decision, cents) => {
    selectRows.mockReset().mockReturnValueOnce([{ ...order, shippingChargeDecision: decision, shippingCents: cents }]);
    expect((await applyUpsRateToCustomerCharge(input)).applied).toBe(false);
    expect(updateOrder).not.toHaveBeenCalled();
  },
);

test('explicit use of a UPS rate may replace free shipping', async () => {
  selectRows.mockReset().mockReturnValueOnce([{ ...order, shippingChargeDecision: 'free' }]).mockReturnValueOnce([quote]);
  await applyUpsRateToCustomerCharge({ ...input, intent: 'use_ups_rate' });
  expect(updateOrder).toHaveBeenCalledWith('tenant-a', 'order-1',
    expect.objectContaining({ shippingCents: 1840, shippingChargeDecision: 'ups_rate' }));
});

test('blocks orders with an existing billed shipping charge', async () => {
  invoiceRows.mockReturnValue([{ orderId: order.orderId, status: 'paid', shippingCents: 900 }]);
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'SHIPPING_BILLING_REVIEW' });
  expect(updateOrder).not.toHaveBeenCalled();
});

test('combined orders never receive the full carrier rate on each order', async () => {
  selectRows.mockReset().mockReturnValueOnce([order, { ...order, orderId: 'order-2' }]);
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'UPS_COMBINED_CHARGE_ALLOCATION_REQUIRED' });
  expect(updateOrder).not.toHaveBeenCalled();
});

test('rejects an external payer both before billing and after taking the shipment lock', async () => {
  resolveUpsShippingContext.mockResolvedValueOnce({ payer: { mode: 'third_party' }, shipment: { ...shipment, packages: [] } });
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'UPS_EXTERNAL_PAYER_CHARGE' });
  selectRows.mockReset().mockReturnValueOnce([order]).mockReturnValueOnce([quote]);
  readShipmentUpsPayer.mockResolvedValueOnce({ mode: 'receiver' });
  await expect(applyUpsRateToCustomerCharge(input)).rejects.toMatchObject({ code: 'UPS_EXTERNAL_PAYER_CHARGE' });
  expect(updateOrder).not.toHaveBeenCalled();
});
