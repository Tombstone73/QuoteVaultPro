import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { listSettings, organizations, organizationAiSettings, userOrganizations, users } from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const local = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!local || local !== process.env.DATABASE_URL || new URL(local).hostname !== '127.0.0.1') throw Error('Disposable loopback DB required');

test('private layout replacement: native DTO, exact review, scoped rows, stale and replay', async () => {
  const org = randomUUID(), otherOrg = randomUUID(), user = randomUUID(), peer = randomUUID();
  await db.insert(organizations).values([org, otherOrg].map(id => ({ id, slug: id, name: 'Preference fixture' })));
  await db.insert(users).values([user, peer].map(id => ({ id, email: `${id}@example.test` })));
  await db.insert(userOrganizations).values([{ organizationId: org, userId: user }, { organizationId: org, userId: peer }, { organizationId: otherOrg, userId: user }].map(row => ({ ...row, role: 'member' })));
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const guard: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: req.get('x-other-org') ? otherOrg : org, orgRole: 'member', user: { id: req.get('x-peer') ? peer : user, accountType: 'INTERNAL_USER' } }); next();
  };
  const app = express(); app.use(express.json());
  registerOrganizationRoutes(app, { isAuthenticated: guard, tenantContext: guard, requireOrgOwnerAdmin: guard });
  registerAssistantExecutionRoutes(app, { isAuthenticated: guard, tenantContext: guard, assertInternalUser: () => true });
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ staffOperations: registry, vision: false });
  const actor = { organizationId: org, userId: user, organizationRole: 'member', permissions: ['assistant.internal_staff'] };
  const listKey = 'internalQuotesList', url = `/api/list-settings/${listKey}`, op = 'organization.list_settings.save';
  const settings = { _autoFit: true, _columnOrder: ['quoteNumber'], quoteNumber: { width: 132, visible: true, displayName: 'Quote #' } };
  const legacy = { dateFormat: 'DD/MM/YY', columnLabels: { quoteNumber: 'No.' }, columnOrder: ['quoteNumber'], columnVisible: { quoteNumber: false }, defaultDestinationId: 'print-1' };
  const prepare = () => dispatchNativeGoFixture(app, gateway, actor, op, { listKey, settings });
  await request(app).get(url).expect(200, { settings: {} });
  for (const body of [{ settings, userId: peer }, { settings, organizationId: otherOrg }, { settings: { columnLabels: { actorId: 'forged' } } }, { settings: { quoteNumber: { visible: 'yes', width: 132 } } }]) {
    await request(app).put(url).send(body).expect(400);
  }
  await expect(registry.read('organization.list_settings.read', actor, { listKey, userId: peer })).rejects.toMatchObject({ status: 400 });
  const stale = await prepare();
  await request(app).put(url).send({ settings: legacy }).expect(200, { success: true, settings: legacy });
  expect((await stale.go()).status).not.toBe(200);
  await request(app).get(url).expect(200, { settings: legacy });
  const preview = await registry.preview(op, actor, { listKey, settings });
  expect(preview.preview.details).toEqual({ listKey, before: legacy, after: settings });
  const reviewed = await prepare();
  for (const h of ['x-peer', 'x-other-org']) {
    await request(app).get(url).set(h, '1').expect(200, { settings: {} });
    await request(app).put(url).set(h, '1').send({ settings: { dateFormat: h } }).expect(200);
  }
  expect((await reviewed.go({ expectedPlanVersion: reviewed.plan.planVersion + 1 })).status).not.toBe(200);
  await request(app).get(url).expect(200, { settings: legacy });
  await reviewed.go().expect(200);
  const rows = () => db.select().from(listSettings).where(eq(listSettings.listKey, listKey)).orderBy(listSettings.id);
  const saved = await rows(); expect(saved).toHaveLength(3);
  await reviewed.go().expect(200); expect(await rows()).toEqual(saved);
  await request(app).get(url).expect(200, { settings });
  const columns = [{ id: 'quoteNumber', label: 'Quote', visible: true, required: true, width: 132, order: 0 }, { id: 'total', label: 'Total', visible: false }];
  await request(app).put(url).send({ settings: columns }).expect(200, { success: true, settings: columns });
  await request(app).get(url).expect(200, { settings: columns });
  for (const h of ['x-peer', 'x-other-org']) await request(app).get(url).set(h, '1').expect(200, { settings: { dateFormat: h } });
}, 120000);
