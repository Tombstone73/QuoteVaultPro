import { beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { getTableName, sql } from 'drizzle-orm';

let invoice: any; let payment: any; let batch: any; let context: any;
const writes = jest.fn();
const query = (projection?: unknown) => {
  let rows: any[] = [];
  const q: any = { from: (table: any) => { rows = ({ invoices: [invoice], payments: [payment], customer_payment_batches: batch ? [batch] : [] } as any)[getTableName(table)] ?? []; return q; },
    innerJoin: () => q, where: () => q, limit: async () => projection ? [{ payment, invoice }] : rows };
  return q;
};
const transaction = { select: query, execute: async () => [], update: writes };
jest.unstable_mockModule('../db', () => ({ db: { ...transaction, insert: writes, transaction: (work: (tx: unknown) => unknown) => work(transaction) }, pool: {} }));
jest.unstable_mockModule('../services/invoiceCustomerProjection', () => ({ canonicalInvoiceCustomerId: sql`null`, getCanonicalInvoiceCustomerContext: async () => context }));
jest.unstable_mockModule('../services/quickBooksSyncLease', () => ({
  withQuickBooksPaymentLease: async (_org: string, _id: string, work: () => Promise<unknown>) => work(),
}));
jest.unstable_mockModule('../services/quickBooksPaymentEligibility', () => ({
  unverifiedQuickBooksPaymentMapping: 'Missing QuickBooks payment mapping.',
  readQuickBooksPaymentBlockingReason: async () => payment.customerPaymentBatchId && (!batch || batch.customerId !== invoice.customerId)
    ? 'Payment provider or receipt ownership requires accounting reconciliation.' : null,
}));
jest.unstable_mockModule('../services/billingOwnershipReview.service', () => ({
  withBillingOwnershipSyncGuard: async (_org: string, _invoice: string, work: any) => work(), assertBillingOwnershipReconciled: async () => {},
  BillingOwnershipReviewError: class extends Error {}, requireBillingOwnershipReviewer: () => {}, getBillingOwnershipReview: async () => null,
}));
let service: typeof import('../quickbooksService');
beforeAll(async () => { service = await import('../quickbooksService'); });
beforeEach(() => {
  writes.mockReset();
  invoice = { id: 'invoice', organizationId: 'org', customerId: 'old', contactId: null, status: 'billed',
    invoiceVersion: 1, accountingApprovedVersion: 1, accountingApprovedAt: new Date(), accountingApprovalRevokedAt: null, qbInvoiceId: 'qb-invoice' };
  payment = { id: 'payment', organizationId: 'org', invoiceId: 'invoice', status: 'succeeded', customerPaymentBatchId: 'batch', amountCents: 8500 };
  batch = { id: 'batch', organizationId: 'org', customerId: 'new' };
  context = { storedCustomerId: 'old', resolvedCustomerId: 'new', customer: { id: 'new' } };
});
test('QuickBooks Invoice export rejects read-projection/stored-owner divergence before any local or provider write', async () => {
  await expect(service.syncSingleInvoiceToQuickBooksForOrganization('org', 'invoice')).rejects.toThrow('billing ownership differ');
  expect(writes).not.toHaveBeenCalled();
});
test('QuickBooks payment export cannot hide a stale Invoice behind the current Order', async () => {
  payment.customerPaymentBatchId = null;
  await expect(service.syncSinglePaymentToQuickBooksForOrganization('org', 'payment')).rejects.toThrow('billing ownership differ');
  expect(writes).not.toHaveBeenCalled();
});
test.each(['wrong-owner', 'missing'])('QuickBooks payment export rejects %s batch lineage', async scenario => {
  context.storedCustomerId = 'new'; invoice.customerId = 'new';
  batch = scenario === 'missing' ? null : { ...batch, customerId: 'old' };
  await expect(service.syncSinglePaymentToQuickBooksForOrganization('org', 'payment')).rejects.toThrow('receipt ownership');
  expect(writes).not.toHaveBeenCalled();
});
