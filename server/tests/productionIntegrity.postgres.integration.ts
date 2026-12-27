import { getTimerStateForJob } from "../routes/production.shared";
import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import { organizations, users, customers, products, orders, orderLineItems, productionJobs, productionRuns, productionRunMembers, productionEvents, auditLogs, stations, productionStationSteps, prepressSessions, lineItemFiles } from '@shared/schema';
import { canonicalProductionOperations } from '../services/canonicalProductionOperations';
import { recordProductionRunOutcome, transitionProductionRun } from '../services/productionRunService';
import { registerProductionJobsRoutes } from '../routes/productionJobs.routes';
import { updateProductionJobStatusWorkflow } from '../services/productionJobStatusWorkflow';
import { completeProductionJobWorkflow } from '../services/productionJobCompletion';
import { staffOperationsFor } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { orderStatusPills, orderStatusEvents, invoiceEmailDeliveryJobs, inventoryReservations, inventoryAdjustments, materials, userOrganizations, organizationAiSettings } from '@shared/schema';
import { statusNotificationRulesSchema } from '@shared/statusNotifications';
import { seedDefaultPillsForOrg } from '../services/orderStatusPillService';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';

const org=randomUUID(), otherOrg=randomUUID(), actor=randomUUID();
let customer:string, product:string, runNumber=0;
const app=express();app.use(express.json());
beforeAll(async()=>{
  await db.insert(organizations).values([org,otherOrg].map(id=>({id,name:'Synthetic production integrity',slug:id,settings:{preferences:{proofing:{policy:'manual_requested_only' as const}}}})));
  await db.insert(users).values({id:actor,email:`${actor}@example.invalid`,role:'admin'});
  [{id:customer}]=await db.insert(customers).values({organizationId:org,companyName:'Synthetic production buyer',creditLimit:'100000',creditLimitConfiguredAt:new Date()}).returning();
  [{id:product}]=await db.insert(products).values({organizationId:org,name:'Synthetic physical product',description:'QA only',requiresProductionJob:true,requiresProofApproval:false,isActive:true}).returning();
  await db.insert(stations).values(['roll','prepress','design','fulfillment'].map(key=>({id:randomUUID(),organizationId:org,key,name:key,active:true})));
  await db.insert(productionStationSteps).values({organizationId:org,stationKey:'roll',key:'queued',label:'Queued',sortOrder:0,active:true,triggers:[{type:'on_complete_route',config:{stationKey:'fulfillment',stepKey:'fulfillment'}}]});
  const auth=(req:any,_res:any,next:any)=>{req.organizationId=org;req.orgRole='admin';req.user={id:actor,role:'admin'};next();};
  const {registerPrepressQueueRoutes}=await import('../routes/prepress.routes');
  registerPrepressQueueRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth,assertInternalUser:()=>true});
  registerProductionJobsRoutes(app, { isAuthenticated: auth, tenantContext: auth, isAdminOrOwner: auth, assertInternalUser: () => true });
  registerAssistantExecutionRoutes(app, { isAuthenticated: auth, tenantContext: auth });
},120000);
afterAll(async()=>{await pool.end();});

async function fixture(sibling=false,station='roll') {
  const [order]=await db.insert(orders).values({organizationId:org,customerId:customer,createdByUserId:actor,orderNumber:`QA-${randomUUID()}`,state:'open',status:'in_production'}).returning();
  const [line]=await db.insert(orderLineItems).values({orderId:order.id,productId:product,description:'Synthetic production',quantity:100,unitPrice:'1',totalPrice:'100',workflowState:'in_production',status:'in_production',requiresPrepress:false,requiresDesign:false,requiresProofApproval:false,productType:'wide_roll'}).returning();
  const [job]=await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:station,stepKey:station==='roll'?'queued':station,status:'in_progress',startedAt:new Date()}).returning();
  const [run]=await db.insert(productionRuns).values({organizationId:org,runNumber:++runNumber,stationKey:station,status:'in_production',startedAt:new Date(),createdByUserId:actor,productionFileStrategy:'rip_managed'}).returning();
  const [member]=await db.insert(productionRunMembers).values({organizationId:org,productionRunId:run.id,productionJobId:job.id,orderLineItemId:line.id,allocatedQuantity:100,remainingQuantity:100}).returning();
  let siblingId:string|undefined;
  if(sibling){const [row]=await db.insert(orderLineItems).values({orderId:order.id,productId:product,description:'Unfinished physical sibling without owner',quantity:1,unitPrice:'1',totalPrice:'1',workflowState:'ready_for_production',status:'in_production'}).returning();siblingId=row.id;}
  return {order,line,job,run,member,siblingId};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
