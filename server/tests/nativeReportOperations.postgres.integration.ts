import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import { customers, customerContacts, invoiceLineItems, invoices, orders, products, organizations, users, aiReports, organizationAiSettings, userOrganizations } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { eq } from 'drizzle-orm';
import { registerAccountsReceivableReportRoutes } from '../routes/accountsReceivableReport.routes';
import { registerAiReportsRoutes } from '../routes/aiReports.routes';
import { defineStaffProtected, staffOperationsFor, StaffOperationError } from '../operations';
import { recordOperationalDependency, subscribeToOperationalEvents } from '../services/operationalDependencyEvents';
import { z } from 'zod';
import { tenantContext } from '../tenantContext';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture, saveNativeGoFixture } from './helpers/nativeGoFixture';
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

test('customer report resolves scoped contacts, excludes drafts and other currencies, and totals all matches before limiting', async () => {
  const query = {customer: 'Reporting Contact', from: '2025-02-01', to: '2025-02-28', view: 'posted_sales', limit: 1};
  const manager = {...actor, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants]};
  const run = (args = query) => operations.read('reports.customer_history', manager, args);
  await request(app).post('/api/reports/customer-history').send(query).expect(404);
  await expect(run({...query, customer: 'Missing'})).resolves.toEqual({confidence: 'none', alternatives: []});
  await db.insert(customerContacts).values({organizationId: org, customerId: customer, firstName: 'Reporting', lastName: 'Contact'});
  const pid = randomUUID();
  await db.insert(products).values({id: pid, organizationId: org, name: 'Test product', description: 'Report fixture'});
  for (const [i, currency, status, amount] of [[0,'USD','billed',10],[1,'USD','billed',3],[2,'USD','draft',99],[3,'CAD','billed',88]] as const) {
    const [inv] = await db.insert(invoices).values({organizationId: org, customerId: customer, createdByUserId: actorId, invoiceNumber: 2010+i, status, currency, issueDate: new Date('2025-02-20T12:00:00Z'), total: String(amount), subtotal: String(amount), totalCents: amount*100, subtotalCents: amount*100, tax:'0'}).returning();
    await db.insert(invoiceLineItems).values({invoiceId: inv.id, productId: pid, description: `Label ${i}`, quantity: 1, totalPrice: String(amount), unitPrice: String(amount)});
  }
  expect(await run()).toMatchObject({confidence:'exact', customer:{id:customer}, matchingCount:2, partial:true, totalPostedRevenueCents:1300, rows:[{label:'Label 0', revenueCents:1000}]});
  const invoiceApp = express();
  const { registerMvpInvoicingRoutes } = await import('../routes/mvpInvoicing.routes');
  await registerMvpInvoicingRoutes(invoiceApp, guards);
  const list = staffOperationsFor(invoiceApp);
  const filters = {customerId: customer, status:'billed', postedFrom: query.from, postedThrough: query.to, pageSize:'1'};
  const filtered = await list.read('invoices.list', manager, filters) as {pagination:{totalCount:number}; data:{id:string}[]; totalsByCurrency:unknown[]};
  expect(filtered.pagination.totalCount).toBe(3);
  expect(filtered.data).toHaveLength(1);
  expect(filtered.totalsByCurrency).toEqual(expect.arrayContaining([{currency:'USD',count:2,totalCents:1300},{currency:'CAD',count:1,totalCents:8800}]));
  expect(await list.read('invoices.list',manager,{...filters,invoiceIds:[filtered.data[0].id]})).toMatchObject({pagination:{totalCount:1}});
  expect(await list.read('invoices.list',manager,{...filters,invoiceIds:[]})).toMatchObject({totalsByCurrency:[],data:[]});
  expect((await request(invoiceApp).get('/api/invoices').query(filters).expect(200)).body).not.toHaveProperty('totalsByCurrency');
  await db.insert(orders).values([10,3].map((value,i) => ({organizationId:org, customerId:customer, createdByUserId:actorId, orderNumber:`201${i}`, createdAt:'2025-02-15T12:00:00Z', subtotal:String(value), tax:'0', total:String(value)})));
  expect(await run({...query, view:'uninvoiced_orders'})).toMatchObject({matchingCount:2, partial:true, totalUninvoicedOrderValueCents:1300});
  await db.insert(customerContacts).values({organizationId: org, customerId: omitted, firstName:'Reporting', lastName:'Contact'});
  expect(await run()).toEqual({confidence:'ambiguous', alternatives:expect.arrayContaining([{id:customer,displayName:'Included'},{id:omitted,displayName:'Excluded'}])});
});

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

