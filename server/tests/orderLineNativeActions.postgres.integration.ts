import {randomUUID} from 'node:crypto';
import {beforeAll,test,expect,jest} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {eq} from 'drizzle-orm';
import * as s from '@shared/schema';
import {db} from '../db';
import {registerOrderRoutes} from '../routes/orders.routes';
import {registerAssistantExecutionRoutes} from '../routes/assistantExecution.routes';
import {staffOperationsFor} from '../operations';
import {createCleanCapabilityGateway} from '../services/assistant/cleanCapabilityGateway';
import {dispatchNativeGoFixture} from './helpers/nativeGoFixture';
import {safeTestDatabaseUrl} from './helpers/safeTestDatabase';

const url=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if(!url||url!==process.env.DATABASE_URL||new URL(url).hostname!=='127.0.0.1')throw Error('Dedicated loopback PostgreSQL required');
const org=randomUUID(),user=randomUUID(),foreign=randomUUID(),app=express();app.use(express.json());
let role='admin',tenant=org,productId:string,customerId:string;
const actor={organizationId:org,userId:user,organizationRole:'admin',permissions:['assistant.internal_staff']};
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:tenant,orgRole:role,user:{id:user,role:'admin',accountType:'STAFF'}});next();};
const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
beforeAll(async()=>{
 await db.insert(s.organizations).values([org,foreign].map(id=>({id,slug:id,name:'Line action test',settings:{preferences:{proofing:{policy:'manual_requested_only' as const}}}})));
 await db.insert(s.users).values({id:user,email:`${user}@example.test`,role:'admin'});
 await db.insert(s.userOrganizations).values([org,foreign].map(organizationId=>({organizationId,userId:user,role:'admin' as const})));
 await db.insert(s.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
 [{id:customerId}]=await db.insert(s.customers).values({organizationId:org,companyName:'Fixture'}).returning();
 [{id:productId}]=await db.insert(s.products).values({organizationId:org,name:'Fixture poster',description:'Fixture',requiresProductionJob:true,workflowIntent:'standard_production',requiresProofApproval:false,isTaxable:true,isActive:true}).returning();
 const [tree]=await db.insert(s.pbv2TreeVersions).values({organizationId:org,productId,status:'ACTIVE',schemaVersion:2,treeJson:{schemaVersion:2,status:'ACTIVE',rootNodeIds:[],nodes:{},edges:[],meta:{pricingV2:{base:{perPieceCents:1000}}}}}).returning();
 await db.update(s.products).set({pbv2ActiveTreeVersionId:tree.id}).where(eq(s.products.id,productId));
 await db.insert(s.stations).values(['flatbed','fulfillment','prepress'].map(key=>({id:randomUUID(),organizationId:org,key,name:key,active:true})));
 await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
});

const names=['createLine','removeLine','correctivelyRemoveLine','bypassLineProduction','restoreLineProduction','reconcileLineProductionConflict','setLineTaxability','setTaxTreatment'] as const;
test.each(names)('%s: organization authority, post-write rollback, GO and replay',async name=>{
 role='admin';tenant=org;
 const [order]=await db.insert(s.orders).values({organizationId:org,customerId,createdByUserId:user,orderNumber:randomUUID(),status:'new',state:'open',total:'10',subtotal:'10'}).returning();
 const bypassed=name==='restoreLineProduction'||name==='reconcileLineProductionConflict';
 const [line]=await db.insert(s.orderLineItems).values({orderId:order.id,productId,description:'Fixture line',quantity:1,productType:'flatbed',unitPrice:'10',totalPrice:'10',productionBypassed:bypassed,status:'new',workflowState:bypassed?'no_production_required':'new'}).returning();
 const jobId=randomUUID();if(name==='correctivelyRemoveLine'||name==='reconcileLineProductionConflict')await db.insert(s.productionJobs).values({id:jobId,organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:'flatbed',stepKey:'queued',status:'in_progress',startedAt:new Date()});
 const add={orderId:order.id,productId,description:'New fixture',productType:'flatbed',quantity:2,width:10,height:10,unitPrice:0,totalPrice:0};
 const paths={createLine:['post','/api/order-line-items',add,{line:add}],removeLine:['delete',`/api/order-line-items/${line.id}`,{},{lineItemId:line.id}],correctivelyRemoveLine:['post',`/api/order-line-items/${line.id}/corrective-remove`,{reason:'duplicate'},{lineItemId:line.id}],bypassLineProduction:['post',`/api/order-line-items/${line.id}/production-bypass`,{reason:'unneeded'},{lineItemId:line.id}],restoreLineProduction:['post',`/api/order-line-items/${line.id}/restore-production`,{reason:'needed'},{lineItemId:line.id}],reconcileLineProductionConflict:['post',`/api/orders/${order.id}/production-bypass-conflict/reconcile`,{reason:'unneeded',lineItemId:line.id,jobId,resolution:'production_not_required'},{orderId:order.id}],setLineTaxability:['patch',`/api/order-line-items/${line.id}/taxability`,{taxabilityOverride:false},{lineItemId:line.id}],setTaxTreatment:['patch',`/api/orders/${order.id}/tax-treatment`,{mode:'rate',rate:0.15,reason:'fixture rate'},{orderId:order.id}]} as const;
 const [method,path,body,params]=paths[name];const input=name==='createLine'?params:{...body,...params};const id=`orders.${name}`;
 const native=()=>request(app)[method](path).set('Idempotency-Key',`${Date.now()}:${randomUUID()}`).send(body);
 const snapshot=async()=>({lines:await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.orderId,order.id)).orderBy(s.orderLineItems.id),order:await db.select().from(s.orders).where(eq(s.orders.id,order.id)),jobs:await db.select().from(s.productionJobs).where(eq(s.productionJobs.orderId,order.id)).orderBy(s.productionJobs.id),audit:await db.select().from(s.orderAuditLog).where(eq(s.orderAuditLog.orderId,order.id)).orderBy(s.orderAuditLog.id),events:await db.select().from(s.productionEvents).where(eq(s.productionEvents.orderId,order.id)).orderBy(s.productionEvents.id)});
 const before=await snapshot();role='employee';expect([403,404]).toContain((await native()).status);role='admin';tenant=foreign;await native().expect(404);tenant=org;
 const review=()=>dispatchNativeGoFixture(app,gateway,actor,id,input);
 const denied=await review();role='employee';expect((await denied.go()).status).not.toBe(200);role='admin';
 const stale=await review();
 // Change an actual reviewed field, not the proposal or its token.
 if(name==='bypassLineProduction')await db.update(s.orderLineItems).set({requiresPrepress:!line.requiresPrepress}).where(eq(s.orderLineItems.id,line.id));
 else if(name==='reconcileLineProductionConflict')await db.update(s.productionJobs).set({stepKey:'changed',updatedAt:new Date()}).where(eq(s.productionJobs.id,jobId));
 else await db.update(s.orderLineItems).set({description:'Changed after review',updatedAt:new Date()}).where(eq(s.orderLineItems.id,line.id));
 expect((await stale.go()).status).not.toBe(200);
 await db.update(s.orderLineItems).set({description:line.description,updatedAt:line.updatedAt,requiresPrepress:line.requiresPrepress}).where(eq(s.orderLineItems.id,line.id));
 if(name==='reconcileLineProductionConflict')await db.update(s.productionJobs).set({stepKey:before.jobs[0].stepKey,updatedAt:before.jobs[0].updatedAt}).where(eq(s.productionJobs.id,jobId));
 const rollback=await review();const execute=registry.execute.bind(registry);let writes=0;
 let writerFailure:unknown;
 const spy=jest.spyOn(registry,'execute').mockImplementation(async(...p)=>{let result;try{result=await execute(...p);}catch(error){writerFailure=error;throw error;}if(p[0]===id){writes++;throw Error('Injected after line action');}return result;});
 try{expect((await native()).status).toBeGreaterThanOrEqual(400);if(writerFailure)throw writerFailure;expect(await snapshot()).toEqual(before);expect((await rollback.go()).status).not.toBe(200);if(writerFailure)throw writerFailure;expect(writes).toBe(2);expect(await snapshot()).toEqual(before);}finally{spy.mockRestore();}
 const final=await review();await final.go().expect(200);const committed=await snapshot();expect(committed).not.toEqual(before);await final.go().expect(200);expect(await snapshot()).toEqual(committed);
 if(name==='removeLine')expect(committed.lines).toHaveLength(0);
 if(name==='createLine')expect(committed.lines).toHaveLength(2);
 if(name==='bypassLineProduction'||name==='restoreLineProduction')expect(committed.lines[0].productionBypassed).toBe(!bypassed);
 if(name==='correctivelyRemoveLine'||name==='reconcileLineProductionConflict')expect(committed.jobs[0].status).toBe('canceled');
 if(name==='setLineTaxability')expect(committed.lines[0].taxabilityOverride).toBe(false);
 if(name==='setTaxTreatment')expect(Number(committed.order[0].taxAmount)).toBe(1.5);
 if(name==='createLine'){
   const key=`${Date.now()}:${randomUUID()}`;
   const post=()=>request(app).post(path).set('Idempotency-Key',key).send(add);
   const created=await post().expect(200);const replay=await post().expect(200);
   expect(replay.body.id).toBe(created.body.id);expect((await snapshot()).lines).toHaveLength(3);
 }
},120000);

