import { beforeEach, expect, jest, test } from '@jest/globals';
import { getTableName } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

let invoiceRows: Record<string, unknown>[] = [];
let paymentRows: Record<string, unknown>[] = [];
let attemptRows: Record<string, any>[] = [];
let batch: Record<string, any> | null = null;
let seenInvoices: Record<string, any>[] = [];
let inTransaction = false;
// This mock checks lock use; contention and rollback are tested against PostgreSQL.
const rowLocks: string[] = [];
const stripeRetrieve = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const stripeCreate = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const runtime = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const applyObservation = jest.fn<(...args: any[]) => Promise<unknown>>();
const writes: string[] = [];
const predicates: Array<{ sql: string; params: unknown[] }> = [];
const query = (fields?: Record<string, unknown>) => {
  let result: any[] = [];
  let tableName = "";
  const q: any = {
    from: (table: any) => {
      const name = getTableName(table); tableName = name;
      result = name === 'invoices' ? invoiceRows.splice(0, 1) : name === 'payments' ? paymentRows : name === 'stripe_payment_attempts' ? attemptRows : name === 'customer_payment_batches' && batch ? [batch] : [];
      if (name === 'invoices') seenInvoices.push(...result);
      return q;
    },
    leftJoin: () => q, where: (condition: any) => { const compiled = new PgDialect().sqlToQuery(condition); predicates.push(compiled); if (tableName === 'invoices' && /\"invoices\"\.\"id\" in/i.test(compiled.sql)) { const all = [...seenInvoices, ...invoiceRows]; result = all.filter((row, index) => compiled.params.includes(row.id) && all.findIndex(item => item.id === row.id) === index); } if (compiled.sql.includes('"payments"."amount_cents" <>')) result = []; return q; }, orderBy: () => q,
    for: async (mode: string) => { if (!inTransaction || mode !== "update") throw new Error("Expected FOR UPDATE in a transaction"); rowLocks.push(mode); return result; },
    limit: async () => result,
    then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject),
  };
  return q;
};
const database: any = { select: query, execute: async () => ({}), transaction: async (work: any) => { inTransaction = true; try { return await work(database); } finally { inTransaction = false; } },
  insert: (table: any) => ({ values: (value: any) => {
    writes.push(getTableName(table));
    if (getTableName(table) === 'stripe_payment_attempts') attemptRows.push(value);
    if (getTableName(table) === 'customer_payment_batches') batch = { id: 'batch', ...value };
    const result = { returning: async () => [{ id: 'batch', ...value }], onConflictDoNothing: () => result };
    return result;
  } }),
  update: (table: any) => ({ set: (value: any) => ({ where: () => { writes.push(getTableName(table)); if (getTableName(table) === 'stripe_payment_attempts') attemptRows.forEach(a => Object.assign(a, value)); if (getTableName(table) === 'customer_payment_batches' && batch) Object.assign(batch, value); const result = batch ? [batch] : []; return { returning: async () => result, then: (resolve: any, reject: any) => Promise.resolve(result).then(resolve, reject) }; } }) }),
};
jest.unstable_mockModule('../db', () => ({ db: database, pool: {}, hasQuoteAttachmentPagesTable: () => true, hasPageCountStatusColumn: () => true }));
jest.unstable_mockModule('../lib/stripe', () => ({ assertStripeServerConfig: () => ({}), getStripeWebhookSecret: () => "fixture", getStripeClient: () => ({ paymentIntents: { retrieve: stripeRetrieve, create: stripeCreate } }) }));
jest.unstable_mockModule('../services/stripeRuntimeConfig.service', () => ({ resolveStripeRuntimeConfig: runtime }));
jest.unstable_mockModule('../services/stripePaymentReconciliationService', () => ({ captureAndApply: applyObservation }));
const service = await import('../services/portal.service');
const invoice = (approved = false, id = 'invoice') => ({ id, organizationId: 'org', customerId: 'customer', invoiceNumber: 20001, storedCustomerId: 'customer', billingCustomerId: 'customer', status: 'billed', totalCents: 25000, currency: 'USD', invoiceVersion: 2, accountingApprovedAt: approved ? new Date() : null, accountingApprovedVersion: approved ? 2 : null });
const request = (body: Record<string, unknown> = {}) => ({ organizationId: 'org', user: { id: 'user' }, portalCustomerId: 'customer', portalCustomer: { id: 'customer', organizationId: 'org' }, portalAccess: { status: 'ACTIVE', userId: 'user', organizationId: 'org', customerId: 'customer', accessRole: 'BILLING' }, body } as any);
beforeEach(() => {
  invoiceRows = []; seenInvoices = []; paymentRows = []; attemptRows = []; batch = null; inTransaction = false; rowLocks.length = 0; writes.length = 0; predicates.length = 0;
  stripeRetrieve.mockReset().mockResolvedValue({ status: 'requires_payment_method', amount: 25000, client_secret: 'pi_fixture_secret_fixture', metadata: { organizationId: 'org', customerId: 'customer', invoiceId: 'invoice' } });
  stripeCreate.mockReset().mockImplementation(async (input: any) => ({ ...input, id: 'pi_fixture', status: 'requires_payment_method', client_secret: 'pi_fixture_secret_fixture' }));
  runtime.mockReset().mockResolvedValue({ ok: true, data: { connectedAccountId: 'acct_fixture' } });
  applyObservation.mockReset().mockImplementation(async () => {
    paymentRows = paymentRows.map(row => ({ ...row, status: 'succeeded' }));
    return { applied: true };
  });
});

test('release makes an unapproved draft visible on list/detail with its PDF and remaining balance', async () => {
  const released = { ...invoice(), status: 'draft', customerReleasedAt: new Date(), invoiceNumber: 20001 };
  invoiceRows.push(invoice());
  expect(await service.listPortalInvoices(request())).toEqual([]);
  invoiceRows.push(released);
  expect(await service.listPortalInvoices(request())).toMatchObject([{ id: 'invoice', pdfAvailable: true, amountDue: 250, paymentEligibility: { payable: true } }]);
  invoiceRows.push(released);
  expect(await service.getPortalInvoice(request(), 'invoice')).toMatchObject({ id: 'invoice', pdfAvailable: true });
  expect(predicates.some(p => p.params.includes('org') && p.params.includes('customer') && p.params.includes('invoice'))).toBe(true);
  invoiceRows.push(invoice());
  expect(await service.getPortalInvoice(request(), 'invoice')).toBeNull();
});

test.each(['pdf', 'files', 'payments'])('unreleased unapproved invoice is hidden at %s even with a known ID', async surface => {
  invoiceRows.push(invoice());
  const call = surface === 'pdf' ? service.getPortalInvoicePdf : surface === 'files' ? service.listPortalInvoiceFiles : service.listPortalInvoicePayments;
  expect(await call(request(), 'invoice')).toBeNull();
});

test('released draft exposes its canonical PDF file without changing invoice state', async () => {
  invoiceRows.push({ ...invoice(), status: 'draft', customerReleasedAt: new Date() });
  expect(await service.listPortalInvoiceFiles(request(), 'invoice')).toHaveLength(1);
  expect(writes).toEqual([]);
});

test('released unapproved guest invoice can open the same Stripe runtime', async () => {
  invoiceRows.push({ ...invoice(), customerReleasedAt: new Date() });
  const req = { guestPaymentScope: { organizationId: 'org', customerId: 'customer', invoiceId: 'invoice', userId: null } } as any;
  expect(await service.getPortalStripeRuntimeConfig(req, 'invoice')).toEqual({ connectedAccountId: 'acct_fixture' });
  expect(predicates.some(p => p.params.includes('org') && p.params.includes('customer') && p.params.includes('invoice'))).toBe(true);
});

test('mixed released-unapproved and approved invoices use one canonical grouped intent', async () => {
  invoiceRows.push({ ...invoice(false, 'a'), customerReleasedAt: new Date() }, invoice(true, 'b'));
  const result = await service.createPortalGroupedStripePaymentIntent(request({ invoiceIds: ['a', 'b'], idempotencyKey: 'release-fixture' }));
  expect(result).toMatchObject({ amount: 500, allocations: [{ invoiceId: 'a', amountCents: 25000 }, { invoiceId: 'b', amountCents: 25000 }] });
  expect(rowLocks).toEqual(['update']);
  expect(stripeCreate).toHaveBeenCalledTimes(1);
  expect(writes).not.toContain('invoices');
});

test('released unapproved invoice reuses existing intent and revalidates stale balances', async () => {
  const released = { ...invoice(), customerReleasedAt: new Date() };
  invoiceRows.push(released);
  paymentRows = [{ id: 'payment', status: 'pending', amountCents: 25000, stripePaymentIntentId: 'pi_fixture', metadata: { customerId: 'customer', stripeAccountId: 'acct_fixture' } }];
  expect(await service.createPortalStripePaymentIntent(request(), 'invoice')).toMatchObject({ paymentId: 'payment', amount: 250 });
  expect(stripeCreate).not.toHaveBeenCalled();
  invoiceRows.push({ ...released, totalCents: 20000 });
  await expect(service.validatePortalStripePayment(request({ paymentIntentId: 'pi_fixture' }), 'invoice')).rejects.toThrow('Payment context changed');
});

test('released-unapproved success delegates to canonical application then reloads paid state', async () => {
  const released = { ...invoice(), customerReleasedAt: new Date(), invoiceNumber: 20001 };
  invoiceRows.push(released, { ...released, status: 'paid' });
  paymentRows = [{ id: 'payment', invoiceId: 'invoice', status: 'pending', provider: 'stripe', amountCents: 25000, currency: 'USD', stripePaymentIntentId: 'pi_fixture', metadata: { customerId: 'customer', stripeAccountId: 'acct_fixture' } }];
  stripeRetrieve.mockResolvedValue({ id: 'pi_fixture', status: 'succeeded', amount_received: 25000, metadata: { organizationId: 'org', customerId: 'customer', invoiceId: 'invoice' } });
  const result = await service.confirmPortalStripePayment(request({ paymentIntentId: 'pi_fixture' }), 'invoice');
  expect(stripeRetrieve).toHaveBeenCalledWith('pi_fixture', {stripeAccount:'acct_fixture'});
  expect(applyObservation).toHaveBeenCalledWith(expect.objectContaining({ type:'payment_intent.succeeded', stripeAccountId:'acct_fixture', organizationId: 'org', invoiceId: 'invoice', paymentIntentId: 'pi_fixture', amountCents: 25000 }));
  expect(result).toMatchObject({ payment: { status: 'succeeded' }, invoice: { amountDue: 0, paymentStatusLabel: 'Paid' } });
  expect(writes).not.toContain('invoices');
});
test.each(['organization','invoice','customer','account','processing'])('confirmation does not apply a client-claimed success with %s mismatch or unconfirmed status', async variant => {
  const released = {...invoice(), customerReleasedAt:new Date()};
  invoiceRows.push(released,released);
  paymentRows = [{id:'payment', invoiceId:'invoice', provider:'stripe', status:'pending', amountCents:25000, currency:'USD', stripePaymentIntentId:'pi_fixture', metadata:{customerId:variant === 'customer' ? 'other' : 'customer', stripeAccountId:variant === 'account' ? 'other' : 'acct_fixture'}}];
  stripeRetrieve.mockResolvedValue({id:'pi_fixture',status:variant === 'processing' ? 'processing' : 'succeeded', amount_received:25000, currency:'usd', metadata:{organizationId:variant === 'organization' ? 'other' : 'org', invoiceId:variant === 'invoice' ? 'other' : 'invoice'}});
  const result = service.confirmPortalStripePayment(request({paymentIntentId:'pi_fixture',status:'succeeded',success:true}), 'invoice');
  if (variant === 'processing') await expect(result).resolves.toMatchObject({paymentStatus:'processing',payment:{status:'pending'}});
  else await expect(result).rejects.toThrow(['customer','account'].includes(variant) ? 'Payment billing context changed' : 'Not found');
  expect(stripeRetrieve).toHaveBeenCalledWith('pi_fixture',{stripeAccount:'acct_fixture'});
  expect(applyObservation).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});
test.each(['runtime', 'create', 'confirm', 'validate'])('stale portal client cannot bypass approval at %s', async entry => {
  invoiceRows.push(invoice());
  const req = request({ paymentIntentId: 'pi_fixture' });
  const call = entry === 'runtime' ? service.getPortalStripeRuntimeConfig : entry === 'create' ? service.createPortalStripePaymentIntent : entry === 'confirm' ? service.confirmPortalStripePayment : service.validatePortalStripePayment;
  await expect(call(req, 'invoice')).rejects.toThrow('Not released to customer');
  expect(runtime).not.toHaveBeenCalled(); expect(stripeCreate).not.toHaveBeenCalled(); expect(stripeRetrieve).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});
test('guest scope uses the same approval gate', async () => {
  invoiceRows.push(invoice());
  const req = { guestPaymentScope: { organizationId: 'org', customerId: 'customer', userId: null } } as any;
  await expect(service.createPortalStripePaymentIntent(req, 'invoice')).rejects.toThrow('Not released to customer');
  expect(stripeCreate).not.toHaveBeenCalled();
});
test('grouped checkout rejects one unapproved member before creating a batch or intent', async () => {
  invoiceRows.push(invoice(true, 'a'), invoice(false, 'b'));
  await expect(service.createPortalGroupedStripePaymentIntent(request({ invoiceIds: ['a', 'b'], idempotencyKey: 'fixture-key' }))).rejects.toThrow('Not released to customer');
  expect(writes).toEqual([]); expect(stripeCreate).not.toHaveBeenCalled();
});
test('all approved grouped invoices retain canonical allocations and create exactly one intent', async () => {
  invoiceRows.push(invoice(true, 'a'), invoice(true, 'b'));
  const result = await service.createPortalGroupedStripePaymentIntent(request({ invoiceIds: ['a', 'b'], idempotencyKey: 'fixture-key' }));
  expect(result).toMatchObject({ amount: 500, allocations: [{ invoiceId: 'a', amountCents: 25000 }, { invoiceId: 'b', amountCents: 25000 }] });
  expect(stripeCreate).toHaveBeenCalledTimes(1);
});

test('portal Order authorization cannot conceal stale stored Invoice ownership before checkout', async () => {
  invoiceRows.push({ ...invoice(true), storedCustomerId: 'old-customer' });
  await expect(service.createPortalGroupedStripePaymentIntent(request({ invoiceIds: ['invoice'], idempotencyKey: 'fixture-key' })))
    .rejects.toThrow('billing details need staff review');
  expect(stripeCreate).not.toHaveBeenCalled(); expect(writes).toEqual([]);
});

test('an old Customer batch cannot be reused by the current authorized Customer', async () => {
  invoiceRows.push(invoice(true));
  batch = { id: 'old-batch', status: 'pending', customerId: 'old-customer', amountCents: 25000,
    stripeAccountId: 'acct_fixture', currency: 'USD', providerEvidence: { allocations: [{ invoiceId: 'invoice', amountCents: 25000 }] } };
  await expect(service.createPortalGroupedStripePaymentIntent(request({ invoiceIds: ['invoice'], idempotencyKey: 'fixture-key' })))
    .rejects.toThrow('no longer matches');
  expect(stripeCreate).not.toHaveBeenCalled(); expect(stripeRetrieve).not.toHaveBeenCalled(); expect(writes).toEqual([]);
});
test('an approved invoice can reuse an incomplete intent; new approval is observed on requery', async () => {
  invoiceRows.push(invoice(), invoice(true));
  paymentRows = [{ id: 'payment', status: 'pending', amountCents: 25000, stripePaymentIntentId: 'pi_fixture', metadata: { customerId: 'customer', stripeAccountId: 'acct_fixture' } }];
  await expect(service.createPortalStripePaymentIntent(request(), 'invoice')).rejects.toThrow('Not released to customer');
  await expect(service.createPortalStripePaymentIntent(request(), 'invoice')).resolves.toMatchObject({ paymentId: 'payment', amount: 250 });
  expect(stripeCreate).not.toHaveBeenCalled();
});
test.each(['validate', 'confirm'])('open grouped checkout checks persisted members again at %s', async action => {
  invoiceRows.push(invoice(true, 'a'), invoice(false, 'b'));
  batch = { id: 'batch', status: 'pending', customerId: 'customer', amountCents: 50000, currency: 'USD', stripeAccountId: 'acct_fixture', providerEvidence: { allocations: [{ invoiceId: 'a', amountCents: 25000 }, { invoiceId: 'b', amountCents: 25000 }] } };
  const call = action === 'validate' ? service.validatePortalGroupedStripePayment : service.confirmPortalGroupedStripePayment;
  await expect(call(request({ paymentIntentId: 'pi_fixture' }))).rejects.toThrow('Not released to customer');
  expect(stripeRetrieve).not.toHaveBeenCalled();
});


test.each(['portal', 'guest'])('%s opening and reopening keeps checkout only in the attempt ledger', async channel => {
  const released = { ...invoice(), customerReleasedAt: new Date() };
  const req = channel === 'guest' ? { guestPaymentScope: { organizationId: 'org', customerId: 'customer', invoiceId: 'invoice', userId: null }, body: {} } as any : request();
  stripeCreate.mockImplementation(async (input: any) => ({ ...input, id: 'pi_fixture', status: 'requires_payment_method', client_secret: 'pi_fixture_secret_fixture', amount_received: 0 }));
  invoiceRows.push(released);
  const opened = await service.createPortalStripePaymentIntent(req, 'invoice');
  expect(opened).toMatchObject({ paymentId: null, paymentAttemptId: attemptRows[0].id, amount: 250 });
  expect(writes).not.toContain('payments'); expect(paymentRows).toEqual([]);
  const intent = await stripeCreate.mock.results[0].value;
  stripeRetrieve.mockResolvedValue(intent);
  invoiceRows.push(released);
  await expect(service.validatePortalStripePayment({ ...req, body: { paymentIntentId: 'pi_fixture' } }, 'invoice')).resolves.toEqual({ eligible: true });
  invoiceRows.push(released);
  await service.createPortalStripePaymentIntent(req, 'invoice');
  expect(stripeCreate).toHaveBeenCalledTimes(1); expect(stripeRetrieve).toHaveBeenCalledTimes(2);
  expect(stripeRetrieve).toHaveBeenNthCalledWith(1, 'pi_fixture', { stripeAccount: 'acct_fixture' });
  expect(stripeRetrieve).toHaveBeenNthCalledWith(2, 'pi_fixture', { stripeAccount: 'acct_fixture' });
  expect(attemptRows).toHaveLength(1); expect(writes).not.toContain('payments');
});
