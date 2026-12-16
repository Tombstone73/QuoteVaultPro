import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { and, eq, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { accountingSyncJobs, customers, invoiceEmailDeliveryJobs, invoices, oauthConnections, organizations, productionJobs, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { registerQuickBooksRoutes } from '../routes/quickbooks.routes';
import { encryptQuickBooksToken } from '../services/quickbooksCredentialManager';
import { changeHistoryImport, getHistoryImport, resumeHistoryAfterReconnect, startHistoryImport, stepHistoryImport } from '../services/quickBooksHistoryImport';
import { getAccountsReceivableReport } from '../services/accountsReceivableReport';

const prefix = '/api/integrations/quickbooks';
const fixtureUser = randomUUID();
const wake = () => {};
let company = 70000;
const makeInvoice = (n: number, fields = {}) => ({
  Id: String(n), DocNumber: String(n), TxnDate: '2025-01-02', DueDate: '2025-02-02',
  Balance: 0, TotalAmt: 30.25, CurrencyRef: { value: 'USD' },
  CustomerRef: { value: 'history-customer' }, Line: [{ DetailType: 'SalesItemLineDetail', Description: 'History fixture',
    Amount: 30.25, SalesItemLineDetail: { Qty: 1, UnitPrice: 30.25 } }],
  MetaData: { CreateTime: '2025-01-02T13:00:00Z' }, ...fields,
});

async function tenant() {
  const organizationId = randomUUID(), customerId = randomUUID(), realm = String(company++);
  await db.insert(organizations).values({ id: organizationId, name: 'QB history fixture', slug: organizationId, settings: {} });
  await db.insert(userOrganizations).values({ organizationId, userId: fixtureUser, role: 'admin', isActive: true });
  await db.insert(customers).values({ id: customerId, organizationId, companyName: 'History customer', externalAccountingId: 'history-customer' });
  await db.insert(oauthConnections).values({ companyId: realm, organizationId, provider: 'quickbooks',
    accessToken: encryptQuickBooksToken('fixture-access'), refreshToken: encryptQuickBooksToken('fixture-refresh'),
    expiresAt: new Date(Date.now() + 86_400_000) });
  return { actor: { organizationId, userId: fixtureUser, organizationRole: 'admin', permissions: [] }, realm, customerId };
}

beforeAll(async () => {
  jest.replaceProperty(process, 'env', { ...process.env, SESSION_SECRET: 'qb-history-fixture-sealing',
    QB_TOKEN_ENCRYPTION_KEY: 'offline-fixture', QUICKBOOKS_CLIENT_ID: 'fixture',
    QUICKBOOKS_CLIENT_SECRET: 'fixture', QUICKBOOKS_REDIRECT_URI: 'https://fixture.invalid/qb/callback', QUICKBOOKS_ENVIRONMENT: 'sandbox' });
  await db.insert(users).values({ id: fixtureUser, role: 'admin', accountType: 'INTERNAL_USER' });
});
afterAll(async () => { jest.restoreAllMocks(); await pool.end(); });

test('fences expired claims and lost acknowledgements, and restarts a changed census before any write', async () => {
  const { actor, realm } = await tenant();
  const other = await tenant();
  const requestId = randomUUID();
  const run = await startHistoryImport(actor, requestId, realm, wake);
  expect((await startHistoryImport(actor, randomUUID(), realm, wake)).id).toBe(run.id);
  expect(await getHistoryImport(other.actor, run.id)).toBeNull();
  const status = async () => (await getHistoryImport(actor, run.id))!.run;
  let now = Date.now() + 10_000;
  const clock = () => new Date(now);
  const originals = [makeInvoice(1), makeInvoice(2), makeInvoice(3, { Balance: 5 }), makeInvoice(4, { PrivateNote: 'Voided', TotalAmt: 0 }),
    makeInvoice(5, { CustomerRef: { value: 'missing' } }), makeInvoice(6), makeInvoice(7, { DocNumber: '6' })];
  const read: Parameters<typeof stepHistoryImport>[1] = async (org, companyId, input) => {
    expect([org, companyId]).toEqual([actor.organizationId, realm]);
    if ('ids' in input) return { count: 0, invoices: originals.filter(row => input.ids.includes(row.Id)) };
    return { count: originals.length, invoices: input.start ? originals : [] };
  };
  const step = async (override = read) => { now += 2000; await stepHistoryImport(run.id, override, clock); };
  await step();
  await step(async () => ({ count: 0, invoices: originals.slice(1) }));
  expect(await status()).toMatchObject({ phase: 'scan', pausedReason: 'source_changed', processed: 0 });
  await changeHistoryImport(actor, run.id, false, wake);
  await step();
  await step();
  await step();
  expect(await status()).toMatchObject({ phase: 'import', scanned: 7 });
  await step(async () => { throw Object.assign(new Error('mock throttle'), { statusCode: 429, retryAfter: '120' }); });
  expect(await status()).toMatchObject({ attempts: 1, processed: 0 });
  expect(new Date((await status()).nextAttemptAt).valueOf() - now).toBe(120_000);
  now += 120_001;

  let release!: () => void;
  let entered!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const lostWorker = step(async (...args) => { entered(); await pending; return read(...args); });
  await started;
  originals[1].Balance = 9;
  await step(async () => { throw new Error('an unexpired lease must prevent this read'); });
  expect(await status()).toMatchObject({ processed: 0 });
  now += 181_000;
  await step();
  release();
  await lostWorker;
  expect(await status()).toMatchObject({ phase: 'complete', processed: 7, imported: 1, openAr: 1, excluded: 1, exceptions: 4 });
  expect((await startHistoryImport(actor, requestId, realm, wake)).id).toBe(run.id);
  const result = (await getHistoryImport(actor, run.id))!;
  expect(result.exceptions.map(item => item.source_id)).toEqual(['2', '5', '6', '7']);
  expect(result.exceptions[0].reason).toMatch(/changed after the scan/);
  const saved = await db.select().from(invoices).where(eq(invoices.organizationId, actor.organizationId));
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ qbInvoiceId: '1', status: 'paid', balanceDue: '0.00', total: '30.25', historicalArState: 'historical_closed' });
});

