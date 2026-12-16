import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { customers, invoices, oauthConnections, organizations, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { registerQuickBooksRoutes } from '../routes/quickbooks.routes';
import { encryptQuickBooksToken } from '../services/quickbooksCredentialManager';

const app = express();
const org = randomUUID();
const user = randomUUID();
const customer = randomUUID();
const companyId = 'invoice-preview-fixture';
const endpoint = '/api/integrations/quickbooks/import-preview/invoices';

const source = Array.from({ length: 401 }, (_, index) => {
  const id = index + 1;
  return {
    Id: String(id),
    DocNumber: String(id).padStart(4, '0'),
    TxnDate: '2026-12-01',
    TotalAmt: 20,
    Balance: id <= 100 ? 20 : 0,
    CustomerRef: { value: 'customer-fixture' },
  };
});
const linkedIds = [...source.slice(0, 50).map(invoice => invoice.Id), '101', '125'];
const positive = source.slice(0, 100);
const historical = source.slice(100, 129);

beforeAll(async () => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    QB_TOKEN_ENCRYPTION_KEY: 'offline-invoice-preview-fixture',
    QUICKBOOKS_CLIENT_ID: 'fixture-client',
    QUICKBOOKS_CLIENT_SECRET: 'fixture-secret',
    QUICKBOOKS_REDIRECT_URI: 'https://fixture.invalid/quickbooks/callback',
    QUICKBOOKS_ENVIRONMENT: 'sandbox',
  });
  await db.insert(organizations).values({ id: org, name: 'Invoice preview fixture', slug: org });
  await db.insert(users).values({ id: user, accountType: 'INTERNAL_USER' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'admin', isActive: true });
  await db.insert(customers).values({
    id: customer, organizationId: org, companyName: 'Preview Customer', externalAccountingId: 'customer-fixture',
  });
  await db.insert(oauthConnections).values({
    organizationId: org, provider: 'quickbooks', companyId,
    accessToken: encryptQuickBooksToken('fixture-access'),
    refreshToken: encryptQuickBooksToken('fixture-refresh'),
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });
  await db.insert(invoices).values(linkedIds.map((id, index) => ({
    organizationId: org, createdByUserId: user, customerId: customer,
    invoiceNumber: index + 1,
    ...(index % 2 === 0 ? { qbInvoiceId: id } : { externalAccountingId: id }),
  })));

  const next: express.RequestHandler = (_req, _res, proceed) => proceed();
  const authenticate: express.RequestHandler = (req, _res, proceed) => {
    Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER' }, orgRole: 'admin', organizationId: org });
    proceed();
  };
  registerQuickBooksRoutes(app, {
    isAuthenticated: authenticate,
    tenantContext: next,
    isAdminOrOwner: next,
  });
});

afterAll(async () => {
  jest.restoreAllMocks();
  await pool.end();
});

test.each([
  { scope: 'open_ar', pageSize: 50, prefix: "WHERE Balance > '0' ", corpus: positive },
  { scope: 'historical', pageSize: 25, prefix: "WHERE Balance <= '0' ", corpus: historical },
  { scope: 'all_unsynced', pageSize: 200, prefix: '', corpus: source },
])('pages the $scope source before excluding linked invoices ($pageSize rows)', async ({ scope, pageSize, prefix, corpus }) => {
  const provider = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
  const actual: string[] = [];
  try {
    for (let offset = 0; offset < corpus.length; offset += pageSize) {
      const lookahead = corpus.slice(offset, offset + pageSize + 1);
      provider.mockImplementationOnce(async (url, init) => {
        const requestUrl = new URL(String(url));
        expect(init?.method).toBe('GET');
        expect(requestUrl.pathname).toBe('/v3/company/' + companyId + '/query');
        expect(requestUrl.searchParams.get('query')).toBe(
          'SELECT * FROM Invoice ' + prefix + 'ORDERBY TxnDate DESC, DocNumber ASC STARTPOSITION '
            + (offset + 1) + ' MAXRESULTS ' + (pageSize + 1),
        );
        return Response.json({ QueryResponse: { Invoice: lookahead, totalCount: lookahead.length } });
      });

      const page = offset / pageSize + 1;
      const response = await request(app).get(endpoint).query({ scope, page, pageSize }).expect(200);
      const data = response.body.data;
      const sourcePage = corpus.slice(offset, offset + pageSize);
      const expected = sourcePage.filter(invoice => !linkedIds.includes(invoice.Id)).map(invoice => invoice.Id);
      expect(data).toMatchObject({
        scope, page, pageSize,
        sourceRowsOnPage: sourcePage.length,
        alreadyImportedExcludedOnPage: sourcePage.length - expected.length,
        hasNextPage: offset + pageSize < corpus.length,
      });
      expect(data).not.toHaveProperty('sourceTotal');
      const received = data.rows.map((row: { qbInvoiceId: string }) => row.qbInvoiceId);
      expect(received).toEqual(expected);
      actual.push(...received);
    }
    expect(actual).toEqual(corpus.filter(invoice => !linkedIds.includes(invoice.Id)).map(invoice => invoice.Id));
    expect(new Set(actual).size).toBe(actual.length);
    expect(provider).toHaveBeenCalledTimes(Math.ceil(corpus.length / pageSize));
  } finally {
    provider.mockRestore();
  }
});