test('native job contracts share queue, actor, tenant, transaction and transition behavior with staff routes', async () => {
  const f = await fixture();
  const registry = staffOperationsFor(app);
  const who = { userId: actor, organizationId: org, organizationRole: 'admin', permissions: [] };
  const input = { jobId: f.job.id };
  const execute = (id: string, identity = who) => withOperationalEventScope(() =>
    db.transaction(tx => registry.execute(`production.jobs.${id}`, identity, input, tx)));
  await expect(execute('pause')).rejects.toMatchObject({ code: 'PRODUCTION_ACTIVE_RUN' });
  await expect(execute('pause', { ...who, organizationId: otherOrg })).rejects.toMatchObject({ statusCode: 404 });
  await expect(execute('pause', { ...who, organizationRole: '' })).rejects.toMatchObject({ status: 403 });
  expect(await registry.inspect('production.jobs.complete', who)).toMatchObject({ kind: 'protected' });
  await db.delete(productionRunMembers).where(eq(productionRunMembers.id, f.member.id));
  await db.update(productionJobs).set({ status: 'queued', startedAt: null }).where(eq(productionJobs.id, f.job.id));
  const path = `/api/production/jobs/${f.job.id}`;
  await request(app).post(`${path}/complete`).send({}).expect(400);
  expect((await request(app).post(`${path}/start`).send({ actorUserId: otherOrg }).expect(200)).body.data.status).toBe('in_progress');
  await expect(withOperationalEventScope(() => db.transaction(async tx => {
    await registry.execute('production.jobs.pause', who, input, tx);
    throw new Error('rollback check');
  }))).rejects.toThrow('rollback check');
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, f.job.id)))[0]).toMatchObject({ status: 'in_progress' });
  expect(await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, f.job.id))).toEqual([expect.objectContaining({ type: 'timer_started', actorUserId: actor })]);
  expect((await request(app).post(`${path}/stop`).send({}).expect(200)).body.data.status).toBe('paused');
  const queue = await request(app).get('/api/production/jobs').query({ orderId: f.order.id, status: 'paused' }).expect(200);
  expect(queue.body.data).toEqual([expect.objectContaining({ id: f.job.id, status: 'paused' })]);
  expect((await request(app).post(`${path}/complete`).send({}).expect(200)).body.data.status).toBe('done');
  const restored = await request(app).post(`/api/production-jobs/${f.job.id}/undo-complete`).send({ reason: 'station correction' }).expect(200);
  expect(restored.body.data.job).toMatchObject({ status: 'paused', restoredByUserId: actor, restoreReason: 'station correction' });
  expect(restored.body.data.canceledFulfillmentJobIds).toHaveLength(1);
  await request(app).post(`${path}/undo-complete`).send({}).expect(409);
});
test('human confirmation binds material usage, route and undo successor; native and confirmed completion enqueue once', async () => {
  await db.insert(userOrganizations).values({ organizationId: org, userId: actor, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: org, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  await seedDefaultPillsForOrg(org);
  await db.update(orderStatusPills).set({notificationRules: statusNotificationRulesSchema.parse({staff_email: {enabled:true, template:'staff_status', delaySeconds:37}})})
    .where(and(eq(orderStatusPills.organizationId, org), eq(orderStatusPills.key, 'fulfillment')));
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({vision:false, staffOperations:registry});
  const who = {userId:actor, organizationId:org, organizationRole:'admin', permissions:['assistant.internal_staff']};
  for (const confirmed of [false,true]) {
    const f = await fixture();
    const input = { jobId:f.job.id }, base = `/api/production/jobs/${f.job.id}`;
    const review = (action:string) => dispatchNativeGoFixture(app,gateway,who,`production.jobs.${action}`,input);
    await db.delete(productionRunMembers).where(eq(productionRunMembers.id,f.member.id));
    await db.update(productionJobs).set({status:'queued',startedAt:null}).where(eq(productionJobs.id,f.job.id));
    if (confirmed) { const start = await review('start'); await start.go().expect(200); await start.go().expect(200); }
    else await request(app).post(`${base}/start`).send({}).expect(200);
    const [material] = await db.insert(materials).values({ organizationId:org, name:'Synthetic substrate', sku:randomUUID(), type:'sheet',materialForm:'sheet',inventoryUnit:'sheet',costPerUnit:'1',stockQuantity:'10' }).returning();
    const [reserved] = await db.insert(inventoryReservations).values({organizationId:org,orderId:f.order.id,orderLineItemId:f.line.id,
      sourceType:'PBV2_MATERIAL',sourceKey:material.id,uom:'sheet',qty:'2',createdByUserId:actor}).returning();
    const deliveries = () => db.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.statusOrderId, f.order.id));
    const adjustments = () => db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, material.id));
    const orderEvents = () => db.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, f.order.id));
    if (confirmed) {
      await expect(registry.preview('production.jobs.complete',{...who,organizationId:otherOrg},input)).rejects.toMatchObject({status:404});
      const stale = await review('complete');
      await db.update(inventoryReservations).set({qty:'3'}).where(eq(inventoryReservations.id,reserved.id));
      await stale.go().expect(409);
      const routeStale = await review('complete');
      const [step] = await db.update(productionStationSteps).set({ triggers: [{type:'on_complete_route',config:{stationKey:'roll',stepKey:'finish'}}] }).where(and(eq(productionStationSteps.organizationId,org),eq(productionStationSteps.stationKey,'roll'))).returning();
      await routeStale.go().expect(409);
      await db.update(productionStationSteps).set({ triggers: [{type:'on_complete_route',config:{stationKey:'fulfillment',stepKey:'fulfillment'}}] }).where(eq(productionStationSteps.id,step.id));
      const valid = await review('complete');
      expect(JSON.stringify(valid.plan)).toContain(material.id);
      expect(await adjustments()).toHaveLength(0);
      expect(await deliveries()).toHaveLength(0);
      await valid.go().expect(200); await valid.go().expect(200);
    } else {
      // The same transaction runs to completion, including notification enqueue,
      // but neither a second connection nor a later worker can see rolled-back effects.
      await expect(withOperationalEventScope(() => db.transaction(async tx => {
        await registry.execute('production.jobs.complete',who,input,tx);
        expect(await deliveries()).toHaveLength(0);
        expect(await tx.select().from(invoiceEmailDeliveryJobs).where(eq(invoiceEmailDeliveryJobs.statusOrderId,f.order.id))).toHaveLength(1);
        throw new Error('abort completed transaction');
      }))).rejects.toThrow('abort completed transaction');
      expect(await adjustments()).toHaveLength(0); expect(await orderEvents()).toHaveLength(0);
      await request(app).post(`${base}/complete`).send({}).expect(200); await request(app).post(`${base}/complete`).send({}).expect(200);
    }
    const [event] = await orderEvents();
    expect(await orderEvents()).toHaveLength(1);
    expect(event).toMatchObject({notificationEvaluated:true, changedByUserId:actor, toStatusKey:'fulfillment'});
    expect(await deliveries()).toEqual([expect.objectContaining({statusEventId:event.id,deliveryType:'order_status',status:'queued'})]);
    expect((await adjustments()).map(row=>Number(row.quantityChange))).toEqual([confirmed ? -3 : -2]);
    const [successor] = await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId,f.line.id),eq(productionJobs.stationKey,'fulfillment')));
    expect(successor.status).toBe('queued');
    if (confirmed) {
      const stale = await review('undo');
      await db.update(productionJobs).set({status:'in_progress'}).where(eq(productionJobs.id,successor.id));
      await stale.go().expect(409);
      const valid = await review('undo');
      expect(JSON.stringify(valid.plan)).toContain(successor.id);
      await valid.go().expect(200); await valid.go().expect(200);
      expect((await db.select().from(productionJobs).where(eq(productionJobs.id,successor.id)))[0].status).toBe('canceled');
      expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0].status).toBe('in_progress');
    }
  }
});
const outcome=(f:Fixture,successfulQuantity:number,key=randomUUID(),organizationId=org)=>recordProductionRunOutcome({organizationId,runId:f.run.id,actorUserId:actor,idempotencyKey:key,members:[{memberId:f.member.id,successfulQuantity}]});
const savedMember=async(f:Fixture)=>(await db.select().from(productionRunMembers).where(eq(productionRunMembers.id,f.member.id)))[0];
const events=async(f:Fixture)=>(await db.select().from(productionEvents).where(eq(productionEvents.productionJobId,f.job.id))).filter(row=>(row.payload as any)?.eventType==='production_run_member_outcome_recorded');

