import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { expect, test } from '@jest/globals';
import { auditLogs, customers, customerPortalAccess, organizationAiSettings, organizations, users, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerCustomerPortalAccessAdminRoutes } from '../routes/customerPortalAccess.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

test('portal admin operations deny employee and foreign targets; only fresh human GO changes role and audits once', async () => {
  // Migration-only column omitted by the local db:push bootstrap.
  await db.execute(sql`alter table user_organizations add column if not exists is_active boolean not null default true`);
  const org = randomUUID(), other = randomUUID(), user = randomUUID();
  await db.insert(organizations).values([org, other].map(id => ({ id, name: 'Portal fixture', slug: id })));
  await db.insert(users).values({ id: user, role: 'admin' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const [local, foreign] = await db.insert(customers).values([org, other].map(organizationId => ({ organizationId, companyName: 'Portal customer' }))).returning();
  const [access, hidden] = await db.insert(customerPortalAccess).values([local, foreign].map(row => ({ organizationId: row.organizationId, customerId: row.id, email: 'synthetic@example.invalid' }))).returning();
  const app = express(); app.use(express.json());
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER', role: 'admin' }, organizationId: org, orgRole: 'admin' }); next(); };
  const middleware = { isAuthenticated: identity, tenantContext: identity, requireOrgOwnerAdmin: identity };
  registerCustomerPortalAccessAdminRoutes(app, middleware); registerAssistantExecutionRoutes(app, middleware);
  const ops = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: ops });
  const actor = { organizationId: org, userId: user, organizationRole: 'admin', permissions: ['assistant.internal_staff'] };
  expect(await ops.discover({ ...actor, organizationRole: 'employee' })).toEqual([]);
  const op = 'portal.change_role', args = { customerId: local.id, accessId: access.id, expectedRole: 'VIEWER', role: 'BILLING' };
  await expect(ops.preview(op, actor, { ...args, accessId: hidden.id })).rejects.toMatchObject({ status: 404 });
  await expect(ops.preview(op, actor, { ...args, customerId: foreign.id })).rejects.toMatchObject({ status: 404 });
  await expect(ops.preview(op, actor, { ...args, token: 'fake' })).rejects.toMatchObject({ status: 400 });
  await expect(ops.preview('portal.enable_companies', actor, { action: 'enable_companies', customerIds: [local.id, foreign.id] })).rejects.toMatchObject({ status: 404 });
  const logs = () => db.select().from(auditLogs).where(and(eq(auditLogs.entityId, access.id), eq(auditLogs.actionType, 'PORTAL_ACCESS_ROLE_CHANGED')));
  const stale = await dispatchNativeGoFixture(app, gateway, actor, op, args);
  await db.update(customerPortalAccess).set({ updatedAt: new Date(Date.now() + 60000) }).where(eq(customerPortalAccess.id, access.id));
  expect((await stale.go()).status).toBe(409);
  const fresh = await dispatchNativeGoFixture(app, gateway, actor, op, args);
  expect(await logs()).toHaveLength(0);
  await fresh.go().expect(200); await fresh.go();
  expect(await logs()).toHaveLength(1);
  await request(app).get(`/api/customers/${local.id}/portal-access`).expect(200).expect(res => expect(res.body.data[0].accessRole).toBe('BILLING'));
});
