import { expect, jest, test } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import { invoices, organizationPaymentSettings, payments } from '@shared/schema';

const org = 'org', invoiceId = 'invoice', amountCents = 2500;
const pending = { organizationId: org, invoiceId, amountCents, id: 'pending', provider: 'eps', status: 'pending', epsMode: 'hosted_cnp', epsHostedPaymentUrl: 'https://checkout.example.invalid/existing', epsPtk: 'fixture' };
const dialect = new PgDialect();
// No insert, transaction, processor or merchant-verification store is available. Check the
// actual Drizzle predicates before returning the synthetic legacy row (no review metadata).
const select = jest.fn(() => ({ from: (table: unknown) => ({ where: (condition: Parameters<PgDialect['sqlToQuery']>[0]) => {
  const { params } = dialect.sqlToQuery(condition);
  if (table === organizationPaymentSettings) {
    expect(params).toEqual([org]);
    return { limit: () => [{ provider: 'eps', epsEnabled: true, epsTestAccountNumber: 'fixture', epsTestEncryptedApiKey: 'fixture', epsSupportedModes: ['hosted_cnp'] }] };
  }
  if (table === invoices) {
    expect(params).toEqual([invoiceId, org]);
    return { limit: () => [{ id: invoiceId, status: 'billed', total: '25.00', totalCents: amountCents, balanceDue: '25.00' }] };
  }
  expect(table).toBe(payments);
  if (params.length === 2) {
    expect(params).toEqual([invoiceId, org]);
    return { orderBy: () => [pending] };
  }
  expect(params).toEqual([org, invoiceId, 'eps', 'pending', 'hosted_cnp', amountCents]);
  return { orderBy: () => ({ limit: () => [pending] }) };
} }) }));
jest.unstable_mockModule('../db', () => ({ db: { select }, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false, probeDatabaseSchema: jest.fn() }));

test('native DEV checkout returns an existing tenant/invoice/amount-matched pending session without another PTK', async () => {
  const { createHostedSession } = await import('../services/payments/devHostedCheckout');
  const { EpsGatewayClient } = await import('../services/payments/epsGatewayClient');
  const ptk = jest.spyOn(EpsGatewayClient.prototype, 'getHostedPtk').mockRejectedValue(new Error('Unexpected processor request'));
  try {
    const result = await createHostedSession({ organizationId: org, invoiceId, amountCents });
    expect(result).toMatchObject({ reused: true, payment: pending, hostedPaymentUrl: pending.epsHostedPaymentUrl });
    expect(ptk).not.toHaveBeenCalled();
  } finally { ptk.mockRestore(); }
});
