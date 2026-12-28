import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { expect, jest, test } from '@jest/globals';
import { portalMailScheduler } from '../services/accountMailScheduling';
import { auditLogs, customers, customerContacts, customerContactLinks, customerPortalAccess, customerPortalCompanySettings, organizationAiSettings, organizations, users, userOrganizations } from '@shared/schema';
import { deliverNextPortalMail } from '../services/portalMailWorker';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { registerCustomerPortalAccessAdminRoutes } from '../routes/customerPortalAccess.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

test('owner and admin can manage tenant-scoped ordering separately from portal access, with one audit per change', async () => {
  const org = randomUUID(), other = randomUUID(), user = randomUUID();
  await db.insert(organizations).values([org, other].map(id => ({ id, name: 'Ordering organization', slug: id })));
  await db.insert(users).values({ id: user, role: 'admin' });
  const [customer, foreign] = await db.insert(customers).values([org, other].map(organizationId => ({ organizationId, companyName: 'Ordering customer' }))).returning();
  await db.insert(customerPortalCompanySettings).values({ organizationId: org, customerId: customer.id, state: 'suspended' });
  const app = express();
  app.use(express.json());
  const identity: express.RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role') ?? 'admin';
    Object.assign(req, { user: { id: user, accountType: 'INTERNAL_USER', role }, organizationId: org, orgRole: role });
    next();
  };
  const requireOrgOwnerAdmin: express.RequestHandler = (req, res, next) => {
    if (req.orgRole === 'owner' || req.orgRole === 'admin') next();
    else res.sendStatus(403);
  };
  registerCustomerPortalAccessAdminRoutes(app, { isAuthenticated: identity, tenantContext: identity, requireOrgOwnerAdmin });
  const path = '/api/customer-portal-onboarding/online-ordering';
  const customerPath = `/api/customers/${customer.id}/portal-ordering`;
  const enable = { enabled: true, expectedEnabled: false };
  const pause = { enabled: false, expectedEnabled: true };

  await request(app).get(path).expect(200).expect(res => expect(res.body.data.enabled).toBe(false));
  await request(app).patch(path).set('x-test-role', 'employee').send(enable).expect(403);
  await request(app).patch(`/api/customers/${foreign.id}/portal-ordering`).send(enable).expect(404);
  await request(app).patch(customerPath).send({ ...enable, organizationId: other }).expect(400);
  await request(app).patch(path).set('x-test-role', 'owner').send(enable).expect(200);
  await request(app).patch(path).send(enable).expect(200);
  await request(app).patch(customerPath).send(enable).expect(200);
  await request(app).patch(customerPath).send(enable).expect(200);
  await request(app).get('/api/customer-portal-onboarding/companies?filter=ordering_enabled').expect(200).expect(res => {
    expect(res.body.data.rows).toEqual([expect.objectContaining({ customerId: customer.id, companyPortalState: 'suspended', portalOrderingEnabled: true })]);
  });
  await request(app).patch(path).send(pause).expect(200);
  const [company] = await db.select().from(customerPortalCompanySettings).where(eq(customerPortalCompanySettings.customerId, customer.id));
  expect(company).toMatchObject({ state: 'suspended', portalOrderingEnabled: true });
  expect((await db.select().from(organizations).where(eq(organizations.id, other)))[0].portalOrderingEnabled).toBe(false);
  const records = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, org));
  expect(records).toHaveLength(3);
  expect(records).toEqual(expect.arrayContaining([expect.objectContaining({ entityId: customer.id, userId: user,
    actionType: 'PORTAL_CUSTOMER_ORDERING_CHANGED', oldValues: { portalOrderingEnabled: false }, newValues: { portalOrderingEnabled: true } })]));
});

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

  if (!(await db.execute(sql`select to_regclass('portal_mail_requests') as present`)).rows[0].present) {
    await db.execute(sql.raw(readFileSync('server/db/migrations_v2/0275_portal_mail_submissions.sql','utf8')));
  }
  const [contact] = await db.insert(customerContacts).values({ organizationId:org,customerId:local.id,firstName:'Synthetic',lastName:'Contact',email:'fixture@example.invalid' }).returning();
  await db.insert(customerContactLinks).values({ organizationId:org,customerId:local.id,contactId:contact.id });
  const csvArgs = { search: 'Portal customer' };
  const exportResult = await ops.readWithReceipt('portal.exportOnboarding', actor, csvArgs);
  const download = exportResult.data as {href:string; contentType:string};
  expect(download).toEqual({href:'/api/customer-portal-onboarding/export.csv?search=Portal+customer',contentType:'text/csv'});
  const csv = await request(app).get(download.href).expect(200);
  expect(csv.text).toContain('Portal customer');
  expect(csv.text.trim().split(/\r?\n/)).toHaveLength(2); // Same name in another tenant must not add a row.
  await request(app).get('/api/customer-portal-onboarding/export.csv?search=not-a-matching-company').expect(200).expect(r=>expect(r.text.trim().split(/\r?\n/)).toHaveLength(1));
  const selection={customerId:local.id,contactId:contact.id};
  const wake = jest.spyOn(portalMailScheduler, 'wake');
  const invite=await dispatchNativeGoFixture(app,gateway,actor,'portal.invite_contact',selection);
  const submissions=()=>db.execute(sql`select id,state,target from portal_mail_submissions where organization_id=${org}`);
  expect((await submissions()).rows).toHaveLength(0);
  expect(wake).not.toHaveBeenCalled();
  const receipt=await invite.go().expect(200); expect([200,409]).toContain((await invite.go()).status);
  expect((await submissions()).rows).toHaveLength(1);
  expect(wake).toHaveBeenCalledTimes(1);
  let sends=0;
  expect(await deliverNextPortalMail(async (organizationId,mail)=>{ expect(organizationId).toBe(org); expect(mail.to).toBe(contact.email); await mail.beforeProviderSubmission(); sends++; },org)).toBe(true);
  expect((await submissions()).rows[0].state).toBe('sent');
  expect(sends).toBe(1);
  expect(JSON.stringify([invite.plan,receipt.body,(await submissions()).rows])).not.toMatch(/portalSetupUrl|accept-invite\?|tokenHash/);
  const [issued]=await db.select().from(customerPortalAccess).where(eq(customerPortalAccess.contactId,contact.id));
  const resendPath=`/api/customer-portal-access/${issued.id}/resend-invite`, key=randomUUID();
  wake.mockClear();
  await request(app).post(resendPath).set('Idempotency-Key',key).expect(202);
  await request(app).post(resendPath).set('Idempotency-Key',key).expect(202);
  expect(wake).toHaveBeenCalledTimes(1);
  await deliverNextPortalMail(async (_org,mail)=>{ await mail.beforeProviderSubmission(); sends++; throw Error('simulated lost acknowledgement'); },org);
  expect((await submissions()).rows.map(r=>r.state).sort()).toEqual(['sent','uncertain']);
  await request(app).post(resendPath).set('Idempotency-Key',randomUUID()).expect(409);
  expect(await deliverNextPortalMail(async()=>{ throw Error('must not resend'); },org)).toBe(false);
  expect(sends).toBe(2);

  const portalUser=randomUUID(); await db.insert(users).values({id:portalUser,accountType:'PORTAL_CUSTOMER',role:'customer'});
  await db.update(customerPortalAccess).set({status:'ACTIVE',userId:portalUser}).where(eq(customerPortalAccess.id,access.id));
  const reset=await dispatchNativeGoFixture(app,gateway,actor,'portal.reset_password',{accessId:access.id});
  await reset.go().expect(200);
  let resetSent=false;
  await deliverNextPortalMail(async (_org,mail)=>{ await mail.beforeProviderSubmission(); resetSent=mail.html.includes('reset-password?token='); },org);
  expect(resetSent).toBe(true);

  const [second]=await db.insert(customerContacts).values({ organizationId:org,customerId:local.id,firstName:'Batch',lastName:'Contact',email:'batch@example.invalid' }).returning();
  await db.insert(customerContactLinks).values({organizationId:org,customerId:local.id,contactId:second.id});
  const bulk=await dispatchNativeGoFixture(app,gateway,actor,'portal.onboarding_mail',{action:'invite_selected_contacts',contactIds:[second.id],roles:[{contactId:second.id,role:'VIEWER'}]});
  await bulk.go().expect(200);
  await db.update(customerContacts).set({email:'changed@example.invalid'}).where(eq(customerContacts.id,second.id));
  let invoked=false; await deliverNextPortalMail(async()=>{ invoked=true; },org);
  expect(invoked).toBe(false); expect((await submissions()).rows.map(r=>r.state)).toContain('stale');

  await expect(ops.preview('portal.onboarding_mail',actor,{action:'invite_all_eligible_contacts',customerIds:[local.id,foreign.id]})).rejects.toMatchObject({status:404});
  const all=await dispatchNativeGoFixture(app,gateway,actor,'portal.onboarding_mail',{action:'invite_all_eligible_contacts',customerIds:[local.id],roles:[{contactId:second.id,role:'VIEWER'}]});
  await all.go().expect(200);
  await deliverNextPortalMail(async (_org,mail)=>{ await mail.beforeProviderSubmission(); },org);
  const [batchAccess]=await db.select().from(customerPortalAccess).where(eq(customerPortalAccess.contactId,second.id));
  expect(batchAccess.accessRole).toBe('VIEWER');
  await db.execute(sql`update customer_portal_invite_tokens set expires_at=now()-interval '1 day' where access_id=${batchAccess.id} and organization_id=${org}`);
  const expired=await dispatchNativeGoFixture(app,gateway,actor,'portal.onboarding_mail',{action:'resend_expired_invitations',contactIds:[second.id]});
  await expired.go().expect(200);
  await db.execute(sql`update user_organizations set is_active=false where user_id=${user} and organization_id=${org}`);
  let revoked=false; await deliverNextPortalMail(async()=>{revoked=true;},org);
  expect(revoked).toBe(false);
  const history=await ops.read('portal.batches',actor,{}) as {needsReconciliation:boolean}[];
  expect(history.some(b=>b.needsReconciliation)).toBe(true);
  wake.mockRestore();
});