test.each<[string, () => Response]>([
  ['an HTTP 200 fault', () => Response.json({ Fault: { Error: [{ code: '500', Detail: 'private fixture' }] } })],
  ['a nested fault', () => Response.json({ QueryResponse: { Fault: {}, Invoice: [] } })],
  ['a missing query envelope', () => Response.json({})],
  ['the wrong entity', () => Response.json({ QueryResponse: { Customer: [] } })],
  ['a non-array invoice collection', () => Response.json({ QueryResponse: { Invoice: {} } })],
  ['a missing invoice collection with a positive row count', () => Response.json({ QueryResponse: { maxResults: 1 } })],
  ['a non-JSON success', () => new Response('<html>fixture</html>')],
  ['an HTTP authorization failure', () => Response.json({ Fault: { Error: [{ code: '403' }] } }, { status: 403 })],
])('treats %s as a failed preview', async (_description, respond) => {
  const provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => respond());
  try {
    const failed = await request(app).get(endpoint).expect(502);
    expect(failed.body).toMatchObject({ success: false, state: 'failed', jobId: expect.any(String) });
    expect(failed.body).not.toHaveProperty('data');
    expect(JSON.stringify(failed.body)).not.toContain('private fixture');
    expect(provider).toHaveBeenCalledTimes(1);
  } finally {
    provider.mockRestore();
  }
});

test.each([{ QueryResponse: {} }, { QueryResponse: { Invoice: [], maxResults: 0 } }])(
  'treats an explicit empty query result as a successful empty preview (%j)', async (payload) => {
    const provider = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(payload));
    try {
      const preview = await request(app).get(endpoint).expect(200);
      expect(preview.body.data).toMatchObject({
        rows: [], sourceRowsOnPage: 0, alreadyImportedExcludedOnPage: 0, hasNextPage: false,
      });
    } finally {
      provider.mockRestore();
    }
  },
);

(process.env.QB_PREVIEW_BROWSER_VALIDATION === '1' ? test : test.skip)(
  'scans the Titan fixture through Settings in Chromium without skipping or repeating candidates', async () => {
    const titan = source.slice(0, 307).map(invoice => ({ ...invoice, Balance: 20 }));
    const candidateIds = new Set([...titan.slice(240, 275), ...titan.slice(301)].map(invoice => invoice.Id));
    const addedLinks = titan.filter(invoice => !candidateIds.has(invoice.Id) && !linkedIds.includes(invoice.Id));
    await db.insert(invoices).values(addedLinks.map((invoice, index) => ({
      organizationId: org, createdByUserId: user, customerId: customer, invoiceNumber: 1000 + index,
      qbInvoiceId: invoice.Id,
    })));
    await db.insert(invoices).values({
      organizationId: org, createdByUserId: user, customerId: customer, invoiceNumber: 1600,
      qbInvoiceId: '250', externalAccountingId: '250', qbDocNumber: '0250',
      status: 'billed', issueDate: new Date('2026-12-01'), balanceDue: '0.00',
      total: '20.00', tax: '0.00', amountPaid: '0.00', importSource: 'quickbooks',
      historicalArState: 'historical_review_required',
    });
    const starts: number[] = [];
    const provider = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
    function batch(corpus: typeof titan, start: number, delayMs = 0) {
      provider.mockImplementationOnce(async (url, init) => {
        expect(init?.method).toBe('GET');
        const providerUrl = new URL(String(url));
        expect(providerUrl.pathname).toBe('/v3/company/' + companyId + '/query');
        expect(providerUrl.searchParams.get('query')).toBe(
          'SELECT * FROM Invoice WHERE Balance > \'0\' ORDERBY TxnDate DESC, DocNumber ASC STARTPOSITION '
            + start + ' MAXRESULTS 101',
        );
        starts.push(start);
        if (delayMs) await new Promise(resolve => setTimeout(resolve, delayMs));
        return Response.json({ QueryResponse: { Invoice: corpus.slice(start - 1, start + 100) } });
      });
    }
    for (const start of [1, 101, 201, 301]) batch(titan, start, start === 101 ? 800 : 0);
    for (const start of [1, 101, 201, 301]) batch(titan, start);
    const exact = [...titan.slice(0, 200), ...titan.slice(240, 265)];
    for (const start of [1, 101, 201]) batch(exact, start);
    batch(titan.slice(0, 200), 1);
    batch(titan.slice(0, 200), 101);
    batch([], 1);
    batch([...titan.slice(0, 99), titan[240], ...titan.slice(241)], 1);
    provider.mockImplementationOnce(async url => {
      expect(new URL(String(url)).searchParams.get('query')).toContain('STARTPOSITION 101');
      starts.push(101);
      return Response.json({ Fault: { Error: [{ code: '500' }] } });
    });
    const listener = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('Disposable preview listener missing');
      const child = spawn(process.execPath, [
        'e2e/local-workspace-page-width/verify-quickbooks-open-ar.mjs', String(address.port), org, user, 'preview',
      ], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let log = '';
      child.stdout.on('data', chunk => { log += chunk; });
      child.stderr.on('data', chunk => { log += chunk; });
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(log)));
      });
      console.info(log.trim());
      expect(starts).toEqual([1, 101, 201, 301, 1, 101, 201, 301, 1, 101, 201, 1, 101, 1, 1, 101]);
      expect(provider).toHaveBeenCalledTimes(16);
      expect(await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.organizationId, org)))
        .toHaveLength(linkedIds.length + addedLinks.length + 1);
    } finally {
      provider.mockRestore();
      await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    }
  }, 120_000,
);
