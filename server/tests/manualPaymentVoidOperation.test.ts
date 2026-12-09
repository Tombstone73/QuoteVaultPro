import { expect, jest, test } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { StaffOperationRegistry } from '../operations';

const dialect = new PgDialect();
let provider = 'manual';
const query: any = { from: () => query, innerJoin: () => query, where: (where: any) => ({ limit: async () => {
  const params = dialect.sqlToQuery(where).params;
  return ['org', 'payment', 'invoice'].every(key => params.includes(key)) ? [{ provider, amountCents: 150, invoiceNumber: 42, paymentStatus: 'succeeded' }] : [];
} }) };
const database = { select: () => query };
const tx: any = { select: () => query };
const lock = jest.fn<any>();
const voidInTransaction = jest.fn<any>();
jest.unstable_mockModule('../db', () => ({ db: database }));
jest.unstable_mockModule('../invoicesService', () => ({ voidManualPaymentCanonicalInTransaction: voidInTransaction }));
jest.unstable_mockModule('../services/invoicePaymentSession.service', () => ({ lockInvoicePaymentContext: lock }));
const { voidManualPaymentOperation } = await import('../services/billing/manualPaymentVoidOperation');
const registry = new StaffOperationRegistry();
registry.register(voidManualPaymentOperation);
const actor = { organizationId: 'org', userId: 'staff', organizationRole: 'employee', permissions: [] };
const ids = { invoiceId: 'invoice', paymentId: 'payment' };

test('void previews reject foreign and processor payments without performing a write', async () => {
  await expect(registry.preview('payments.voidManual', { ...actor, organizationId: 'other' }, ids)).rejects.toMatchObject({ status: 404 });
  provider = 'stripe';
  await expect(registry.preview('payments.voidManual', actor, ids)).rejects.toMatchObject({ status: 400 });
  provider = 'manual';
  const preview = await registry.preview('payments.voidManual', actor, ids, tx);
  expect(preview.preview.details).toMatchObject({ amountCents: 150, invoiceNumber: 42 });
  expect(lock).toHaveBeenCalledWith(tx, 'org', ['invoice']);
  expect(voidInTransaction).not.toHaveBeenCalled();
});

test('void executes only the canonical writer using the supplied transaction and actor', async () => {
  await expect(registry.execute('payments.voidManual', actor, { ...ids, userId: 'forged' }, tx)).rejects.toMatchObject({ status: 400 });
  await registry.execute('payments.voidManual', actor, ids, tx);
  expect(voidInTransaction).toHaveBeenCalledTimes(1);
  expect(voidInTransaction).toHaveBeenCalledWith({ ...ids, organizationId: 'org', userId: 'staff' }, tx);
});
