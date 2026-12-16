import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { and, eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { accountingSyncJobs, customers, globalVariables, invoices, oauthConnections, organizations, payments, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { inspectQBImport, importQBInvoicesByIds } from '../quickbooksService';
import { registerQuickBooksRoutes } from '../routes/quickbooks.routes';
import { registerMvpInvoicingRoutes } from '../routes/mvpInvoicing.routes';
import { registerAccountsReceivableReportRoutes } from '../routes/accountsReceivableReport.routes';
import { registerCustomerRelationsRoutes } from '../routes/customerRelations.routes';
import { registerCustomerRoutes } from '../routes/customers.routes';
import { getCustomerStatement } from '../services/customerStatement.service';
import { getAccountsReceivableReport } from '../services/accountsReceivableReport';
import { encryptQuickBooksToken } from '../services/quickbooksCredentialManager';

const org = randomUUID(), user = randomUUID(), customer = randomUUID();
const historyCustomer = randomUUID(), otherHistoryCustomer = randomUUID();
const realm = 'invoice-migration-fixture';
const app = express();
const prefix = '/api/integrations/quickbooks';
const sourceInvoice = (Id: string, DocNumber: string, TotalAmt = 393.25, Balance = TotalAmt) => ({
  Id, DocNumber, TotalAmt, Balance, TxnDate: '2026-12-01', DueDate: '2026-12-06',
  CustomerRef: { value: 'customer-fixture' }, TxnTaxDetail: { TotalTax: 0 }, CurrencyRef: { value: 'USD' },
});
const primary = sourceInvoice('17186', '13214');
const partial = { ...sourceInvoice('17187', '13215', 1000, 393.25),
  LinkedTxn: [{ TxnType: 'Payment', TxnId: '900' }, { TxnType: 'ChargeCredit', TxnId: '901' }] };
const closed = sourceInvoice('17188', '13216', 200, 0);
const collision = sourceInvoice('17189', '13217');
const staged = sourceInvoice('17190', '13218', 75);
const conflicts = sourceInvoice('17191', '13219', 90);
const linkedNative = sourceInvoice('17192', '13220', 30);
const changed = sourceInvoice('17193', '13221', 100);
const otherCompany = sourceInvoice('17194', '13222', 10);
const browserBalanceChange = sourceInvoice('17195', '13223', 88);
const historyClosed = {
  ...sourceInvoice('26599', '16248', 4944, 0),
  CustomerRef: { value: 'customer-history-fixture' },
  CustomField: [{ Name: 'PO Number', StringValue: '2171 - Sample logo' }],
};
const sources = [primary, partial, closed, collision, staged, conflicts, linkedNative, changed, otherCompany, browserBalanceChange, historyClosed];
let browserBalanceReads = 0;
const saved = (id: string) => db.select().from(invoices)
  .where(and(eq(invoices.organizationId, org), eq(invoices.qbInvoiceId, id)));
const selection = (id: string, classification: 'open_ar' | 'historical' = 'open_ar') => ({
  invoices: [{ qbId: id, classification }], mode: 'suggested',
});
const inspect = async (input: ReturnType<typeof selection>) => {
  const response = await request(app).post(prefix + '/import/inspection').send(input).expect(200);
  return { input, reviewJobId: response.body.jobId, reviewDigest: response.body.data.digest, review: response.body.data };
};
const post = (review: Awaited<ReturnType<typeof inspect>>) => request(app).post(prefix + '/import/invoices')
  .send({ ...review.input, reviewJobId: review.reviewJobId, reviewDigest: review.reviewDigest });
const poll = (reviewId: string) => request(app).get(prefix + '/jobs/' + reviewId + '/submission').query({ view: 'browser', by: 'review' });

beforeAll(async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env, QB_TOKEN_ENCRYPTION_KEY: 'offline-invoice-migration-fixture', QUICKBOOKS_CLIENT_ID: 'fixture-client',
    QUICKBOOKS_CLIENT_SECRET: 'fixture-secret', QUICKBOOKS_REDIRECT_URI: 'https://fixture.invalid/qb/callback', QUICKBOOKS_ENVIRONMENT: 'sandbox',
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const requestUrl = new URL(String(url));
    expect(init?.method).toBe('GET');
    expect(requestUrl.pathname).toBe('/v3/company/' + realm + '/query');
    const query = requestUrl.searchParams.get('query') ?? '';
    const ids = query.match(/WHERE Id IN \(([^)]+)\)/)?.[1].match(/\d+/g);
    if (ids?.includes(browserBalanceChange.Id) && ++browserBalanceReads === 2) browserBalanceChange.Balance = 77;
    const result = sources.filter(invoice => {
      if (ids) return ids.includes(invoice.Id);
      if (query.includes("Balance > '0'")) return invoice.Balance > 0;
      if (query.includes("Balance <= '0'")) return invoice.Balance <= 0;
      return true;
    });
    return Response.json({ QueryResponse: { Invoice: result } });
  });
  await db.insert(organizations).values({ id: org, name: 'Migration fixture', slug: org, settings: { timezone: 'America/Indiana/Indianapolis' } });
  await db.insert(users).values({ id: user, role: 'admin', accountType: 'INTERNAL_USER' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'admin', isActive: true });
  await db.insert(customers).values({ id: customer, organizationId: org, companyName: 'Fixture Customer', externalAccountingId: 'customer-fixture' });
  await db.insert(oauthConnections).values({ organizationId: org, provider: 'quickbooks', companyId: realm,
    accessToken: encryptQuickBooksToken('fixture-access'), refreshToken: encryptQuickBooksToken('fixture-refresh'),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000) });
  await db.insert(globalVariables).values({ organizationId: org, name: 'next_invoice_number', value: '20211', category: 'numbering' });
  app.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER', role: 'admin' }, orgRole: 'admin', organizationId: org });
    next();
  };
  const guards = { isAuthenticated: auth, tenantContext: pass, isAdminOrOwner: pass, isAdmin: pass, requireOrgOwnerAdmin: pass };
  registerQuickBooksRoutes(app, guards);
  await registerMvpInvoicingRoutes(app, guards);
  registerAccountsReceivableReportRoutes(app, guards);
  registerCustomerRoutes(app, guards);
  registerCustomerRelationsRoutes(app, guards);
});