test('competing preparation uses one saved plan and returns only a winner or retryable conflict', async () => {
  const {prepare} = await saveNativeGoFixture(app, gateway, actor, 'reports.saved_update', {reportId, title: 'Race'});
  const results = await Promise.all(Array.from({length: 4}, () => prepare()));
  const ids = new Set(results.filter(r => r.status === 201).map(r => r.body.data.plan.id));
  expect(ids.size).toBe(1);
  for (const r of results.filter(r => r.status !== 201)) {
    expect(r.status).toBe(409); expect(r.body.error).toMatchObject({retryable: true, code: 'plan_conflict'});
  }
  expect(ids.has((await prepare().expect(201)).body.data.plan.id)).toBe(true);
});

test('both receipt history and replay enforce current row authority, independently of mutation state', async () => {
  const membership = eq(userOrganizations.userId, actorId), id = randomUUID();
  await db.insert(aiReports).values({id, organizationId: org, ownerUserId: peerId, title: 'Private', definitionJson: definition, dataSnapshotAt: new Date()});
  await db.update(userOrganizations).set({role: 'admin'}).where(membership);
  try {
    const manager = {...actor, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants]};
    const f = await dispatchNativeGoFixture(app, gateway, manager, 'reports.saved_archive', {reportId: id});
    await f.go().expect(200);
    const status = () => request(app).get(`/api/assistant/plans/${f.plan.id}/status`);
    const history = () => request(app).get(`/api/assistant/conversations/${f.plan.conversationId}/plans`);
    await db.update(userOrganizations).set({role: 'member'}).where(membership);
    await status().expect(404); expect((await history().expect(200)).body.data).toEqual([]); await f.go().expect(404);
    await db.update(userOrganizations).set({role: 'admin'}).where(membership);
    await db.delete(aiReports).where(eq(aiReports.id, id));
    expect((await status().expect(200)).body.data.status).toBe('succeeded');
    expect((await history().expect(200)).body.data).toHaveLength(1); await f.go().expect(200);
  } finally { await db.update(userOrganizations).set({role: 'member'}).where(membership); }
});

test('confirmed operational events publish after commit, never on rollback or receipt replay', async () => {
  const id = randomUUID(), operation = 'test.receipt_event';
  await db.insert(aiReports).values({id, organizationId: org, ownerUserId: actorId, title: 'Pending', definitionJson: definition, dataSnapshotAt: new Date()});
  operations.register(defineStaffProtected({id: operation, description: 'Exercise reviewed event publication.', transports: [{method: 'POST', path: '/api/test/receipt-event'}],
    input: z.object({fail: z.boolean()}).strict(), available: a => a.organizationId === org, authorize: () => {}, version: '1', effects: ['Update fixture row and publish dependency'],
    preview: () => ({summary: 'Publish fixture change', details: {}, revision: '1'}), execute: async (a, i, tx) => {
      await tx.update(aiReports).set({title: 'Committed'}).where(eq(aiReports.id, id));
      recordOperationalDependency({organizationId: a.organizationId, entityId: id, origin: 'system', dependencies: ['orders.open']});
      if (i.fail) throw new StaffOperationError(409, 'Fixture rollback');
    }}));
  const observations: Promise<string>[] = [];
  const stop = subscribeToOperationalEvents(event => {
    if (event.entityIds.includes(id)) observations.push(db.select({title: aiReports.title}).from(aiReports).where(eq(aiReports.id, id)).then(([r]) => `${event.origin}:${r.title}`));
  });
  try {
    const rejected = await dispatchNativeGoFixture(app, gateway, actor, operation, {fail: true});
    await rejected.go().expect(409); expect(observations).toHaveLength(0);
    expect((await db.select({title: aiReports.title}).from(aiReports).where(eq(aiReports.id, id)))[0].title).toBe('Pending');
    const success = await dispatchNativeGoFixture(app, gateway, actor, operation, {fail: false});
    await success.go().expect(200); await success.go().expect(200);
    expect(await Promise.all(observations)).toEqual(['staff:Committed']);
  } finally { stop(); }
});
