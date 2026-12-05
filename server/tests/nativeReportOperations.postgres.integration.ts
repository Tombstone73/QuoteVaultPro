import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import { customers, invoices, organizations, users, aiReports, organizationAiSettings, userOrganizations } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { eq } from 'drizzle-orm';
import { registerAccountsReceivableReportRoutes } from '../routes/accountsReceivableReport.routes';
import { registerAiReportsRoutes } from '../routes/aiReports.routes';
import { staffOperationsFor } from '../operations';
import { tenantContext } from '../tenantContext';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';

const org = randomUUID(), actorId = randomUUID(), peerId = randomUUID(), customer = randomUUID(), omitted = randomUUID();
const actor = { organizationId: org, userId: actorId, organizationRole: 'member', permissions: [...resolveOrganizationRoleAuthority('member').grants] };
const app = express();
app.use(express.json());
const auth: express.RequestHandler = (req, _res, next) => {
  Object.assign(req, { user: { id: req.get('X-Test-Peer') === 'yes' ? peerId : actorId } }); next();
};
const guards = { isAuthenticated: auth, tenantContext };
registerAccountsReceivableReportRoutes(app, guards);
registerAiReportsRoutes(app, guards);
registerAssistantExecutionRoutes(app, guards);
const operations = staffOperationsFor(app);
const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: operations });
const definition = { version: 'v1', title: 'Monthly', audience: 'private', timezone: 'UTC', dataSnapshotAt: new Date().toISOString(), filters: {}, sources: [],
  sections: [{ kind: 'kpi_grid', title: 'Summary', items: [{ label: 'Count', value: '3' }] }] };
const reportId = randomUUID(), reviewedReportId = randomUUID();

beforeAll(async () => {
  await db.insert(organizations).values({ id: org, slug: org, name: 'Report operations fixture' });
  await db.insert(users).values([actorId, peerId].map(id => ({ id, email: `${id}@example.invalid` })));
  await db.insert(userOrganizations).values([actorId, peerId].map(userId => ({ organizationId: org, userId, role: 'member' as const, isDefault: true })));
  await db.insert(organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
  await db.insert(customers).values([{ id: customer, organizationId: org, companyName: 'Included' }, { id: omitted, organizationId: org, companyName: 'Excluded' }]);
  await db.insert(invoices).values([customer, customer, omitted].map((id, n) => ({ organizationId: org, customerId: id, invoiceNumber: 1001 + n, displayNumber: `INV-REPORT-${n}`, createdByUserId: actorId,
    accountingApprovedAt: new Date(), accountingApprovedVersion: 1, invoiceVersion: 1, status: 'billed' as const, total: '100', totalCents: 10000, balanceDue: '100', dueDate: new Date('2020-02-01') })));
  await db.insert(aiReports).values([reportId, reviewedReportId].map(id => ({ id, organizationId: org, ownerUserId: actorId, title: 'Monthly', definitionJson: definition, dataSnapshotAt: new Date() })));
});
afterAll(async () => { await pool.end(); });

test('staff screen and operation return identical filtered page and totals; download contains all and only matching rows', async () => {
  const filters = { customerId: customer, overdue: 'true', sendStatus: 'never_sent', sortBy: 'invoiceNumber', sortDir: 'desc' };
  const query = { ...filters, page: 1, pageSize: 1 };
  const screen = await request(app).get('/api/reports/accounts-receivable').query(query).expect(200);
  expect(screen.body.data).toMatchObject({ totalCount: 2, totalPages: 2, pageRows: [{ invoiceNumber: 'INV-REPORT-1' }], summary: { totalOutstandingCents: 20000 } });
  expect(JSON.parse(JSON.stringify(await operations.read('reports.accounts_receivable', actor, query)))).toEqual(screen.body.data);
  const result = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: 'reports.accounts_receivable', arguments: query }, context: {
    scope: { organizationId: org, userId: actorId }, actor: { ...actor, email: null, ipAddress: null, userAgent: null }, permissions: actor.permissions,
    correlationId: randomUUID(), conversationId: randomUUID(), goal: 'Show outstanding invoices',
    context: assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/', pageTitle: 'Reports', capturedAt: new Date().toISOString(), unsavedChanges: false }),
  } });
  expect(result.status).toBe('succeeded'); expect(JSON.parse(JSON.stringify(result.result?.data))).toEqual(screen.body.data);
  const artifact = await operations.read('reports.accounts_receivable_export', actor, { ...filters, format: 'csv' }) as { href: string };
  const download = await request(app).get(artifact.href).expect(200);
  expect(download.text).toContain('INV-REPORT-0'); expect(download.text).toContain('INV-REPORT-1'); expect(download.text).not.toContain('Excluded');
  expect(download.text.indexOf('INV-REPORT-1')).toBeLessThan(download.text.indexOf('INV-REPORT-0'));
});

test('persisted saved-report proposal requires GO, rejects intervening edits, and cannot write twice', async () => {
  const read = async () => (await db.select().from(aiReports).where(eq(aiReports.id, reviewedReportId)))[0];
  const before = await read();
  const args = { reportId: reviewedReportId, title: 'Reviewed title' };
  const stale = await dispatchNativeGoFixture(app, gateway, actor, 'reports.saved_update', args);
  expect((await read()).title).toBe(before.title);
  await request(app).patch(`/api/ai-reports/${reviewedReportId}`).send({ title: 'Concurrent native edit' }).expect(200);
  const rejected = await stale.go().expect(409); expect(rejected.body.error.code).toBe('plan_stale');
  expect((await read()).title).toBe('Concurrent native edit');
  const fresh = await dispatchNativeGoFixture(app, gateway, actor, 'reports.saved_update', args);
  await fresh.go().expect(200);
  const committed = await read(); expect(committed.title).toBe(args.title);
  await fresh.go().expect(200);
  expect((await read()).updatedAt).toEqual(committed.updatedAt);
});

test('saved-report owner can prepare a metadata edit without writing, then commit it; both transports reject other actors', async () => {
  const input = { reportId, title: 'Updated' };
  const persisted = async () => (await db.select().from(aiReports).where(eq(aiReports.id, reportId)))[0].title;
  await expect(operations.read('reports.saved_update', actor, input)).rejects.toThrow();
  await expect(operations.preview('reports.saved_update', { ...actor, userId: randomUUID() }, input)).rejects.toMatchObject({ status: 403 });
  await expect(operations.preview('reports.saved_update', { ...actor, organizationId: randomUUID() }, input)).rejects.toMatchObject({ status: 404 });
  await request(app).patch(`/api/ai-reports/${reportId}`).set('X-Test-Peer', 'yes').send({ title: 'Denied' }).expect(403);
  const preview = await operations.preview('reports.saved_update', actor, input);
  expect(preview.preview.details).toMatchObject({ before: { title: 'Monthly' }, changes: input });
  expect(await persisted()).toBe('Monthly');
  await expect(db.transaction(async tx => { await operations.execute('reports.saved_update', actor, input, tx); throw Error('rollback'); })).rejects.toThrow('rollback');
  expect(await persisted()).toBe('Monthly');
  await db.transaction(tx => operations.execute('reports.saved_update', actor, preview.input, tx));
  expect(await persisted()).toBe('Updated');
  expect((await operations.preview('reports.saved_update', actor, input)).revision).not.toBe(preview.revision);
  await request(app).patch(`/api/ai-reports/${reportId}`).send({ title: 'Native' }).expect(200);
  expect(await persisted()).toBe('Native');
});