afterAll(async () => { jest.restoreAllMocks(); await pool.end(); });

test('posts #13214 for $393.25 through Settings and reads back the same invoice, customer balance, aging and statement', async () => {
  const before = await request(app).get('/api/customers/' + customer + '/transactions').expect(200);
  expect(before.body.summary.openBalance).toBe('0.00');
  const review = await inspect(selection(primary.Id));
  expect(review.review).toMatchObject({ netArCents: 39325, rows: [{
    doc: '13214', numbering: '13214', customerName: 'Fixture Customer', total: 393.25, balance: 393.25, amountDueCents: 39325, action: 'post',
  }] });
  if (process.env.QB_AR_BROWSER_VALIDATION === '1') {
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable fixture listener missing');
      const child = spawn(process.execPath, ['e2e/local-workspace-page-width/verify-quickbooks-open-ar.mjs', String(address.port), org, user], {
        cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let log = '';
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
      expect(await saved(browserBalanceChange.Id)).toHaveLength(0);
    } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
  } else {
    await post(review).expect(200);
    await post(review).expect(200);
    expect((await poll(review.reviewJobId).expect(200)).body.data).toMatchObject({ created: 1, importedOpenAr: 1, netArCents: 39325 });
  }

  const rows = await saved(primary.Id);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ displayNumber: '13214', invoiceNumber: 13214, balanceDue: '393.25', total: '393.25',
    historicalArState: 'historical_open_ar_reconciled', historicalArApprovedByUserId: user,
    historicalArApprovalEvidence: { sourceCompanyId: realm, sourceInvoiceId: '17186', remainingCents: 39325, originalCents: 39325 } });
  const detail = await request(app).get('/api/invoices/' + rows[0].id).expect(200);
  expect(detail.body.data.invoice).toMatchObject({ displayNumber: '13214', displayRemainingCents: 39325 });
  const transactions = await request(app).get('/api/customers/' + customer + '/transactions').expect(200);
  expect(transactions.body.summary.openBalance).toBe('393.25');
  const ar = await getAccountsReceivableReport({ organizationId: org, filters: { customerId: customer }, now: new Date('2026-12-11T17:00:00Z') });
  expect(ar.summary.totalOutstandingCents).toBe(39325);
  expect(ar.rows).toMatchObject([{ invoiceNumber: '13214', issueDate: '2026-12-01', dueDate: '2026-12-06', daysPastDue: 5, remainingCents: 39325 }]);
  expect((await request(app).get('/api/customers/' + customer + '/statement').expect(200)).body.summary.outstandingBalance).toBe('393.25');
  expect((await getCustomerStatement({ organizationId: org, customerId: customer })).openItems)
    .toMatchObject([{ invoiceNumber: '13214', remainingCents: 39325 }]);
  const again = await inspect(selection(primary.Id));
  expect(again.review).toMatchObject({ netArCents: 0, rows: [{ action: 'skip' }] });
  await post(again).expect(200);
  expect((await saved(primary.Id))).toHaveLength(1);
  expect((await request(app).get('/api/customers/' + customer + '/transactions').expect(200)).body.summary.openBalance).toBe('393.25');
  expect(await db.select().from(payments).where(eq(payments.organizationId, org))).toHaveLength(0);
  const jobs = await db.select().from(accountingSyncJobs).where(eq(accountingSyncJobs.organizationId, org));
  expect(jobs.every(job => job.direction === 'pull')).toBe(true);
  expect((await db.select().from(globalVariables).where(and(eq(globalVariables.organizationId, org), eq(globalVariables.name, 'next_invoice_number'))))[0].value).toBe('20211');
}, 150_000);