/** Real row-lock gate: old code reads both stale member snapshots before writes;
 * fixed code waits on the run BEFORE taking either snapshot. No service mocks. */
async function concurrent(f:Fixture,first:()=>Promise<unknown>,second:()=>Promise<unknown>){
  const gate=await pool.connect();const tasks:Promise<PromiseSettledResult<unknown>>[]=[];
  const launch=(fn:()=>Promise<unknown>)=>tasks.push(fn().then(value=>({status:'fulfilled' as const,value}),reason=>({status:'rejected' as const,reason})));
  async function waitForBlocked(count:number){
    const until=Date.now()+6000;
    while(Date.now()<until){const result=await pool.query("select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and pid<>pg_backend_pid() and query like '%production_%'");if(result.rows[0].n>=count)return;await new Promise(resolve=>setTimeout(resolve,20));}
    throw new Error(`Expected ${count} real PostgreSQL lock waiters`);
  }
  await gate.query('BEGIN');
  try{
    await gate.query('select id from production_runs where id=$1 for update',[f.run.id]);
    launch(first);await waitForBlocked(1);launch(second);await waitForBlocked(2);
  }finally{await gate.query('COMMIT');gate.release();}
  return Promise.all(tasks);
}

test('concurrent 50 then 20 outcomes cannot overwrite confirmed 50 pieces',async()=>{
  const f=await fixture();const results=await concurrent(f,()=>outcome(f,50),()=>outcome(f,20));
  expect((await savedMember(f)).completedQuantity).toBe(50);
  expect(results.map(r=>r.status)).toEqual(['fulfilled','rejected']);
  expect((results[1] as PromiseRejectedResult).reason.code).toBe('PRODUCTION_RUN_OUTCOME_CONFIRMED');
  expect(await savedMember(f)).toMatchObject({successfulQuantity:50,completedQuantity:50,remainingQuantity:50});expect(await events(f)).toHaveLength(1);
});
test('concurrent duplicate retries emit one outcome and one audit record',async()=>{
  const f=await fixture(),key=randomUUID();const results=await concurrent(f,()=>outcome(f,50,key),()=>outcome(f,50,key));
  expect(results.every(r=>r.status==='fulfilled')).toBe(true);expect(await events(f)).toHaveLength(1);
  expect(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId,f.run.id),eq(auditLogs.organizationId,org)))).toHaveLength(1);
});
test.each(['design','prepress'])('generic %s completion rejects before changing ownership, timers, evidence or history',async station=>{
  const f=await fixture(false,station);await db.update(orderLineItems).set({workflowState:station==='design'?'in_design':'in_prepress'}).where(eq(orderLineItems.id,f.line.id));
  await expect(db.transaction(tx=>completeProductionJobWorkflow(tx,{organizationId:org,userId:actor,jobId:f.job.id,skipProduction:false}))).rejects.toMatchObject({statusCode:409,code:'PRODUCTION_MANAGED_COMPLETION_REQUIRED'});
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0]).toMatchObject({status:'in_progress',completedAt:null,totalSeconds:0});
  expect(await db.select().from(productionEvents).where(eq(productionEvents.productionJobId,f.job.id))).toHaveLength(0);
});
test('completed run leaves unfinished physical sibling actionable instead of marking Order shipment-ready',async()=>{
  const f=await fixture(true);await outcome(f,100);
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toMatchObject({state:'open',status:'in_production',productionCompletedAt:null});
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id,f.line.id)))[0]).toMatchObject({workflowState:'completed',status:'complete'});
  const successors=await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId,f.line.id),eq(productionJobs.stationKey,'fulfillment')));expect(successors).toHaveLength(1);
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id,f.siblingId!)))[0].workflowState).toBe('ready_for_production');
});
test('fully completed Order hands off once; duplicate completion never duplicates the Fulfillment owner',async()=>{
  const f=await fixture(),key=randomUUID();await outcome(f,100,key);await outcome(f,100,key);
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toMatchObject({state:'production_complete',status:'ready_for_shipment',routingTarget:'fulfillment'});
  expect(await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId,f.line.id),eq(productionJobs.stationKey,'fulfillment')))).toHaveLength(1);expect(await events(f)).toHaveLength(1);
});
test('invalid route rolls back member quantities, job completion, ownership and all side effects',async()=>{
  const f=await fixture(false,'unconfigured_qa');await expect(outcome(f,100)).rejects.toMatchObject({code:'PRODUCTION_RUN_COMPLETION_ROUTE_MISSING'});
  expect(await savedMember(f)).toMatchObject({completedQuantity:0,successfulQuantity:0,remainingQuantity:100,lastOutcomeIdempotencyKey:null});
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0].status).toBe('in_progress');expect(await events(f)).toHaveLength(0);
});
test('quantity bounds, confirmed damage and tenant boundaries remain enforced',async()=>{
  const f=await fixture();await expect(outcome(f,101)).rejects.toMatchObject({code:'PRODUCTION_RUN_OUTCOME_INVALID'});
  await expect(outcome(f,20,randomUUID(),otherOrg)).rejects.toMatchObject({code:'PRODUCTION_RUN_NOT_FOUND'});
  await recordProductionRunOutcome({organizationId:org,runId:f.run.id,actorUserId:actor,members:[{memberId:f.member.id,successfulQuantity:30,damagedQuantity:10}]});
  await expect(outcome(f,40)).rejects.toMatchObject({code:'PRODUCTION_RUN_OUTCOME_CONFIRMED'});expect(await savedMember(f)).toMatchObject({successfulQuantity:30,damagedQuantity:10});
});


