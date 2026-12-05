import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import * as s from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const local=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!local || local!==process.env.DATABASE_URL || new URL(local).hostname!=='127.0.0.1') throw Error('Private loopback database required');

test('order gates: real staff handlers and persisted GO plans use the same SQL owners',async()=>{
  const org=randomUUID(), user=randomUUID(), other=randomUUID();
  await db.insert(s.organizations).values({id:org,slug:org,name:'Order gates'});
  await db.insert(s.users).values({id:user,email:`${user}@example.test`,role:'admin'});
  await db.insert(s.userOrganizations).values({organizationId:org,userId:user,role:'admin'});
  await db.insert(s.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  await db.insert(s.stations).values({id:randomUUID(),organizationId:org,key:'design',name:'Design',active:true});
  const [p]=await db.insert(s.products).values({organizationId:org,name:'Print',description:'Print'}).returning();
  async function fixture(){
    const [c]=await db.insert(s.customers).values({organizationId:org,companyName:'Fixture',email:'proof@example.test'}).returning();
    const [o]=await db.insert(s.orders).values({organizationId:org,customerId:c.id,createdByUserId:user,orderNumber:randomUUID(),state:'open',total:'25.00'} as any).returning();
    const [l]=await db.insert(s.orderLineItems).values({orderId:o.id,productId:p.id,description:'Fixture',quantity:1,unitPrice:'25',totalPrice:'25',workflowState:'new',status:'new',requiresDesign:true} as any).returning();
    return {o,l};
  }
  const http=await fixture(), go=await fixture();
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:req.get('x-other')?other:org,orgRole:req.get('x-role')||'admin',user:{id:user,accountType:req.get('x-portal')?'PORTAL_CUSTOMER':'STAFF'}});next();};
  const app=express();app.use(express.json());
  await (await import('../routes/orders.routes')).registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth});
  (await import('../routes/assistantExecution.routes')).registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth,assertInternalUser:()=>true});
  const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
  const actor={organizationId:org,userId:user,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const prepare=(op:string,args={})=>dispatchNativeGoFixture(app,gateway,actor,`orders.${op}`,{orderId:go.o.id,...args});
  const url=`/api/orders/${http.o.id}`;
  const writes=jest.spyOn(registry,'execute'), reads=jest.spyOn(registry,'read');
  const recipients=(await request(app).get(`${url}/proof-recipients`).expect(200)).body.data;
  expect(reads.mock.calls.at(-1)?.[0]).toBe('orders.proofRecipients');
  expect(recipients.defaultRecipient.email).toBe('proof@example.test');
  expect((await registry.readWithReceipt('orders.proofRecipients',actor,{orderId:http.o.id})).data).toEqual(recipients);
  await request(app).get(`${url}/proof-recipients`).set('x-other','1').expect(404);
  await request(app).get(`${url}/proof-recipients`).set('x-portal','1').expect(403);
  const policy={policy:'bypass',reason:'Approved exception'}, credit={reason:'Reviewed position',confirmed:true};
  await request(app).post(`${url}/credit-override`).set('x-role','staff').send(credit).expect(403);
  await request(app).post(`${url}/credit-override`).send({...credit,confirmed:false}).expect(400);
  await expect(registry.preview('orders.setProofPolicy',{...actor,organizationRole:'staff'},{orderId:http.o.id,...policy})).rejects.toThrow();
  await request(app).patch(`${url}/proof-policy`).send(policy).expect(200);
  expect(writes.mock.calls.at(-1)?.[0]).toBe('orders.setProofPolicy');
  const stale=await prepare('setProofPolicy',policy);
  await db.update(s.orders).set({proofApprovalOverrideReason:'changed'}).where(eq(s.orders.id,go.o.id));
  expect((await stale.go()).status).not.toBe(200);
  await (await prepare('setProofPolicy',policy)).go().expect(200);
  expect((await request(app).post(`${url}/credit-override`).send(credit).expect(200)).body.creditHold.overrideApplied).toBe(true);
  expect(writes.mock.calls.at(-1)?.[0]).toBe('orders.overrideProductionCredit');
  const staleCredit=await prepare('overrideProductionCredit',credit);
  await db.update(s.orders).set({total:'26.00'}).where(eq(s.orders.id,go.o.id));
  expect((await staleCredit.go()).status).not.toBe(200);
  await db.update(s.orders).set({total:'25.00'}).where(eq(s.orders.id,go.o.id));
  const release=await prepare('overrideProductionCredit',credit);await release.go().expect(200);await release.go().expect(200);
  const result=(await request(app).post(`${url}/route-eligible-line-items`).send({}).expect(200)).body.data.routingResult;
  expect(writes.mock.calls.at(-1)?.[0]).toBe('orders.routeEligibleLineItems');
  expect(result).toEqual([{lineItemId:http.l.id,status:'routed',destination:'Design'}]);
  const staleRouting=await prepare('routeEligibleLineItems');
  await db.update(s.orderLineItems).set({quantity:2}).where(eq(s.orderLineItems.id,go.l.id));
  expect((await staleRouting.go()).status).not.toBe(200);
  const routing=await prepare('routeEligibleLineItems');await routing.go().expect(200);await routing.go().expect(200);
  for(const {o,l} of [http,go]){
    const [line]=await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.id,l.id));expect(line.workflowState).toBe('needs_design');
    const audits=await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId,o.id));
    expect(audits.filter(x=>x.actionType==='order_production_credit_override').map(x=>x.newValues)).toEqual([expect.objectContaining({orderTotalCents:2500,reason:credit.reason,confirmed:true})]);
    expect(audits.find(x=>x.actionType==='UPDATE')?.newValues).toMatchObject({proofApprovalPolicyOverride:'bypass',proofApprovalOverrideReason:policy.reason,proofApprovalOverrideByUserId:user});
    const routes=await db.select().from(s.orderAuditLog).where(eq(s.orderAuditLog.orderId,o.id));expect(routes.filter(x=>x.actionType==='route_after_save')).toHaveLength(1);
  }
},120000);