test('keeps the original face value, carries only the balance, and keeps source settlement separate from PH payments', async () => {
  const review = await inspect(selection(partial.Id));
  expect(review.review).toMatchObject({ netArCents: 39325, rows: [{ total: 1000, amountDueCents: 39325 }] });
  await post(review).expect(200);
  const [invoice] = await saved(partial.Id);
  expect(invoice).toMatchObject({ total: '1000.00', balanceDue: '393.25', amountPaid: '0.00',
    historicalArApprovalEvidence: { settledInSourceCents: 60675, linkedTransactions: [{ id: '900', type: 'Payment' }, { id: '901', type: 'ChargeCredit' }] } });
  const detail = await request(app).get('/api/invoices/' + invoice.id).expect(200);
  expect(detail.body.data.invoice).toMatchObject({ displayPaidCents: 0, displayRemainingCents: 39325, sourceSettlementCents: 60675 });
  expect((await db.select().from(payments).where(eq(payments.invoiceId, invoice.id)))).toHaveLength(0);
});

test('imports paid history at zero and identifies a number collision before posting', async () => {
  const historical = await inspect(selection(closed.Id, 'historical'));
  expect(historical.review).toMatchObject({ netArCents: 0, rows: [{ amountDueCents: 0, action: 'historical' }] });
  await post(historical).expect(200);
  expect((await saved(closed.Id))[0]).toMatchObject({ displayNumber: '13216', balanceDue: '0.00', historicalArState: 'historical_closed' });
  await db.insert(invoices).values({ organizationId: org, createdByUserId: user, customerId: customer, invoiceNumber: 13217, displayNumber: 'INV-13217' });
  const blocked = await inspect(selection(collision.Id));
  expect(blocked.review).toMatchObject({ netArCents: 0, rows: [{ action: 'skip', warnings: [expect.stringContaining('number collision')] }] });
  await post(blocked).expect(200);
  expect(await saved(collision.Id)).toHaveLength(0);
});

