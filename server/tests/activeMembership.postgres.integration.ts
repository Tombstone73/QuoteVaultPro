import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { and, eq } from 'drizzle-orm';
import { assistantStructuredCardSchema } from '@shared/assistantContracts';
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
  registerAssistantExecutionRoutes(app, { isAuthenticated: auth, tenantContext });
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
  const card = p.turn.assistantMessage.structuredCards?.map(c => assistantStructuredCardSchema.parse(c)).find(c => c.kind === 'action_proposal');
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

test('browser bootstrap and reviewed preference share effects without moving an existing conversation', async () => {
  const [user, other, a, b, c, outside] = Array.from({length: 6}, () => randomUUID());
  await db.insert(organizations).values([a,b,c,outside].map(id => ({ id, slug:id, name:id })));
  await db.insert(users).values([{id:user},{id:other}]);
  await db.insert(userOrganizations).values([...[a,b,c].map(organizationId => ({userId:user, organizationId, role:'member' as const})),
    {userId:other, organizationId:outside, role:'member', isDefault:true}]);
  await db.insert(organizationAiSettings).values({orgId:a,isEnabled:true,assistantEnabled:true});
  const app=express(); app.use(express.json());
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('test-user') ?? user}}); next();};
  registerOrganizationRoutes(app,{isAuthenticated:auth,tenantContext,requireOrgOwnerAdmin:auth});
  registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext});
  const registry=staffOperationsFor(app); registry.useMembershipCheck(hasCurrentStaffMembership);
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const actor={userId:user,organizationId:a,organizationRole:'member',permissions:['assistant.internal_staff']};
  const op='organization.memberships.set_default', http=request(app);
  const change=(id:string)=>http.post(`/api/organizations/${id}/set-default`).send({userId:other});
  const rows=()=>db.select().from(userOrganizations).where(eq(userOrganizations.userId,user)).orderBy(userOrganizations.organizationId);
  const defaults=async()=>(await rows()).filter(m=>m.isDefault).map(m=>m.organizationId);
  const review=()=>dispatchNativeGoFixture(app,gateway,actor,op,{targetId:b});
  const active=(id:string,isActive:boolean)=>db.update(userOrganizations).set({isActive}).where(and(eq(userOrganizations.userId,user),eq(userOrganizations.organizationId,id)));
  await change(outside).expect(404);
  await change(a).expect(200,{success:true}); // no resolvable tenant before bootstrap
  expect(await defaults()).toEqual([a]);
  expect((await registry.inspect(op,actor)).choices.targetId).toEqual([a,b,c].sort().map(id=>({id,name:id})));
  await expect(registry.preview(op,actor,{targetId:b,userId:other})).rejects.toMatchObject({status:400});
  const before=await rows(), stale=await review(); expect(await rows()).toEqual(before);
  await change(b).expect(200,{success:true}); const browserFlags=(await rows()).map(m=>[m.organizationId,m.isDefault]);
  await change(c).expect(200); await stale.go().expect(409); expect(await defaults()).toEqual([c]);
  const rejected=await review(); await active(b,false); await rejected.go().expect(404); expect(await defaults()).toEqual([c]);
  await active(b,true); await active(a,false); await rejected.go().expect(403); expect(await defaults()).toEqual([c]);
  await active(a,true);
  const ok=await review(); await ok.go().set('test-user',other).expect(404);
  const response=await ok.go().expect(200); expect(response.body.data.plan.status).toBe('succeeded');
  expect(await defaults()).toEqual([b]); const committed=await rows(); await ok.go().expect(200); expect(await rows()).toEqual(committed);
  // Only A has assistant enabled. A request for this exact conversation still resolves A without a header.
  await http.get(`/api/assistant/conversations/${ok.plan.conversationId}/plans`).expect(200);
  await http.get(`/api/assistant/conversations/${ok.plan.conversationId}/plans`).set('test-user',other).expect(404);
  expect(committed.map(m=>[m.organizationId,m.isDefault])).toEqual(browserFlags);
  expect((await db.select().from(users).where(eq(users.id,user)))[0].lastActiveOrgId).toBeNull();
  expect((await db.select().from(userOrganizations).where(eq(userOrganizations.userId,other)))[0]).toMatchObject({organizationId:outside,isDefault:true});
},120000);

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