test('requires the original company and current admin authority when resuming', async () => {
  const { actor, realm } = await tenant();
  const run = await startHistoryImport(actor, randomUUID(), realm, wake);
  let time = Date.now() + 5000;
  const clock = () => new Date(time += 2000);
  const read = jest.fn<NonNullable<Parameters<typeof stepHistoryImport>[1]>>().mockResolvedValue({ count: 0, invoices: [] });
  await db.update(oauthConnections).set({ companyId: '999' }).where(eq(oauthConnections.organizationId, actor.organizationId));
  await stepHistoryImport(run.id, read, clock);
  expect(read).not.toHaveBeenCalled();
  expect((await getHistoryImport(actor, run.id))?.run.pausedReason).toBe('company');
  await expect(changeHistoryImport(actor, run.id, false, wake)).rejects.toThrow('Reconnect the original QuickBooks company');
  await db.update(oauthConnections).set({ companyId: realm }).where(eq(oauthConnections.organizationId, actor.organizationId));
  await resumeHistoryAfterReconnect(actor.organizationId, realm, wake);
  await db.update(userOrganizations).set({ isActive: false }).where(eq(userOrganizations.organizationId, actor.organizationId));
  await stepHistoryImport(run.id, read, clock);
  expect(read).not.toHaveBeenCalled();
  await expect(getHistoryImport(actor, run.id)).rejects.toThrow('QuickBooks administration permission required');
  await db.update(userOrganizations).set({ isActive: true }).where(eq(userOrganizations.organizationId, actor.organizationId));
  expect((await getHistoryImport(actor, run.id))?.run.pausedReason).toBe('authority');
  await changeHistoryImport(actor, run.id, false, wake);
  await stepHistoryImport(run.id, read, clock);
  await stepHistoryImport(run.id, read, clock);
  expect((await getHistoryImport(actor, run.id))?.run).toMatchObject({ phase: 'complete', sourceCount: 0, imported: 0 });
});