async function stage(invoice: typeof primary, evidence: Record<string, unknown> | null = null) {
  return (await db.insert(invoices).values({ organizationId: org, createdByUserId: user, customerId: customer,
    invoiceNumber: Number(invoice.DocNumber) + 10000, displayNumber: 'INV-' + (Number(invoice.DocNumber) + 10000),
    status: 'billed', importSource: 'quickbooks', qbInvoiceId: invoice.Id, externalAccountingId: invoice.Id, qbDocNumber: invoice.DocNumber,
    issueDate: new Date(invoice.TxnDate), dueDate: new Date(invoice.DueDate), total: invoice.TotalAmt.toFixed(2), tax: '0.00',
    balanceDue: '0.00', qbImportBalanceDue: invoice.Balance.toFixed(2), historicalArState: 'historical_review_required',
    historicalArApprovalEvidence: evidence, amountPaid: '0.00', importedAt: new Date(),
  }).returning())[0];
}

test('shows a confirmed closed QuickBooks import in the correct staff Customer Details history', async () => {
  const outsideOrg = randomUUID(), outsideCustomer = randomUUID();
  await db.insert(organizations).values({ id: outsideOrg, name: 'Separate fixture tenant', slug: outsideOrg });
  await db.insert(customers).values([
    { id: historyCustomer, organizationId: org, companyName: 'Customer History Fixture', externalAccountingId: 'customer-history-fixture' },
    { id: otherHistoryCustomer, organizationId: org, companyName: 'Second Fixture Customer' },
    { id: outsideCustomer, organizationId: outsideOrg, companyName: 'Other Tenant Customer' },
  ]);
  const receivable = (ordinal: number) => ({
    organizationId: org, createdByUserId: user, customerId: historyCustomer, invoiceNumber: 23000 + ordinal,
    issueDate: new Date(`2026-12-${10 + ordinal}T12:00:00Z`), status: 'billed' as const,
    total: '50.00', totalCents: 5000, balanceDue: '50.00',
  });
  await db.insert(invoices).values([
    ...Array.from({ length: 10 }, (_, index) => receivable(index)),
    { ...receivable(10), customerId: otherHistoryCustomer },
    { ...receivable(11), organizationId: outsideOrg, customerId: outsideCustomer },
  ]);

  const historyList = (options: Record<string, unknown> = {}) => request(app).get('/api/invoices').query({
    customerId: historyCustomer, includePaidHistorical: '1', includeSummary: '1',
    sortBy: 'issueDate', sortDir: 'desc', ...options,
  });
  const transactions = () => request(app).get('/api/customers/' + historyCustomer + '/transactions').expect(200);
  const before = (await transactions()).body.summary.openBalance;
  expect((await historyList().expect(200)).body.pagination.totalCount).toBe(10);
  if (process.env.QB_CUSTOMER_HISTORY_BROWSER_VALIDATION === '1') {
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable customer history listener missing');
      const child = spawn(process.execPath, [
        'e2e/local-workspace-page-width/verify-quickbooks-open-ar.mjs', String(address.port), org, user,
        'customer-history', historyCustomer, otherHistoryCustomer,
      ], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
    } finally {
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }
  } else {
    await post(await inspect(selection(historyClosed.Id, 'historical'))).expect(200);
  }

  const [imported] = await saved(historyClosed.Id);
  expect(imported).toMatchObject({
    customerId: historyCustomer, displayNumber: '16248', total: '4944.00', balanceDue: '0.00',
    customerPoNumber: '2171 - Sample logo', orderId: null, historicalArState: 'historical_closed',
  });
  expect((await transactions()).body.summary.openBalance).toBe(before);
  expect((await historyList({ includePaidHistorical: undefined }).expect(200)).body.pagination.totalCount).toBe(10);

  const lastPage = await historyList({ page: 3, pageSize: 5 }).expect(200);
  expect(lastPage.body.pagination).toMatchObject({ totalCount: 11, totalPages: 3, page: 3 });
  expect(lastPage.body.data).toMatchObject([{ id: imported.id, displayStatus: 'Paid Historical', displayRemainingCents: 0 }]);
  expect((await historyList({ status: 'paid' }).expect(200)).body.data.map((row: { id: string }) => row.id)).toEqual([imported.id]);
  expect((await historyList({ status: 'unpaid' }).expect(200)).body.pagination.totalCount).toBe(10);
  expect((await historyList({ customerId: otherHistoryCustomer }).expect(200)).body.pagination.totalCount).toBe(1);
  expect((await historyList({ customerId: outsideCustomer }).expect(200)).body.pagination.totalCount).toBe(0);
  expect(await db.select({ id: payments.id }).from(payments).where(eq(payments.invoiceId, imported.id))).toEqual([]);
}, 120_000);