test('canonical Prepress Send to Print still hands off ownership, final-file identity and history',async()=>{
  const f=await fixture(false,'prepress');
  await db.delete(productionRunMembers).where(eq(productionRunMembers.id,f.member.id));await db.delete(productionRuns).where(eq(productionRuns.id,f.run.id));
  await db.update(orderLineItems).set({workflowState:'in_prepress',requiresPrepress:true}).where(eq(orderLineItems.id,f.line.id));
  const [session]=await db.insert(prepressSessions).values({organizationId:org,orderId:f.order.id,lineItemId:f.line.id,status:'complete',startedByUserId:actor,lockOwnerUserId:actor,completedByUserId:actor,completedAt:new Date()}).returning();
  const [file]=await db.insert(lineItemFiles).values({organizationId:org,orderId:f.order.id,lineItemId:f.line.id,prepressSessionId:session.id,role:'final',status:'active',storagePath:'synthetic/never-read.pdf',originalFilename:'synthetic-final.pdf',mimeType:'application/pdf',sizeBytes:1,createdByUserId:actor}).returning();
  const result=await request(app).post(`/api/prepress/line-item/${f.line.id}/send-to-print`).send({});
  expect(result.body.error??result.status).toBe(200);
  const jobs=await db.select().from(productionJobs).where(eq(productionJobs.lineItemId,f.line.id));
  expect(jobs.find(job=>job.id===f.job.id)?.status).toBe('done');
  expect(jobs.filter(job=>!['done','void','canceled','cancelled'].includes(job.status))).toEqual([expect.objectContaining({id:result.body.productionJobId,stationKey:'roll',status:'queued'})]);
  expect((await db.select().from(lineItemFiles).where(eq(lineItemFiles.id,file.id)))[0]).toMatchObject({lineItemId:f.line.id,prepressSessionId:session.id,status:'active'});
  expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id,f.line.id)))[0].workflowState).toBe('ready_for_production');
});
test('legacy confirmed completion cannot regress when successfulQuantity was not initialized',async()=>{
  const f=await fixture();await db.update(productionRunMembers).set({completedQuantity:50,successfulQuantity:0,remainingQuantity:50}).where(eq(productionRunMembers.id,f.member.id));
  await expect(outcome(f,20)).rejects.toMatchObject({code:'PRODUCTION_RUN_OUTCOME_CONFIRMED'});expect((await savedMember(f)).completedQuantity).toBe(50);
});
test('concurrent increasing outcomes remain valid and preserve the highest confirmed quantity',async()=>{
  const f=await fixture();const results=await concurrent(f,()=>outcome(f,20),()=>outcome(f,50));
  expect(results.every(result=>result.status==='fulfilled')).toBe(true);expect(await savedMember(f)).toMatchObject({completedQuantity:50,successfulQuantity:50,remainingQuantity:50});expect(await events(f)).toHaveLength(2);
});
test('completed physical sibling permits normal handoff while active sibling remains protected',async()=>{
  const completed=await fixture(true);await db.update(orderLineItems).set({workflowState:'completed',status:'complete'}).where(eq(orderLineItems.id,completed.siblingId!));
  await outcome(completed,100);expect((await db.select().from(orders).where(eq(orders.id,completed.order.id)))[0].status).toBe('ready_for_shipment');
  const active=await fixture(true);await db.insert(productionJobs).values({organizationId:org,orderId:active.order.id,lineItemId:active.siblingId!,stationKey:'roll',stepKey:'queued',status:'queued'});
  await outcome(active,100);expect((await db.select().from(orders).where(eq(orders.id,active.order.id)))[0].status).toBe('in_production');
});
test('Complete as Planned retries preserve the same single canonical Fulfillment handoff',async()=>{
  const f=await fixture();await transitionProductionRun({organizationId:org,actorUserId:actor,runId:f.run.id,action:'complete'});
  await transitionProductionRun({organizationId:org,actorUserId:actor,runId:f.run.id,action:'complete'});
  expect(await savedMember(f)).toMatchObject({completedQuantity:100,outcomeStatus:'completed'});expect(await events(f)).toHaveLength(1);
  expect(await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId,f.line.id),eq(productionJobs.stationKey,'fulfillment')))).toHaveLength(1);
});