test('ordinary removal preserves completed production history; active ownership blocks bypass and ordinary delete',async()=>{
 role='admin';tenant=org;
 const [order]=await db.insert(s.orders).values({organizationId:org,customerId,createdByUserId:user,orderNumber:randomUUID(),state:'open',status:'new'}).returning();
 const [line]=await db.insert(s.orderLineItems).values({orderId:order.id,productId,description:'Historical line',quantity:1,productType:'flatbed',unitPrice:'10',totalPrice:'10'}).returning();
 const [job]=await db.insert(s.productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:'flatbed',stepKey:'queued',status:'in_progress',startedAt:new Date()}).returning();
 const path=`/api/order-line-items/${line.id}`;
 await request(app).post(`${path}/production-bypass`).send({reason:'must not bypass owner'}).expect(409);
 await request(app).delete(path).expect(409);
 await db.update(s.productionJobs).set({status:'done',completedAt:new Date()}).where(eq(s.productionJobs.id,job.id));
 const result=await request(app).delete(path).expect(200);expect(result.body.removalMode).toBe('historical_cancellation');
 expect((await db.select().from(s.orderLineItems).where(eq(s.orderLineItems.id,line.id)))[0].status).toBe('canceled');
 expect((await db.select().from(s.productionJobs).where(eq(s.productionJobs.id,job.id)))[0].status).toBe('done');
});

test('PBV2 rollup is a scoped staff read',async()=>{
 role='employee';tenant=org;const [order]=await db.select().from(s.orders).where(eq(s.orders.organizationId,org)).limit(1);
 const path=`/api/orders/${order.id}/pbv2/rollup`;const response=await request(app).get(path).expect(200);expect(await registry.read('orders.pbv2Rollup',actor,{orderId:order.id})).toEqual(response.body);
 tenant=foreign;await request(app).get(path).expect(404);tenant=org;
});