test('normal Settings authorizes once, closes and reopens with the completed progress, and skips the sample', async () => {
  const { actor, realm, customerId } = await tenant();
  const app = express();
  app.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: fixtureUser, accountType: 'INTERNAL_USER', role: 'admin' },
      orgRole: 'admin', organizationId: actor.organizationId });
    next();
  };
  registerQuickBooksRoutes(app, { isAuthenticated: auth, tenantContext: pass, isAdminOrOwner: pass });
  const sample = makeInvoice(90001);
  const source = [sample, makeInvoice(90002), makeInvoice(90003, { Balance: 8 }),
    makeInvoice(90004, { CustomerRef: { value: 'unmapped' } })];
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init?.method).toBe('GET');
    const requestUrl = new URL(String(url));
    expect(requestUrl.pathname).toBe('/v3/company/' + realm + '/query');
    const query = requestUrl.searchParams.get('query') ?? '';
    if (query.includes('COUNT(*)')) return Response.json({ QueryResponse: { totalCount: source.length } });
    const ids = query.match(/WHERE Id IN \(([^)]+)\)/)?.[1].match(/\d+/g);
    const invoiceRows = ids ? source.filter(row => ids.includes(row.Id))
      : query.includes("Balance <= '0'") ? source.filter(row => row.Balance === 0) : source;
    return Response.json({ QueryResponse: { Invoice: invoiceRows } });
  });
  try {
    if (process.env.QB_HISTORY_BROWSER_VALIDATION === '1') {
      const listener = app.listen(0, '127.0.0.1');
      try {
        await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
        const address = listener.address();
        if (!address || typeof address === 'string') throw new Error('Disposable listener missing');
        const child = spawn(process.execPath, ['e2e/local-workspace-page-width/verify-quickbooks-open-ar.mjs',
          String(address.port), actor.organizationId, fixtureUser, 'unattended'], {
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
      } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
    } else {
      const samples = { invoices: [{ qbId: sample.Id, classification: 'historical' }], mode: 'suggested' };
      const inspect = await request(app).post(prefix + '/import/inspection').send(samples).expect(200);
      await request(app).post(prefix + '/import/invoices').send({ ...samples, reviewJobId: inspect.body.jobId, reviewDigest: inspect.body.data.digest }).expect(200);
      const authorization = { companyId: realm, requestId: randomUUID(), confirm: true };
      const accepted = await request(app).post(prefix + '/history-import').send(authorization).expect(200);
      const replay = await request(app).post(prefix + '/history-import').send(authorization).expect(200);
      expect(replay.body.id).toBe(accepted.body.id);
      for (let attempt = 0; attempt < 100; attempt++) {
        const page = await request(app).get(prefix + '/history-import').expect(200);
        if (page.body.run.phase === 'complete') break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
    const response = await request(app).get(prefix + '/history-import').expect(200);
    expect(response.body.run).toMatchObject({ phase: 'complete', sourceCount: 4, processed: 4, imported: 1,
      alreadyLinked: 1, openAr: 1, excluded: 0, exceptions: 1, importedFaceCents: 3025 });
    expect(response.body.exceptions).toMatchObject([{ source_id: '90004', reason: expect.stringContaining('Match this QuickBooks customer') }]);
    const saved = await db.select().from(invoices).where(eq(invoices.organizationId, actor.organizationId));
    expect(saved.map(row => row.qbInvoiceId).sort()).toEqual(['90001', '90002']);
    expect(saved.every(row => row.customerId === customerId && row.balanceDue === '0.00' && row.qbSyncStatus === 'synced')).toBe(true);
    const ar = await getAccountsReceivableReport({ organizationId: actor.organizationId, filters: { customerId } });
    expect(ar.summary.totalOutstandingCents).toBe(0);
    expect(await db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.organizationId, actor.organizationId))).toHaveLength(0);
    expect(await db.select().from(productionJobs).where(eq(productionJobs.organizationId, actor.organizationId))).toHaveLength(0);
    const outbound = await db.select().from(accountingSyncJobs).where(and(eq(accountingSyncJobs.organizationId, actor.organizationId), eq(accountingSyncJobs.direction, 'push')));
    expect(outbound).toHaveLength(0);
  } finally { fetchMock.mockRestore(); }
}, 120_000);

const benchmark = process.env.QB_HISTORY_BENCHMARK === '1' ? test : test.skip;
benchmark('100,000 invoices go through the durable census, provider batching and canonical writer with bounded memory', async () => {
  const { actor, realm } = await tenant();
  const total = 100_000;
  const fixture = (n: number) => makeInvoice(n + 100_000, n % 100 === 0 ? {} : n % 10 === 0
    ? { Balance: 10 } : { CustomerRef: { value: 'unmapped' } });
  const run = await startHistoryImport(actor, randomUUID(), realm, wake);
  let now = Date.now() + 2000, calls = 0, maxSourceRows = 0;
  const beginning = process.memoryUsage();
  let peakHeap = beginning.heapUsed, peakRss = beginning.rss;
  const started = performance.now();
  for (let i = 0; i < 2202; i++) {
    await stepHistoryImport(run.id, async (_org, _company, input) => {
      calls++;
      const rows = 'ids' in input ? input.ids.map(id => fixture(Number(id) - 100_000))
        : input.start ? Array.from({ length: Math.min(input.count, total - input.start + 1) }, (_, j) => fixture(input.start! - 1 + j))
        : [];
      maxSourceRows = Math.max(maxSourceRows, rows.length);
      return { invoices: rows, count: total };
    }, () => new Date(now));
    now += 2000;
    const memory = process.memoryUsage();
    peakHeap = Math.max(peakHeap, memory.heapUsed);
    peakRss = Math.max(peakRss, memory.rss);
  }
  const result = (await getHistoryImport(actor, run.id))!;
  expect(result.run).toMatchObject({ phase: 'complete', scanned: total, processed: total, imported: 1000,
    openAr: 9000, exceptions: 90_000, importedFaceCents: 3_025_000 });
  expect(calls).toBe(2202);
  expect(maxSourceRows).toBe(500);
  expect(result.exceptions).toHaveLength(50);
  expect(result.nextAfter).toBeTruthy();
  const { rows: [saved] } = await db.execute<{ count: number; balance: string }>(sql`
    SELECT count(*)::int AS count, sum(balance_due)::text AS balance FROM invoices WHERE organization_id=${actor.organizationId}
  `);
  expect(saved).toEqual({ count: 1000, balance: '0.00' });
  console.info('QB history benchmark', { calls, maxSourceRows, elapsedMs: Math.round(performance.now() - started),
    heapStartMiB: Math.round(beginning.heapUsed / 2 ** 20), heapPeakMiB: Math.round(peakHeap / 2 ** 20),
    rssStartMiB: Math.round(beginning.rss / 2 ** 20), rssPeakMiB: Math.round(peakRss / 2 ** 20) });
}, 600_000);
