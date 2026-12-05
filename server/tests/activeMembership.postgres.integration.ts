import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { listSettings, organizationAiSettings, organizations, userOrganizations, users } from '@shared/schema';
import { db } from '../db';
import { DEFAULT_ORGANIZATION_ID, optionalTenantContext, tenantContext } from '../tenantContext';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { registerMeRoutes } from '../routes/me';
import { staffOperationsFor } from '../operations';
import { hasCurrentStaffMembership } from '../operations/currentStaffMembership';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { runNativeReview } from '../services/assistant/execution/nativeOperationExecution';
import { readNativeReview } from '../services/assistant/execution/nativeOperationReview';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const local = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!local || local !== process.env.DATABASE_URL || new URL(local).hostname !== '127.0.0.1') throw Error('Disposable loopback DB required');

test('native tenant selection, directory, scoped reads and confirmed GO recheck persisted membership', async () => {
  const user = randomUUID(), org = randomUUID(), other = randomUUID();
  await db.insert(organizations).values([org, other].map(id => ({ id, slug: id, name: 'Membership fixture' })));
  await db.insert(users).values({ id: user, lastActiveOrgId: org });
  await db.insert(userOrganizations).values({ organizationId: org, userId: user, role: 'member', isDefault: true });
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER' }, isAuthenticated: () => true }); next(); });
  const auth: express.RequestHandler = (_req, _res, next) => next();
  const scope: express.RequestHandler = (req, res) => { res.json({ id: req.organizationId ?? null, role: req.orgRole ?? null }); };
  app.get('/required', tenantContext, scope); app.get('/optional', optionalTenantContext, scope);
  registerMeRoutes(app);
  registerOrganizationRoutes(app, { isAuthenticated: auth, tenantContext, requireOrgOwnerAdmin: auth });
  registerAssistantExecutionRoutes(app, { isAuthenticated: auth, tenantContext, assertInternalUser: () => true });
  const registry = staffOperationsFor(app); registry.useMembershipCheck(hasCurrentStaffMembership);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const actor = { userId: user, organizationId: org, organizationRole: 'member', permissions: ['assistant.internal_staff'] };
  const listKey = 'internalQuotesList', http = request(app), filter = eq(userOrganizations.userId, user);
  const dispatch = () => gateway.execute({ toolName: 'application.dispatch', arguments: { operation: 'organization.list_settings.read', arguments: { listKey } },
    context: { scope: actor, actor, permissions: actor.permissions } as any });
  await http.get('/required').expect(200, { id: org, role: 'member' });
  await http.get('/optional').expect(200, { id: org, role: null });
  expect((await dispatch()).status).toBe('succeeded');
  const p = await dispatchNativeGoFixture(app, gateway, actor, 'organization.list_settings.save', { listKey, settings: { dateFormat: 'DD/MM/YY' } });
  await db.update(userOrganizations).set({ isActive: false }).where(filter);
  await http.get('/required').set('x-organization-id', org).expect(403);
  await http.get('/required').expect(403); // persisted lastActive, default and sole membership are all inactive
  await http.get('/optional').set('x-organization-id', org).expect(200, { id: null, role: null });
  await http.get('/optional').expect(200, { id: null, role: null });
  await http.get('/api/organizations').expect(200, []);
  expect((await http.get('/api/me/orgs').expect(200)).body.data).toEqual({ orgs: [], lastActiveOrgId: null });
  await http.post('/api/me/active-org').send({ orgId: org }).expect(404);
  await http.post(`/api/organizations/${org}/set-default`).expect(404);
  expect(await db.select({ id: userOrganizations.organizationId, active: userOrganizations.isActive }).from(userOrganizations).where(filter)).toEqual([{ id: org, active: false }]);
  expect((await dispatch()).status).toBe('permission_denied');
  await p.go().expect(403);
  // Even if the request passed tenantContext before deactivation, GO locks and checks again.
  const conversationId = p.turn.assistantMessage.conversationId, turnId = p.turn.turnId;
  const card = p.turn.assistantMessage.structuredCards.find(c => c.kind === 'action_proposal');
  if (!card || card.kind !== 'action_proposal') throw Error('Missing stored review');
  const review = readNativeReview(card.plan, { ...actor, conversationId, turnId });
  await expect(runNativeReview(registry, actor, conversationId, turnId, review, p.context,
    { planId: p.plan.id, expectedVersion: p.plan.planVersion, token: p.confirmationToken })).rejects.toMatchObject({ code: 'PERMISSION_CHANGED' });
  expect(await db.select().from(listSettings).where(eq(listSettings.userId, user))).toEqual([]);
  await db.insert(userOrganizations).values({ organizationId: other, userId: user, role: 'member' });
  await http.get('/required').expect(200, { id: other, role: 'member' });
  await http.get('/required').set('x-organization-id', org).expect(403);
  await http.post(`/api/organizations/${other}/set-default`).expect(200);
  await http.post(`/api/organizations/${org}/set-default`).expect(404);
  const [kept] = await db.select().from(userOrganizations).where(and(filter, eq(userOrganizations.organizationId, other)));
  expect(kept.isDefault).toBe(true);
  await http.post('/api/me/active-org').send({ orgId: other }).expect(200);
  await db.update(organizations).set({ isArchived: true }).where(eq(organizations.id, other));
  await http.get('/required').set('x-organization-id', other).expect(403);
  await http.get('/optional').set('x-organization-id', other).expect(200, { id: null, role: null });
  // Directory still includes an active membership in an archived org; the switcher never does.
  expect((await http.get('/api/organizations')).body.map((row: any) => row.organizationId)).toEqual([other]);
  expect((await http.get('/api/me/orgs')).body.data.orgs).toEqual([]);
}, 120000);

test('only genuinely tenantless dev/test staff can be provisioned in an accessible default org', async () => {
  const user = randomUUID();
  await db.insert(users).values({ id: user });
  await db.insert(organizations).values({ id: DEFAULT_ORGANIZATION_ID, slug: 'titan', name: 'Test default' }).onConflictDoNothing();
  const app = express(); app.use((req, _res, next) => { Object.assign(req, { user: { id: user } }); next(); });
  app.get('/', tenantContext, (req, res) => { res.json({ org: req.organizationId, role: req.orgRole }); });
  await request(app).get('/').expect(200, { org: DEFAULT_ORGANIZATION_ID, role: 'member' });
  await db.update(userOrganizations).set({ isActive: false }).where(eq(userOrganizations.userId, user));
  await request(app).get('/').expect(403);
});
