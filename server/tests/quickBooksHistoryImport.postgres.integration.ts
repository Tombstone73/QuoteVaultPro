import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { and, eq, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { accountingSyncJobs, auditLogs, customerContactLinks, customerContacts, customers, externalIdentityMappings, payments, invoiceEmailDeliveryJobs, invoices, oauthConnections, organizations, productionJobs, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { registerQuickBooksRoutes } from '../routes/quickbooks.routes';
import { registerMvpInvoicingRoutes } from '../routes/mvpInvoicing.routes';
import { registerCustomerRoutes } from '../routes/customers.routes';
import { registerCustomerRelationsRoutes } from '../routes/customerRelations.routes';
import { encryptQuickBooksToken } from '../services/quickbooksCredentialManager';
import { changeHistoryImport, getHistoryImport, resumeHistoryAfterReconnect, startHistoryImport, stepHistoryImport } from '../services/quickBooksHistoryImport';
import { getAccountsReceivableReport } from '../services/accountsReceivableReport';
import { mergeDuplicateCustomers } from '../services/customerCanonicalIdentityService';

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
  expect(await status()).toMatchObject({ phase: 'complete', processed: 7, imported: 3, openAr: 1, excluded: 1, exceptions: 2 });
  expect((await startHistoryImport(actor, requestId, realm, wake)).id).toBe(run.id);
  const result = (await getHistoryImport(actor, run.id))!;
  expect(result.exceptions.map(item => item.source_id)).toEqual(['2', '5']);
  expect(result.exceptions[0].reason).toMatch(/changed after the scan/);
  const saved = await db.select().from(invoices).where(eq(invoices.organizationId, actor.organizationId));
  expect(saved).toHaveLength(3);
  expect(saved.filter(row => row.qbDocNumber === '6')).toHaveLength(2);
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

test('review and unattended import agree on verified merged customers and retry only the corrected invoice', async () => {
  const { actor, realm } = await tenant();
  const { organizationId } = actor;
  const addCustomer = async (externalAccountingId: string, name: string) => {
    const id = randomUUID();
    await db.insert(customers).values({ id, organizationId, companyName: name, externalAccountingId });
    return id;
  };
  const merge = (survivorCustomerId: string, duplicateCustomerId: string) =>
    mergeDuplicateCustomers({ organizationId, survivorCustomerId, duplicateCustomerId, actorUserId: fixtureUser });

  const single = await addCustomer('501', 'Single survivor');
  await merge(single, await addCustomer('501', 'Single retired duplicate'));
  const multiple = await addCustomer('502', 'Final survivor');
  const intermediate = await addCustomer('502', 'Intermediate survivor');
  await merge(intermediate, await addCustomer('502', 'First retired duplicate'));
  await merge(multiple, intermediate);
  await merge(multiple, await addCustomer('502', 'Second retired duplicate'));
  const independent = await addCustomer('503', 'Independent claimant A');
  const competitor = await addCustomer('503', 'Independent claimant B');
  const conflict = await addCustomer('504', 'Formerly matched duplicate');
  const conflictingSurvivor = await addCustomer('505', 'Survivor with a different QB ID');
  await db.update(customers).set({ status: 'archived', isActive: false,
    mergedIntoCustomerId: conflictingSurvivor, mergedAt: new Date() }).where(eq(customers.id, conflict));
  const archivedOnly = await addCustomer('506', 'Archived without a recorded merge');
  await db.update(customers).set({ status: 'archived', isActive: false }).where(eq(customers.id, archivedOnly));
  const foreign = await tenant();
  await db.update(customers).set({ externalAccountingId: '501' }).where(eq(customers.id, foreign.customerId));
  const broken = await addCustomer('507', 'Archived with a cross-tenant merge');
  await db.update(customers).set({ status: 'archived', isActive: false,
    mergedIntoCustomerId: foreign.customerId, mergedAt: new Date() }).where(eq(customers.id, broken));
  const mappingConflict = await addCustomer('508', 'Conflicting realm mapping');
  await db.insert(externalIdentityMappings).values({ organizationId, entityType: 'customer', entityId: mappingConflict,
    sourceSystem: 'quickbooks', sourceEntityType: 'customer', sourceRecordId: '508', metadataJson: { sourceCompanyId: '999' } });

  const source = ['501', '502', '503', '504', '506', '507', '508', '509'].map((value, index) =>
    makeInvoice(91001 + index, { CustomerRef: { value } }));
  const app = express();
  app.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: fixtureUser, accountType: 'INTERNAL_USER', role: 'admin' },
      orgRole: 'admin', organizationId });
    next();
  };
  registerQuickBooksRoutes(app, { isAuthenticated: auth, tenantContext: pass, isAdminOrOwner: pass });
  const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init?.method).toBe('GET');
    const requestUrl = new URL(String(url));
    expect(requestUrl.pathname).toBe('/v3/company/' + realm + '/query');
    const query = requestUrl.searchParams.get('query') ?? '';
    if (query.includes('COUNT(*)')) return Response.json({ QueryResponse: { totalCount: source.length } });
    const ids = query.match(/WHERE Id IN \(([^)]+)\)/)?.[1].match(/\d+/g);
    return Response.json({ QueryResponse: { Invoice: ids ? source.filter(row => ids.includes(row.Id)) : source } });
  });

  const inspect = async () => {
    const response = await request(app).post(prefix + '/import/inspection').send({
      invoices: source.map(row => ({ qbId: row.Id, classification: 'historical' })), mode: 'suggested',
    }).expect(200);
    return response.body.data.rows;
  };
  const authorizeRun = async () => {
    const authorization = { companyId: realm, requestId: randomUUID(), confirm: true };
    const accepted = await request(app).post(prefix + '/history-import').send(authorization).expect(200);
    for (let attempt = 0; attempt < 100; attempt++) {
      const { body } = await request(app).get(prefix + '/history-import').expect(200);
      if (body.run.phase === 'complete' && body.run.id === accepted.body.id) {
        const replay = await request(app).post(prefix + '/history-import').send(authorization).expect(200);
        expect(replay.body.id).toBe(accepted.body.id);
        return body;
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Disposable history import did not complete');
  };
  try {
    const preview = () => request(app).get(prefix + '/import-preview/invoices').query({ scope: 'historical', page: 1, pageSize: 25 });
    const listed = await preview().expect(200);
    expect(listed.body.data.rows).toMatchObject([
      { qbInvoiceId: '91001', localCustomerId: single, canImport: true },
      { qbInvoiceId: '91002', localCustomerId: multiple, canImport: true },
      { qbInvoiceId: '91003', localCustomerId: null, canImport: false, cannotImportReason: expect.stringContaining('More than one PH customer') },
      { qbInvoiceId: '91004', localCustomerId: null, canImport: false },
      { qbInvoiceId: '91005', localCustomerId: null, canImport: false },
      { qbInvoiceId: '91006', localCustomerId: null, canImport: false },
      { qbInvoiceId: '91007', localCustomerId: null, canImport: false },
      { qbInvoiceId: '91008', localCustomerId: null, canImport: false },
    ]);
    const firstReview = await inspect();
    expect(firstReview).toMatchObject([
      { id: '91001', customer: single, action: 'historical' },
      { id: '91002', customer: multiple, action: 'historical' },
      { id: '91003', action: 'skip', warnings: [expect.stringContaining('More than one PH customer')] },
      { id: '91004', action: 'skip', warnings: [expect.stringContaining('conflicting QuickBooks')] },
      { id: '91005', action: 'skip', warnings: [expect.stringContaining('does not resolve to an active')] },
      { id: '91006', action: 'skip', warnings: [expect.stringContaining('no surviving customer in this tenant')] },
      { id: '91007', action: 'skip', warnings: [expect.stringContaining('conflicting QuickBooks')] },
      { id: '91008', action: 'skip', warnings: [expect.stringContaining('Match this QuickBooks customer')] },
    ]);
    const firstRun = await authorizeRun();
    expect(firstRun.run).toMatchObject({ imported: 2, alreadyLinked: 0, exceptions: 6, importedFaceCents: 6050 });
    expect(firstRun.exceptions.map((row: { reason: string }) => row.reason))
      .toEqual(firstReview.slice(2).map((row: { warnings: string[] }) => row.warnings[0]));

    await merge(independent, competitor);
    const corrected = await preview().expect(200);
    expect(corrected.body.data.rows[0]).toMatchObject({ qbInvoiceId: '91003', localCustomerId: independent, canImport: true });
    expect((await inspect())[2]).toMatchObject({ id: '91003', customer: independent, action: 'historical' });
    const secondRun = await authorizeRun();
    expect(secondRun.run).toMatchObject({ imported: 1, alreadyLinked: 2, exceptions: 5, importedFaceCents: 3025 });
    const saved = await db.select().from(invoices).where(eq(invoices.organizationId, organizationId)).orderBy(invoices.qbInvoiceId);
    expect(saved).toMatchObject([
      { qbInvoiceId: '91001', customerId: single, balanceDue: '0.00', historicalArState: 'historical_closed' },
      { qbInvoiceId: '91002', customerId: multiple, balanceDue: '0.00', historicalArState: 'historical_closed' },
      { qbInvoiceId: '91003', customerId: independent, balanceDue: '0.00', historicalArState: 'historical_closed' },
    ]);
    const ar = await getAccountsReceivableReport({ organizationId, filters: { customerId: independent } });
    expect(ar.summary.totalOutstandingCents).toBe(0);
  } finally { fetchMock.mockRestore(); }
}, 120_000);

