import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { beforeAll, afterAll, expect, test } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';
import { organizations, userOrganizations, users, organizationAiSettings, auditLogs, customers, oauthConnections, invoiceEmailDeliveryJobs, invoiceEmailCampaigns, orderStatusPills } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { db, pool } from '../db';
import { tenantContext } from '../tenantContext';
import { staffOperationsFor } from '../operations';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';

const org=randomUUID(), other=randomUUID(), user=randomUUID(), admin=randomUUID();
const actor={organizationId:org,userId:user,organizationRole:'owner',permissions:[...resolveOrganizationRoleAuthority('owner').grants]};
const app=express();app.use(express.json());
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('x-actor')??user}});next();};
const guards={isAuthenticated:auth,tenantContext,requireOrgOwnerAdmin:((req,res,next)=>['owner','admin'].includes(req.orgRole??'')?next():res.sendStatus(403)) as express.RequestHandler};
registerOrganizationRoutes(app,guards);registerAssistantExecutionRoutes(app,guards);
const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
const input={organizationSlug:org}, challenge={humanChallenge:org};
const logs=(tenant:string,action:string)=>db.select().from(auditLogs).where(and(eq(auditLogs.organizationId,tenant),eq(auditLogs.actionType,action)));
const audit=(tenant:string,actionType:string)=>db.insert(auditLogs).values({organizationId:tenant,userId:user,actionType,entityType:'organization',entityId:tenant,description:'fixture'}).returning();
beforeAll(async()=>{
  for(const id of [org,other])await db.insert(organizations).values({id,name:'Disposable organization',slug:id});
  for(const id of [user,admin]){await db.insert(users).values({id,email:`${id}@test.invalid`});await db.insert(userOrganizations).values({userId:id,organizationId:org,isDefault:true,role:id===admin?'admin':'owner'});}
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
});
afterAll(async()=>pool.end());

test('only the authenticated owner can request resets; HTTP response and replay preserve QB options and counts',async()=>{
  const path='/api/admin/org/reset-quickbooks-import', body={...input,...challenge,acknowledged:true,requestKey:randomUUID(),disconnectOAuth:false,deleteQBCustomers:false};
  await request(app).post(path).set('x-actor',admin).send(body).expect(403);
  await request(app).post(path).send({...body,humanChallenge:'incorrect'}).expect(400);
  expect((await registry.discover({...actor,userId:admin})).some(x=>x.id==='organization.resetQuickBooksImport')).toBe(false);
  const first=await request(app).post(path).send(body).expect(200);
  expect(first.body).toMatchObject({success:true,data:{warnings:expect.any(Array),deletedCounts:{},preservedCategories:expect.any(Array)}});
  expect((await request(app).post(path).send(body).expect(200)).body).toEqual(first.body);
  expect(await logs(org,'org.qb_import_reset.completed')).toHaveLength(1);
});

test('multi-page review is bounded, rejects a stale non-sample row and unreviewed cascades, and executes once',async()=>{
  const operation='organization.resetTransactionalData';
  const [initial]=await audit(org,'fixture.data');await audit(other,'fixture.data');
  const extras=await db.insert(auditLogs).values(Array.from({length:600},()=>({organizationId:org,actionType:'fixture.extra',entityType:'organization',description:'fixture'}))).returning({id:auditLogs.id});
  const preview=await registry.preview(operation,actor,input);
  expect(preview.preview.details).toMatchObject({sampleTruncated:true,total:601});
  expect(preview.preview.details.rows).toHaveLength(16);
  const changed=extras[599].id;
  expect(JSON.stringify(preview.preview.details.rows)).not.toContain(changed);
  const stale=await dispatchNativeGoFixture(app,gateway,actor,operation,input);
  await db.update(auditLogs).set({description:'changed outside sample'}).where(eq(auditLogs.id,changed));
  await stale.go(challenge).expect(409);
  expect(await logs(org,'fixture.extra')).toHaveLength(600);
  // Roll back all test-only DDL, and never touch any real organization.
  await expect(db.transaction(async tx=>{
    await tx.execute(sql`create table public.fixture_lifecycle_dependency (id text primary key, audit_id varchar references public.audit_logs(id) on delete cascade)`);
    await tx.execute(sql`insert into public.fixture_lifecycle_dependency values ('probe',${initial.id})`);
    await registry.preview(operation,actor,input,tx);
  })).rejects.toThrow(/unreviewed dependent/i);
  const fresh=await dispatchNativeGoFixture(app,gateway,actor,operation,input);
  await fresh.go().expect(400);await fresh.go({humanChallenge:'wrong'}).expect(400);
  expect(await logs(org,'fixture.extra')).toHaveLength(600);
  await fresh.go(challenge).expect(200);await fresh.go(challenge).expect(200);
  expect(await logs(org,'fixture.extra')).toHaveLength(0);
  expect(await logs(org,'fixture.data')).toHaveLength(0);expect(await logs(other,'fixture.data')).toHaveLength(1);
  expect(await logs(org,'org.transactional_reset.completed')).toHaveLength(1);
});