test('offers zero-balance staged imports, activates one in place, and excludes native, wrong-company and locally paid invoices', async () => {
  const legacy = await stage(staged);
  const paymentConflict = await stage(conflicts);
  await stage(otherCompany, { sourceCompanyId: 'different-company' });
  await db.insert(invoices).values({ organizationId: org, createdByUserId: user, customerId: customer,
    invoiceNumber: 13220, qbInvoiceId: linkedNative.Id, balanceDue: '30.00', total: '30.00' });
  await db.insert(payments).values({ organizationId: org, invoiceId: paymentConflict.id, provider: 'manual', method: 'check',
    status: 'succeeded', amount: '20.00', amountCents: 2000, paidAt: new Date() });
  const preview = await request(app).get(prefix + '/import-preview/invoices').query({ scope: 'open_ar' }).expect(200);
  expect(preview.body.data.rows).toContainEqual(expect.objectContaining({ qbInvoiceId: staged.Id, stagedForArReview: true, localInvoiceId: legacy.id }));
  expect(preview.body.data.rows).not.toContainEqual(expect.objectContaining({ qbInvoiceId: linkedNative.Id }));
  const review = await inspect(selection(staged.Id));
  expect(review.review).toMatchObject({ netArCents: 7500, rows: [{ action: 'activate', numbering: '13218' }] });
  await post(review).expect(200);
  expect((await saved(staged.Id))).toMatchObject([{ id: legacy.id, displayNumber: '13218', balanceDue: '75.00' }]);
  for (const [item, warning] of [[conflicts, 'payment or credit activity'], [linkedNative, 'native PH invoice'], [otherCompany, 'different QuickBooks company']] as const) {
    const blocked = await inspect(selection(item.Id));
    expect(blocked.review).toMatchObject({ netArCents: 0, rows: [{ action: 'skip', warnings: [expect.stringContaining(warning)] }] });
    await post(blocked).expect(200);
  }
  expect((await saved(conflicts.Id))[0]).toMatchObject({ id: paymentConflict.id, balanceDue: '0.00' });
  expect((await db.select().from(payments).where(eq(payments.invoiceId, paymentConflict.id)))[0].amountCents).toBe(2000);
});

test('amount changes require a fresh reviewed posting and a completion failure rolls it back', async () => {
  const prior = await inspect(selection(changed.Id));
  changed.Balance = 81.25;
  const stale = await post(prior);
  expect([200, 202, 409]).toContain(stale.status);
  expect((await poll(prior.reviewJobId).expect(409)).body.state).toBe('stale');
  expect(await saved(changed.Id)).toHaveLength(0);
  const fresh = await inspect(selection(changed.Id));
  expect(fresh.review).toMatchObject({ netArCents: 8125, rows: [{ total: 100, balance: 81.25, amountDueCents: 8125 }] });
  const selected = { organizationId: org, user, ids: [changed.Id], mode: 'open_ar' as const, modes: {} };
  const read = async () => ({ companyId: realm, invoices: [changed] });
  const checked = await inspectQBImport(selected, read);
  await expect(importQBInvoicesByIds(org, selected.ids, selected.mode, user, {}, checked.digest, async () => {
    throw new Error('receipt failed');
  }, read)).rejects.toThrow('receipt failed');
  expect(await saved(changed.Id)).toHaveLength(0);
  const competing = await inspect(selection(changed.Id));
  await Promise.all([post(fresh), post(competing)]);
  expect(await saved(changed.Id)).toMatchObject([{ balanceDue: '81.25' }]);
});