test('legacy Prepress step ownership and Proofing cannot bypass canonical handoff through generic completion',async()=>{
  for(const station of ['roll','proofing']){
    const f=await fixture(false,station);if(station==='roll')await db.update(productionJobs).set({stepKey:'prepress'}).where(eq(productionJobs.id,f.job.id));
    await expect(db.transaction(tx=>completeProductionJobWorkflow(tx,{organizationId:org,userId:actor,jobId:f.job.id,skipProduction:true}))).rejects.toMatchObject({code:'PRODUCTION_MANAGED_COMPLETION_REQUIRED'});
    expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0]).toMatchObject({status:'in_progress',completedAt:null});
  }
});
test('generic completion cannot act on another tenant job or change its history',async()=>{
  const f=await fixture();await expect(db.transaction(tx=>completeProductionJobWorkflow(tx,{organizationId:otherOrg,userId:actor,jobId:f.job.id,skipProduction:true}))).rejects.toMatchObject({statusCode:404});
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0].status).toBe('in_progress');expect(await events(f)).toHaveLength(0);
});

test('ordinary roll jobs pause and resume with exactly one timer event per concurrent request', async () => {
  const f = await fixture();
  const action = { organizationId: org, jobId: f.job.id, actorUserId: actor };
  await expect(canonicalProductionOperations.stopJobTimer(action)).rejects.toMatchObject({ code: 'PRODUCTION_ACTIVE_RUN' });
  await expect(db.transaction(tx => completeProductionJobWorkflow(tx, {
    organizationId: org, jobId: f.job.id, userId: actor, skipProduction: false,
  }))).rejects.toMatchObject({ code: 'PRODUCTION_ACTIVE_RUN' });
  await db.delete(productionRunMembers).where(eq(productionRunMembers.id, f.member.id));
  await db.delete(productionRuns).where(eq(productionRuns.id, f.run.id));
  await db.update(productionJobs).set({ status: 'queued', startedAt: null }).where(eq(productionJobs.id, f.job.id));
  expect(await canonicalProductionOperations.startJob(action)).toMatchObject({ status: 'in_progress' });
  await db.transaction(async tx => {
    // Begin the resume transaction before the stop commits. Its timer event
    // must still be newer than the stop once it can run.
    await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, f.order.id));
    await new Promise(resolve => setTimeout(resolve, 15));
    const paused = await Promise.all([canonicalProductionOperations.stopJobTimer(action), canonicalProductionOperations.stopJobTimer(action)]);
    expect(paused.every(job => job.status === 'paused')).toBe(true);
    expect(await canonicalProductionOperations.startJobInTransaction(tx, action)).toMatchObject({ status: 'in_progress' });
  });
  expect(await getTimerStateForJob(org, f.job.id)).toMatchObject({ isRunning: true });
  expect((await db.select().from(orders).where(eq(orders.id, f.order.id)))[0]).toMatchObject({ productionCompletedAt: null, status: 'in_production' });
  expect(await canonicalProductionOperations.startJob(action)).toMatchObject({ status: 'in_progress' });
  const history = await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, f.job.id));
  expect(history.filter(event => event.type === 'timer_started')).toHaveLength(2);
  expect(history.filter(event => event.type === 'timer_stopped')).toEqual([expect.objectContaining({ actorUserId: actor })]);
  expect(history.filter(event => event.type === 'status_changed')).toHaveLength(2);
  const pauseThroughStatus = () => db.transaction(tx => updateProductionJobStatusWorkflow(tx, {
    organizationId: org, jobId: f.job.id, userId: actor, status: 'paused',
  }));
  expect(await pauseThroughStatus()).toMatchObject({ status: 'paused' });
  expect(await pauseThroughStatus()).toMatchObject({ status: 'paused' });
  expect(await getTimerStateForJob(org, f.job.id)).toMatchObject({ isRunning: false });
  const pausedHistory = await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, f.job.id));
  expect(pausedHistory.filter(event => event.type === 'timer_stopped')).toHaveLength(2);
  const completed = await db.transaction(tx => completeProductionJobWorkflow(tx, {
    organizationId: org, jobId: f.job.id, userId: actor, skipProduction: false,
  }));
  expect(completed).toMatchObject({ status: 'done' });
  expect(await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId, f.line.id), eq(productionJobs.stationKey, 'fulfillment')))).toHaveLength(1);
});