test('QB native review binds options, exact rows and update fields, not credentials or other tenants',async()=>{
  const operation='organization.resetQuickBooksImport';
  const [mapped,manual,remote]=await db.insert(customers).values([
    {organizationId:org,companyName:'Imported',externalAccountingId:'fixture-1'},
    {organizationId:org,companyName:'Manual'},
    {organizationId:other,companyName:'Remote',externalAccountingId:'fixture-1'},
  ]).returning();
  const [connection]=await db.insert(oauthConnections).values({organizationId:org,companyId:org,provider:'quickbooks',accessToken:'fixture-private-token',refreshToken:'fixture-private-refresh'}).returning();
  const keeping={...input,disconnectOAuth:false,deleteQBCustomers:false};
  const manifest=await registry.preview(operation,actor,keeping);
  expect(manifest.preview.details.rows).toEqual([expect.objectContaining({id:mapped.id,action:'update'})]);
  const keep=await dispatchNativeGoFixture(app,gateway,actor,operation,keeping);
  expect(JSON.stringify(keep.plan)).toContain('external_accounting_id');
  await keep.go(challenge).expect(200);
  const customer=async(id:string)=>(await db.select().from(customers).where(eq(customers.id,id)))[0];
  expect((await customer(mapped.id)).externalAccountingId).toBeNull();
  expect(await db.select().from(oauthConnections).where(eq(oauthConnections.id,connection.id))).toHaveLength(1);
  await db.update(customers).set({externalAccountingId:'fixture-2'}).where(eq(customers.id,mapped.id));
  const remove=await dispatchNativeGoFixture(app,gateway,actor,operation,{...input,disconnectOAuth:true,deleteQBCustomers:true});
  expect(JSON.stringify(remove.plan)).toContain(connection.id);expect(JSON.stringify(remove.plan)).not.toContain('fixture-private');
  await remove.go(challenge).expect(200);await remove.go(challenge).expect(200);
  expect(await customer(mapped.id)).toBeUndefined();expect(await customer(manual.id)).toBeDefined();expect((await customer(remote.id)).externalAccountingId).toBe('fixture-1');
  expect(await db.select().from(oauthConnections).where(eq(oauthConnections.id,connection.id))).toHaveLength(0);
});

test('large native HTTP reset rolls back every page on a late audit failure and safely replays a committed request',async()=>{
  const path='/api/admin/org/reset', body={...input,...challenge,acknowledged:true,requestKey:randomUUID()};
  const [collision]=await audit(other,'fixture.foreign');
  const [pill]=await db.insert(orderStatusPills).values({organizationId:org,stateScope:'open',key:'fixture',name:'Fixture'}).returning();
  const [campaign]=await db.insert(invoiceEmailCampaigns).values({organizationId:org,idempotencyKey:randomUUID(),requestedInvoiceIds:[],selectedInvoiceCount:0}).returning();
  const [delivery]=await db.insert(invoiceEmailDeliveryJobs).values({organizationId:org,campaignId:campaign.id,statusOrderId:randomUUID(),statusEventId:randomUUID(),statusPillId:pill.id,deliveryType:'order_status',sendAfter:new Date(),invoiceVersion:1,recipientEmail:'fixture@example.invalid',recipientKey:randomUUID(),idempotencyKey:randomUUID()}).returning();
  const deliveryStatus=async()=>(await db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.id,delivery.id)))[0];
  await db.insert(auditLogs).values(Array.from({length:520},()=>({organizationId:org,actionType:'fixture.native',entityType:'organization',description:'fixture'})));
  const before=(await logs(org,'org.transactional_reset.completed')).length;
  const plan=await registry.preview('organization.resetTransactionalData',actor,input);
  expect(plan.preview.details.groups).toEqual(expect.arrayContaining([expect.objectContaining({table:'invoice_email_delivery_jobs',action:'update',count:1,fields:expect.objectContaining({status:'canceled'})})]));
  // A foreign tenant's audit ID cannot be read as this owner's receipt. Its PK
  // forces the *final* insert to fail after the native writer has consumed all pages.
  await request(app).post(path).send({...body,requestKey:collision.id}).expect(500);
  expect(await logs(org,'fixture.native')).toHaveLength(520);
  expect((await deliveryStatus()).status).toBe('queued');
  expect(await logs(org,'org.transactional_reset.completed')).toHaveLength(before);
  const first=await request(app).post(path).send(body).expect(200);
  expect(first.body.data.deletedCounts.auditLogs).toBe(520);
  expect(await deliveryStatus()).toMatchObject({status:'canceled',failureReason:'Status notification eligibility or rule changed.'});
  await audit(org,'fixture.after');
  expect((await request(app).post(path).send(body).expect(200)).body).toEqual(first.body);
  expect(await logs(org,'fixture.after')).toHaveLength(1);
  expect(await logs(org,'org.transactional_reset.completed')).toHaveLength(before+1);
  expect(await logs(other,'fixture.foreign')).toHaveLength(1);
});

test('confirmed owner deletion request transitions only to pending; the stub is not a registered operation',async()=>{
  expect(registry.coverage().flatMap(o=>o.transports).some(t=>t.path==='/api/admin/org/disable')).toBe(false);
  const review=await dispatchNativeGoFixture(app,gateway,actor,'organization.requestDeletion',{...input,reason:'fixture retirement'});
  await review.go(challenge).expect(200);
  const [row]=await db.select().from(organizations).where(eq(organizations.id,org));
  expect(row).toMatchObject({deleteState:'pending_delete',deleteRequestedByUserId:user,deleteReason:'fixture retirement'});
  expect(await logs(org,'org.delete.requested')).toHaveLength(1);expect(await logs(org,'dev.notify.org.delete.requested')).toHaveLength(1);
});
