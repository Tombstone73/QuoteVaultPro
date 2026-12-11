import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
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