test('the native Complete endpoint waits for the workflow line before locking the job', async () => {
  const f = await fixture();
  await db.delete(productionRunMembers).where(eq(productionRunMembers.id, f.member.id));
  await db.delete(productionRuns).where(eq(productionRuns.id, f.run.id));
  const gate = await pool.connect();
  let completion: Promise<{ status: number }> | undefined;
  try {
    await gate.query('begin');
    await gate.query('select id from order_line_items where id = $1 for update', [f.line.id]);
    completion = request(app).post('/api/production/jobs/' + f.job.id + '/complete').send({}).then(response => response);
    let waiting = false;
    for (const deadline = Date.now() + 2500; Date.now() < deadline && !waiting;) {
      const result = await pool.query(
        "select exists(select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and wait_event_type = 'Lock' and query like '%order_line_items%') as waiting",
      );
      waiting = result.rows[0].waiting;
      if (!waiting) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    await gate.query('select id from production_jobs where id = $1 for update nowait', [f.job.id]);
  } finally {
    await gate.query('rollback');
    gate.release();
    if (completion) expect((await completion).status).toBe(200);
  }
  expect(await db.select().from(productionJobs).where(and(eq(productionJobs.lineItemId, f.line.id),
    eq(productionJobs.stationKey, 'fulfillment')))).toHaveLength(1);
});