test('historical source identity survives audited retirements, repeated references and a new retry', async () => {
  const { actor, realm } = await tenant();
  const { organizationId } = actor;
  const add = async (companyName: string, externalAccountingId: string) => {
    const id = randomUUID();
    await db.insert(customers).values({ id, organizationId, companyName, externalAccountingId });
    return id;
  };
  const primary = await add('First print shop', '701');
  const second = await add('Second print shop', '702');
  const creative = await add('Creative Inc', '21');
  const archived = await add('Creative Inc retired', '401');
  const walkIn = await add('Walk-In', '474');
  const priorWalkIn = await add('Walk-In retired', '147');
  for (const [survivorCustomerId, duplicateCustomerId] of [[creative, archived], [walkIn, priorWalkIn]]) {
    await mergeDuplicateCustomers({ organizationId, survivorCustomerId, duplicateCustomerId, actorUserId: fixtureUser, reviewed: true });
  }
  const source = [
    makeInvoice(92001, { DocNumber: 'Online', CustomerRef: { value: '701', name: 'First print shop' } }),
    makeInvoice(92002, { DocNumber: 'Online', TotalAmt: 32, CustomerRef: { value: '701', name: 'First print shop' } }),
    makeInvoice(92003, { DocNumber: 'Online', TotalAmt: 34, CustomerRef: { value: '702', name: 'Second print shop' } }),
    makeInvoice(92004, { DocNumber: '12477', TotalAmt: 480, CustomerRef: { value: '401' } }),
    makeInvoice(92005, { CustomerRef: { value: '474' } }),
    makeInvoice(92006, { DocNumber: '20504', CustomerRef: { value: '474' } }),
    makeInvoice(92007, { CustomerRef: { value: '701' } }),
    makeInvoice(92008, { CustomerRef: { value: '701' } }),
    makeInvoice(92009, { DocNumber: 'Online', TotalAmt: 0, CustomerRef: { value: '701', name: 'Zero total Online' } }),
    makeInvoice(92010, { DocNumber: '20544', CustomerRef: { value: '701' } }),
    makeInvoice(92011, { CustomerRef: { value: '154' } }),
    makeInvoice(92012, { DocNumber: '11001', TotalAmt: 0, CustomerRef: { value: '701' },
      CustomField: [{ Name: 'sales2', StringValue: '11001' }, { Name: 'sales3', StringValue: '147065  Daniel Reed' }],
      Line: [
        { DetailType: 'SalesItemLineDetail', Description: 'High tack vinyl', Amount: 2.75, SalesItemLineDetail: { Qty: 1, UnitPrice: 2.75 } },
        { DetailType: 'SubTotalLineDetail', Amount: 2.75 },
        { DetailType: 'DiscountLineDetail', Amount: 2.75 },
      ] }),
    makeInvoice(92013, { DocNumber: '15970', TotalAmt: 60, CustomerRef: { value: '701' } }),
  ];
  const existing = async (index: number, customerId: string, sourceCompanyId?: string) => {
    const row = source[index];
    const [saved] = await db.insert(invoices).values({
      organizationId, createdByUserId: fixtureUser, customerId,
      qbInvoiceId: row.Id, externalAccountingId: row.Id, qbDocNumber: row.DocNumber,
      invoiceNumber: Number(row.DocNumber), numberCore: Number(row.DocNumber), displayNumber: row.DocNumber,
      status: 'paid', total: row.TotalAmt.toFixed(2), balanceDue: '0.00',
      ...(sourceCompanyId && {
        importSource: 'quickbooks', isHistorical: true, historicalArState: 'historical_closed',
        historicalArApprovalEvidence: { sourceCompanyId, sourceInvoiceId: row.Id, sourceCustomerId: row.CustomerRef.value, customerId },
      }),
    }).returning();
    return saved;
  };
  const retiredInvoice = await existing(3, archived, realm);
  const nativeAliasInvoice = await existing(5, walkIn);
  await existing(6, primary, 'other-realm');
  await existing(7, second, realm);
  const oldPaid = await existing(12, primary);
  await db.update(invoices).set({
    importSource: 'quickbooks', isHistorical: true, tax: '0.00', currency: 'USD',
    issueDate: new Date('2025-01-02T00:00:00Z'), dueDate: new Date('2025-02-02T00:00:00Z'),
  }).where(eq(invoices.id, oldPaid.id));
  await db.insert(invoices).values({
    organizationId, createdByUserId: fixtureUser, customerId: primary,
    qbInvoiceId: '99210', externalAccountingId: '99210', invoiceNumber: 20544, displayNumber: '20544',
  });

  const app = express();
  app.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: fixtureUser, accountType: 'INTERNAL_USER', role: 'admin' },
      orgRole: 'admin', organizationId });
    next();
  };
  const guards = { isAuthenticated: auth, tenantContext: pass, isAdminOrOwner: pass, isAdmin: pass, requireOrgOwnerAdmin: pass };
  registerQuickBooksRoutes(app, guards);
  await registerMvpInvoicingRoutes(app, guards);
  registerCustomerRoutes(app, guards);
  registerCustomerRelationsRoutes(app, guards);

  const provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init?.method).toBe('GET');
    const requestUrl = new URL(String(url));
    expect(requestUrl.pathname).toBe('/v3/company/' + realm + '/query');
    const query = requestUrl.searchParams.get('query') ?? '';
    if (query.includes('COUNT(*)')) return Response.json({ QueryResponse: { totalCount: source.length } });
    const ids = query.match(/WHERE Id IN \(([^)]+)\)/)?.[1].match(/\d+/g);
    return Response.json({ QueryResponse: { Invoice: ids ? source.filter(row => ids.includes(row.Id)) : source } });
  });
  const latest = () => request(app).get(prefix + '/history-import').expect(200);
  const approve = async (qbId: string) => {
    const input = { mode: 'suggested', invoices: [{ qbId, classification: 'historical' }] };
    const review = await request(app).post(prefix + '/import/inspection').send(input).expect(200);
    expect(review.body.data).toMatchObject({ netArCents: 0, rows: [{ doc: 'Online', action: 'historical', numbering: expect.stringMatching(new RegExp('^QB-' + qbId + '-')) }] });
    await request(app).post(prefix + '/import/invoices').send({ ...input, reviewJobId: review.body.jobId, reviewDigest: review.body.data.digest }).expect(200);
  };
  const run = async () => {
    const accepted = await request(app).post(prefix + '/history-import').send({ companyId: realm, requestId: randomUUID(), confirm: true }).expect(200);
    for (let attempt = 0; attempt < 100; attempt++) {
      const current = (await latest()).body;
      if (current.run.id === accepted.body.id && current.run.phase === 'complete') return current;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error('Disposable history import did not complete');
  };
  try {
    const preview = await request(app).get(prefix + '/import-preview/invoices').query({ scope: 'historical' }).expect(200);
    expect(preview.body.data.rows).not.toContainEqual(expect.objectContaining({ qbInvoiceId: '92004' }));
    expect(preview.body.data.rows).not.toContainEqual(expect.objectContaining({ qbInvoiceId: '92006' }));
    expect(preview.body.data.rows).toContainEqual(expect.objectContaining({ qbInvoiceId: '92005', localCustomerId: walkIn, canImport: true }));
    for (const id of ['92007', '92008']) {
      expect(preview.body.data.rows).toContainEqual(expect.objectContaining({
        qbInvoiceId: id, canImport: false, cannotImportReason: expect.stringContaining('conflicting customer'),
      }));
    }

    if (process.env.QB_REPEAT_HISTORY_BROWSER_VALIDATION === '1') {
      const listener = app.listen(0, '127.0.0.1');
      try {
        await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
        const address = listener.address();
        if (!address || typeof address === 'string') throw new Error('Disposable browser listener missing');
        const child = spawn(process.execPath, ['e2e/local-workspace-page-width/verify-quickbooks-open-ar.mjs',
          String(address.port), organizationId, fixtureUser, 'repeated-history', primary, second], {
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
      await approve('92003');
      expect((await run()).run).toMatchObject({ imported: 5, alreadyLinked: 4, openAr: 0, exceptions: 4 });
      expect((await run()).run).toMatchObject({ imported: 0, alreadyLinked: 9, openAr: 0, exceptions: 4 });
    }

    const retry = (await latest()).body;
    expect(retry.run).toMatchObject({ imported: 0, alreadyLinked: 9, openAr: 0, exceptions: 4, importedFaceCents: 0 });
    expect(retry.exceptions).toMatchObject([
      { source_id: '92007', reason: expect.stringContaining('different QuickBooks company') },
      { source_id: '92008', reason: expect.stringContaining('conflicting customer') },
      { source_id: '92010', reason: expect.stringContaining('Invoice number collision') },
      { source_id: '92011', reason: expect.stringContaining('Match this QuickBooks customer') },
    ]);
    const saved = await db.select().from(invoices).where(eq(invoices.organizationId, organizationId));
    const zero = saved.find(row => row.qbInvoiceId === '92012');
    expect(zero).toMatchObject({
      customerId: primary, displayNumber: '11001', customerPoNumber: '147065 Daniel Reed',
      qbPoSource: 'custom_field_sales3', total: '0.00', balanceDue: '0.00', amountPaid: '0.00',
      qbLineItemsSnapshot: [{ amount: 2.75, description: 'High tack vinyl', qty: 1, unitPrice: 2.75 }],
      historicalArApprovalEvidence: { sourceAdjustmentLines: [
        { type: 'SubTotalLineDetail', amountCents: 275 }, { type: 'DiscountLineDetail', amountCents: 275 },
      ] },
    });
    expect(saved.find(row => row.qbInvoiceId === '92013')).toMatchObject({
      id: oldPaid.id, historicalArState: null, total: '60.00', balanceDue: '0.00',
    });
    const online = saved.filter(row => row.qbDocNumber === 'Online');
    expect(online).toHaveLength(4);
    expect(new Set(online.map(row => row.displayNumber)).size).toBe(4);
    expect(online.filter(row => row.customerId === primary)).toHaveLength(3);
    expect(online.filter(row => row.customerId === second)).toHaveLength(1);
    expect(online.every(row => row.balanceDue === '0.00' && row.historicalArState === 'historical_closed')).toBe(true);
    expect(saved.find(row => row.qbInvoiceId === '92004')).toMatchObject({ id: retiredInvoice.id, customerId: archived, total: '480.00' });
    expect(saved.find(row => row.qbInvoiceId === '92005')).toMatchObject({ customerId: walkIn, balanceDue: '0.00' });
    expect(saved.find(row => row.qbInvoiceId === '92006')).toMatchObject({ id: nativeAliasInvoice.id, customerId: walkIn });
    const ar = await getAccountsReceivableReport({ organizationId, filters: { customerId: primary } });
    expect(ar.summary.totalOutstandingCents).toBe(0);

    await add('Independent claimant for retired ID', '401');
    const contested = await request(app).get(prefix + '/import-preview/invoices').query({ scope: 'historical' }).expect(200);
    expect(contested.body.data.rows).toContainEqual(expect.objectContaining({
      qbInvoiceId: '92004', canImport: false, cannotImportReason: expect.stringContaining('More than one PH customer'),
    }));
  } finally { provider.mockRestore(); }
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

test('reviewed historical exceptions preserve active customer links and settle alternate invoice identities without new debt', async () => {
  const { actor, realm, customerId } = await tenant();
  const other = await tenant();
  const { organizationId } = actor;
  const contact = randomUUID(), graphic = randomUUID();
  await db.update(customers).set({ externalAccountingId: '17' }).where(eq(customers.id, customerId));
  await db.insert(customers).values([
    { id: graphic, organizationId, companyName: 'Graphic business', externalAccountingId: '64' },
  ]);
  await db.insert(customerContacts).values({ id: contact, organizationId, firstName: 'Named', lastName: 'Walk In' });
  const numbers = { link: '85651', cf: '85652', graphic: '85653', personal: '85654' };
  const source = [
    makeInvoice(Number(numbers.link), { CustomerRef: { value: '484', name: 'Link history' } }),
    makeInvoice(Number(numbers.cf), { CustomerRef: { value: '138', name: 'CF history' } }),
    makeInvoice(Number(numbers.graphic), { CustomerRef: { value: '64', name: 'Graphic business' } }),
    makeInvoice(Number(numbers.personal), { CustomerRef: { value: '500', name: 'Named Walk In' } }),
  ];
  const existing = { organizationId, createdByUserId: fixtureUser, status: 'paid' as const,
    issueDate: new Date('2025-01-02T08:00:00Z'), dueDate: new Date('2025-02-04T08:00:00Z'),
    amountPaid: '30.25', total: '30.25', subtotal: '30.25', balanceDue: '0.00' };
  const [graphicInvoice, personalInvoice] = await db.insert(invoices).values([
    { ...existing, invoiceNumber: Number(numbers.graphic), displayNumber: numbers.graphic, customerId: graphic,
      qbInvoiceId: '85000', externalAccountingId: '85000' },
    { ...existing, invoiceNumber: Number(numbers.personal), displayNumber: numbers.personal, contactId: contact,
      qbInvoiceId: numbers.personal, externalAccountingId: numbers.personal },
  ]).returning();
  const run = await startHistoryImport(actor, randomUUID(), realm, wake);
  let time = Date.now() + 10000;
  const read: NonNullable<Parameters<typeof stepHistoryImport>[1]> = async (_org, _company, input) => {
    if ('ids' in input) return { count: 0, invoices: source.filter(row => input.ids.includes(row.Id)) };
    return { count: source.length, invoices: input.start ? source : [] };
  };
  for (let i = 0; i < 6; i++) await stepHistoryImport(run.id, read, () => new Date(time += 2000));
  expect((await getHistoryImport(actor, run.id))?.run).toMatchObject({ phase: 'complete', exceptions: 4 });

  const app = express();
  app.use(express.json());
  const pass: express.RequestHandler = (_req, _res, next) => next();
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: fixtureUser, accountType: 'INTERNAL_USER', role: 'admin' },
      orgRole: 'admin', organizationId: req.get('x-fixture-org') || organizationId });
    next();
  };
  registerQuickBooksRoutes(app, { isAuthenticated: auth, tenantContext: pass, isAdminOrOwner: pass });
  const provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(init?.method).toBe('GET');
    const query = new URL(String(url)).searchParams.get('query') ?? '';
    const ids = query.match(/WHERE Id IN \(([^)]+)\)/)?.[1].match(/\d+/g);
    return Response.json({ QueryResponse: { Invoice: ids ? source.filter(row => ids.includes(row.Id)) : source } });
  });
  const review = (id: string) => request(app).post(prefix + '/history-import/' + run.id + '/exceptions/' + id + '/review');
  const reason = 'Accounting verified these are the same business and the same closed history.';
  try {
    await review(numbers.link).set('x-fixture-org', other.actor.organizationId).send({ customerId, reason }).expect(404);
    await review(numbers.graphic).send({ customerId, invoiceId: graphicInvoice.id, reason }).expect(409);
    const outcomes = [];
    for (const [id, targetId, invoiceId] of [
      [numbers.link, customerId, undefined], [numbers.cf, customerId, undefined],
      [numbers.personal, undefined, personalInvoice.id], [numbers.graphic, graphic, graphicInvoice.id],
    ] as const) {
      const body = { customerId: targetId, invoiceId, reason, ...(!targetId && { useExistingContact: true }) };
      const prepared = (await review(id).send(body).expect(200)).body;
      expect(prepared.details).toMatchObject({ customerId: targetId ?? null, sourceId: id, balanceDue: 0, netArCents: 0 });
      if (!targetId) {
        expect(prepared.details).toMatchObject({ customerName: 'Named Walk In', existingContactId: contact });
        expect(await db.select().from(customers).where(and(eq(customers.organizationId, organizationId),
          eq(customers.companyName, 'Named Walk In')))).toHaveLength(0);
      }
      await review(id).send({ ...body, reason: reason + ' Changed', revision: prepared.revision }).expect(409);
      const applied = (await review(id).send({ ...body, revision: prepared.revision }).expect(200)).body.receipt;
      expect(applied).toMatchObject({ outcome: invoiceId ? 'reconciled' : 'imported', netArCents: 0 });
      expect((await review(id).send({ ...body, revision: prepared.revision }).expect(200)).body.receipt)
        .toEqual({ invoiceId: applied.invoiceId, outcome: 'already_linked', netArCents: 0 });
      const [individual] = targetId ? [] : await db.select().from(customers).where(and(eq(customers.organizationId, organizationId),
        eq(customers.companyName, 'Named Walk In')));
      if (!targetId) {
        expect(individual).toMatchObject({ customerType: 'individual', externalAccountingId: null });
        expect(await db.select().from(customerContactLinks).where(and(eq(customerContactLinks.organizationId, organizationId),
          eq(customerContactLinks.contactId, contact)))).toEqual([expect.objectContaining({ customerId: individual.id, status: 'active' })]);
      }
      outcomes.push({ id, targetId: targetId ?? individual.id, invoiceId: applied.invoiceId });
    }

    const saved = await db.select().from(invoices).where(eq(invoices.organizationId, organizationId));
    expect(saved).toHaveLength(4);
    for (const match of outcomes) expect(saved.find(row => row.id === match.invoiceId))
      .toMatchObject({ customerId: match.targetId, status: 'paid', balanceDue: '0.00', total: '30.25' });
    expect(saved.find(row => row.id === graphicInvoice.id)).toMatchObject({ qbInvoiceId: '85000',
      externalAccountingId: '85000', dueDate: existing.dueDate, amountPaid: '30.25' });
    expect(saved.find(row => row.id === personalInvoice.id)).toMatchObject({ qbInvoiceId: numbers.personal, contactId: null });
    expect((await db.select().from(customers).where(eq(customers.id, customerId)))[0].externalAccountingId).toBe('17');
    expect(await db.select().from(payments).where(eq(payments.organizationId, organizationId))).toHaveLength(0);
    expect(await db.select().from(productionJobs).where(eq(productionJobs.organizationId, organizationId))).toHaveLength(0);
    expect(await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, organizationId),
      eq(auditLogs.actionType, 'quickbooks_closed_history_reviewed')))).toHaveLength(4);
    const [personalAudit] = await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, organizationId),
      eq(auditLogs.actionType, 'quickbooks_closed_history_reviewed'), eq(auditLogs.entityId, personalInvoice.id)));
    expect(personalAudit.oldValues).toMatchObject({ contactId: contact });
    expect((await getHistoryImport(actor, run.id))?.exceptions.every(row => row.resolvedInvoiceId)).toBe(true);
    const preview = await request(app).get(prefix + '/import-preview/invoices').query({ scope: 'historical' }).expect(200);
    expect(preview.body.data.rows).toEqual([]);
    const retry = await startHistoryImport(actor, randomUUID(), realm, wake);
    for (let i = 0; i < 6; i++) await stepHistoryImport(retry.id, read, () => new Date(time += 2000));
    expect((await getHistoryImport(actor, retry.id))?.run).toMatchObject({ phase: 'complete', exceptions: 0, alreadyLinked: 4, imported: 0 });
  } finally {
    provider.mockRestore();
  }
});
