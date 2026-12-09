import { randomUUID, createHash } from 'node:crypto';
import { beforeAll, afterAll, test, expect } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { aiReports, aiReportShares, aiReportVersions, aiReportViews, aiConversations, users, userOrganizations, organizations, organizationAiSettings } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { registerAiReportsRoutes } from '../routes/aiReports.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { tenantContext } from '../tenantContext';

const org = randomUUID(), owner = randomUUID(), member = randomUUID();
const actor = { organizationId: org, userId: owner, organizationRole: 'owner', permissions: [...resolveOrganizationRoleAuthority('owner').grants] };
const app = express(); app.use(express.json());
const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: req.get('X-Test-Member') === 'yes' ? member : owner } }); next(); };
registerAiReportsRoutes(app, { isAuthenticated: auth, tenantContext });
registerAssistantExecutionRoutes(app, { isAuthenticated: auth, tenantContext });
const operations = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: operations });
const definition = { version: 'v1', title: 'Print run', audience: 'customer_safe', timezone: 'UTC', dataSnapshotAt: new Date().toISOString(), filters: { custom: { months: [1, 3] } }, sources: [], sections: [{ kind: 'table', title: 'Runs', columns: [{ key: 'printUnits', label: 'Printed units' }], rows: [{ printUnits: 3 }] }] };
const input = { title: 'Print run', definition, dataSnapshot: { series: [{ printUnits: 3, internalCost: 7 }] }, snapshotMetadata: { custom: true } };

beforeAll(async () => {
  await db.insert(organizations).values({ id: org, name: 'Report publishing fixture', slug: org });
  await db.insert(users).values([owner, member].map(id => ({ id, email: `${id}@example.invalid` })));
  await db.insert(userOrganizations).values([{ organizationId: org, userId: owner, role: 'owner', isDefault: true }, { organizationId: org, userId: member, role: 'member', isDefault: true }]);
  await db.insert(organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
});
afterAll(() => pool.end());

test('strict envelope, bounded nested JSON and source ownership are enforced on native and reviewed writes', async () => {
  const foreignConversation = (await db.insert(aiConversations).values({ orgId: org, userId: member }).returning())[0];
  const invalid = [ { ...input, actorUserId: member }, { ...input, snapshotMetadata: { nested: { tenant_id: org } } },
    { ...input, dataSnapshot: JSON.parse('{"rows":[{"__proto__":{"title":"inherited"}}]}') },
    { ...input, definition: { ...definition, filters: { nested: { constructor: 'not a data field' } } } },
    { ...input, dataSnapshot: Array.from({length: 35}).reduce(acc => ({ child: acc }), {}) },
    { ...input, conversationId: foreignConversation.id } ];
  for (const bad of invalid) {
    const result = await request(app).post('/api/ai-reports').send(bad); expect([400, 404]).toContain(result.status);
    await expect(operations.preview('reports.saved_create', actor, bad)).rejects.toThrow();
  }
  await request(app).post('/api/ai-reports').set('X-Test-Member', 'yes').send(input).expect(403);
  expect(await db.select().from(aiReports).where(eq(aiReports.organizationId, org))).toHaveLength(0);
});

test('create and append share native semantics, staff-only one-time delivery is never replayed or persisted in model-visible data', async () => {
  const reportRows = () => db.select().from(aiReports).where(eq(aiReports.organizationId, org));
  const prepared = await dispatchNativeGoFixture(app, gateway, actor, 'reports.saved_create', input);
  expect(await reportRows()).toHaveLength(0);
  await prepared.go().expect(200); await prepared.go().expect(200);
  const [report] = await reportRows(); expect(await reportRows()).toHaveLength(1);
  expect(report.dataSnapshotJson).toEqual({ series: [{ printUnits: 3 }] });
  const direct = await request(app).post('/api/ai-reports').send(input).expect(201);
  expect(direct.body.data).toMatchObject({ title: report.title, definition: report.definitionJson });
  const body = { definition: { ...definition, title: 'Second edition' }, changeSummary: 'Revise table' };
  const edition = await dispatchNativeGoFixture(app, gateway, actor, 'reports.saved_version', { reportId: report.id, ...body });
  const versions = () => db.select().from(aiReportVersions).where(eq(aiReportVersions.reportId, report.id));
  expect(await versions()).toHaveLength(1); await edition.go().expect(200); await edition.go().expect(200); expect(await versions()).toHaveLength(2);
  const nativeVersion = await request(app).post(`/api/ai-reports/${direct.body.data.id}/versions`).send(body).expect(201); expect(nativeVersion.body.data.versionNumber).toBe(2);

  const args = { reportId: report.id, downloadAllowed: true };
  const shares = () => db.select().from(aiReportShares).where(eq(aiReportShares.reportId, report.id));
  const proposal = await dispatchNativeGoFixture(app, gateway, actor, 'reports.saved_issue_share', args);
  expect(await shares()).toHaveLength(0);
  await request(app).post(`/api/ai-reports/${report.id}/shares`).set('X-Test-Member', 'yes').send({}).expect(403);
  const response = await proposal.go().expect(200); expect(response.headers['cache-control']).toContain('no-store');
  const {staffDelivery, ...receipt} = response.body.data; expect(staffDelivery).toMatchObject({ downloadAllowed: true, url: expect.stringMatching(/^\/shared\/reports\/[\w-]{43}$/) });
  const token = staffDelivery.url.split('/').pop(); expect(JSON.stringify(receipt)).not.toContain(token);
  const replay = await proposal.go().expect(200); expect(replay.body.data.staffDelivery).toBeUndefined(); expect(replay.text).not.toContain(token);
  const history = await request(app).get(`/api/assistant/plans/${proposal.plan.id}`).expect(200); expect(history.text).not.toContain(token);
  const rows = await shares(); expect(rows).toHaveLength(1); expect(rows[0].tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
  for (const table of ['ai_messages','ai_execution_plans','ai_confirmations','ai_tool_executions','ai_execution_steps','ai_audit_events','ai_idempotency_records','ai_report_shares']) {
    const {rows: matches} = await pool.query(`select 1 from ${table} t where position($1 in row_to_json(t)::text) > 0 limit 1`, [token]); expect(matches).toHaveLength(0);
  }
  expect(await db.select().from(aiReportViews).where(eq(aiReportViews.shareId, staffDelivery.shareId))).toHaveLength(0);
  expect(operations.coverage().flatMap(op => op.transports.map(t => t.path))).not.toContain('/api/shared/reports/:token');
  const publicView = await request(app).get(`/api/shared/reports/${token}`).expect(200); expect(publicView.body.data.title).toBe(body.definition.title);
  expect(await db.select().from(aiReportViews).where(eq(aiReportViews.shareId, staffDelivery.shareId))).toHaveLength(1);
  const nativeShare = await request(app).post(`/api/ai-reports/${direct.body.data.id}/shares`).send({}).expect(201);
  expect(nativeShare.body.data).toMatchObject({ shareId: expect.any(String), url: expect.stringMatching(/^\/shared\/reports\//), expiresAt: expect.any(String), downloadAllowed: false });
});
