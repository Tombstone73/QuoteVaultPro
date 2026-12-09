import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { and, eq, inArray } from 'drizzle-orm';
import * as s from '@shared/schema';
import {assistantContextEnvelopeSchema} from '@shared/assistantContracts';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { registerProductionJobsRoutes } from '../routes/productionJobs.routes';
import { registerProductionConfigRoutes } from '../routes/productionConfig.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { ensureProductionMapForOrg } from '../services/productionMapService';
import { saveNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if(!url || url!==process.env.DATABASE_URL || !['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname)) throw Error('Disposable loopback PostgreSQL required');
const org=randomUUID(), other=randomUUID(), user=randomUUID(), product=randomUUID(), type=randomUUID(), customer=randomUUID();
const actor={organizationId:org,userId:user,organizationRole:'admin',permissions:['assistant.internal_staff']};
const app=express(), operations=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:operations});
const membership=and(eq(s.userOrganizations.organizationId,org),eq(s.userOrganizations.userId,user));
const auth:express.RequestHandler=(_req,_res,next)=>next();
const tenant:express.RequestHandler=async(req,res,next)=>{const [m]=await db.select().from(s.userOrganizations).where(membership);if(!m)return res.sendStatus(403);
  Object.assign(req,{organizationId:org,orgRole:m.role,user:{id:user,role:m.role,accountType:'INTERNAL_USER'}});next();};
const admin:express.RequestHandler=(req,res,next)=>req.orgRole==='admin'?next():res.sendStatus(403);
const mw={isAuthenticated:auth,tenantContext:tenant,isAdminOrOwner:admin,assertInternalUser:()=>true};
registerProductionConfigRoutes(app,mw);registerProductionJobsRoutes(app,mw);registerAssistantExecutionRoutes(app,mw);

// Dispatch the installed Express route, including all its middleware, without opening an HTTP socket.
function call(method:string,path:string,params:Record<string,string>,body:unknown,query:Record<string,string>={},headers:Record<string,string>={}):Promise<{status:number;body:any}>{
  const route=(app as any)._router.stack.find((l:any)=>l.route?.path===path && l.route.methods[method.toLowerCase()])?.route;
  if(!route)throw Error(`Missing mounted ${method} ${path}`);
  return new Promise((resolve,reject)=>{let status=200;const res:any={status:(n:number)=>{status=n;return res;},set:()=>res,setHeader:()=>{},json:(body:any)=>resolve({status,body:JSON.parse(JSON.stringify(body))}),sendStatus:(n:number)=>resolve({status:n,body:null})};
    route.dispatch({method,params,body,query,headers,get:(k:string)=>headers[k.toLowerCase()],header:(k:string)=>headers[k.toLowerCase()],app,ip:'127.0.0.1'},res,reject);});
}
async function review(op:string,args:Record<string,unknown>){const {turn,context}=await saveNativeGoFixture(app,gateway,actor,op,args);
  const [{conversationId}]=await db.select({conversationId:s.aiMessages.conversationId}).from(s.aiMessages).where(and(eq(s.aiMessages.orgId,org),eq(s.aiMessages.actorUserId,user),eq(s.aiMessages.turnId,turn.turnId))).limit(1);
  const p=await call('POST','/api/assistant/conversations/:conversationId/plans',{conversationId},{turnId:turn.turnId,context});
  expect(p).toMatchObject({status:201,body:{data:{plan:{status:'awaiting_confirmation'}}}});
  const {plan,confirmationToken}=p.body.data;return ()=>call('POST','/api/assistant/plans/:planId/confirmations',{planId:plan.id},{expectedPlanVersion:plan.planVersion,confirmationToken,context});}

beforeAll(async()=>{await db.insert(s.organizations).values([org,other].map(id=>({id,slug:id,name:'Synthetic board PG'})));
  await db.insert(s.users).values({id:user,role:'admin'});await db.insert(s.userOrganizations).values({organizationId:org,userId:user,role:'admin'});
  await db.insert(s.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  await db.insert(s.customers).values({id:customer,organizationId:org,companyName:'Fixture',creditLimit:'10000',creditLimitConfiguredAt:new Date()});
  // Migration-only conflict targets absent from an empty db:push projection.
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS fixture_station_org_key ON stations(organization_id,key);
    CREATE UNIQUE INDEX IF NOT EXISTS fixture_station_step_org_key ON production_station_steps(organization_id,station_key,key)`);
  expect((await ensureProductionMapForOrg(org)).failed).toEqual([]);
  await db.insert(s.productTypes).values({id:type,organizationId:org,name:'Board type',defaultStationKey:'roll',defaultStepKey:'queued',requiresPrepressOverride:false});
  await db.insert(s.products).values({id:product,organizationId:org,productTypeId:type,name:'Board product',description:'Fixture',requiresProductionJob:true});});
afterAll(()=>pool.end());
let number=0;
async function fixture(held=false){const orderId=randomUUID(),lines=[randomUUID(),randomUUID()];await db.insert(s.orders).values({id:orderId,organizationId:org,orderNumber:String(++number),state:'open',status:held?'new':'in_production',customerId:customer,createdByUserId:user});
  await db.insert(s.orderLineItems).values(lines.map((id,n)=>({id,orderId,productId:product,sortOrder:n,description:'Fixture',quantity:1,unitPrice:'0',totalPrice:'0',workflowState:held?(n===1?'on_hold' as const:'new' as const):'ready_for_production' as const,status:held?'new':'in_production',requiresPrepress:false,requiresDesign:false,requiresProofApproval:false})));
  const jobs=held?[]:await db.insert(s.productionJobs).values(lines.map(lineItemId=>({organizationId:org,orderId,lineItemId,stationKey:'roll',stepKey:'queued',status:'queued' as const}))).returning();return {orderId,lines,ids:jobs.map(j=>j.id)};}
const state=(ids:string[])=>db.select({id:s.productionJobs.id,printer:s.productionJobs.assignedPrinterName,status:s.productionJobs.status,updatedAt:s.productionJobs.updatedAt}).from(s.productionJobs).where(inArray(s.productionJobs.id,ids)).orderBy(s.productionJobs.id);
const events=(ids:string[])=>db.select().from(s.productionEvents).where(inArray(s.productionEvents.productionJobId,ids)).orderBy(s.productionEvents.id);
const path='/api/production/jobs/bulk-printer-assignment',id='production.jobs.bulk_assign_printer';
const args=(ids:string[])=>({station:'roll',jobIds:[...ids,ids[0]],assignedPrinterName:'Synthetic only'});
const dispatch=(operation:string,args:Record<string,unknown>,role=actor.organizationRole)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope:{organizationId:org,userId:user},actor:{userId:user,organizationRole:role,email:null},permissions:actor.permissions,correlationId:randomUUID(),conversationId:randomUUID(),goal:'Inspect production',context:assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/production',pageTitle:'Production',capturedAt:new Date().toISOString(),unsavedChanges:false})}});

test('mounted config, steps, rules, ink choices, location and ticket detail share authorized reads without seeding defaults',async()=>{
  const {ids,lines}=await fixture(),jobId=ids[0];await db.update(s.orderLineItems).set({optionSelectionsJson:{privateFixture:'private-details-snapshot'}}).where(eq(s.orderLineItems.id,lines[0]));
  await pool.query('insert into stations(id,organization_id,key,name,sort,active) values ($1,$2,$3,$4,100,true)',[randomUUID(),org,'fixture-station','Fixture station']);
  for(const [op,path,params,query] of [
    ['production.config.read','/api/production/config',{},{}],['production.steps.list','/api/production/steps',{},{}],['production.line_rules.list','/api/production/settings/line-item-statuses',{},{}],
    ['production.ink.options','/api/production/ink-issue-options',{},{station:'roll'}],['production.jobs.location','/api/production/jobs/:jobId/location',{jobId},{}],['production.jobs.detail','/api/production/jobs/:jobId',{jobId},{}],
  ] as [string,string,Record<string,string>,Record<string,string>][]){
    const native=await call('GET',path,params,undefined,query);expect({op,status:native.status}).toEqual({op,status:200});const chat=await dispatch(op,{...params,...query});expect({op,status:chat.status}).toEqual({op,status:'succeeded'});
    if(op==='production.jobs.detail'){expect(JSON.stringify(native.body)).toContain('private-details-snapshot');expect(JSON.stringify(chat.result)).not.toContain('private-details-snapshot');expect(native.body.data).toMatchObject(chat.result?.data as Record<string,unknown>);expect(chat.result?.provenance?.sourceLinks[0].href).toBe(`/production/jobs/${jobId}`);}
    else if(op==='production.steps.list'){expect(chat.result?.data).toMatchObject({'fixture-station':[{key:'queued'}]});expect(native.body.data).toMatchObject(chat.result?.data as Record<string,unknown>);}
    else expect(chat.result?.data).toEqual(native.body.data);
  }
  expect((await pool.query('select id from production_station_steps where organization_id=$1 and station_key=$2',[org,'fixture-station'])).rows).toEqual([]);
  expect((await dispatch('production.steps.list',{},'member')).status).not.toBe('succeeded');expect((await dispatch('production.jobs.detail',{jobId:randomUUID()})).status).not.toBe('succeeded');
  expect((await call('POST','/api/production/jobs/from-order/:orderId',{orderId:randomUUID()},{})).status).toBe(410);
  for(const method of ['PATCH','DELETE'])expect((await call(method,'/api/production/notes/:noteId',{noteId:randomUUID()},{text:'deny'})).status).not.toBe(200);
});

test('completed history and ticket detail release native recovery status, not private recovery notes',async()=>{
  const {ids,lines,orderId}=await fixture(), completedAt=new Date(), runId=randomUUID();
  const privateReason='private-recovery-note-fixture';
  await db.update(s.productionJobs).set({status:'done',completedAt,previousStatus:'paused',previousStation:'roll',restoreReason:privateReason}).where(inArray(s.productionJobs.id,ids));
  await db.update(s.productionJobs).set({restoreUntil:new Date(completedAt.getTime()+3_600_000)}).where(eq(s.productionJobs.id,ids[0]));
  await db.insert(s.productionRuns).values({id:runId,organizationId:org,orderId,runNumber:123,status:'completed',stationKey:'roll'});
  await db.insert(s.productionRunMembers).values({organizationId:org,productionRunId:runId,productionJobId:ids[1],orderLineItemId:lines[1],allocatedQuantity:1});
  const historyOp='production.jobs.completedHistory',detailOp='production.jobs.detail';
  const http=await request(app).get('/api/production/jobs/recently-completed').query({customerId:customer}).expect(200);
  const chat=await dispatch(historyOp,{customerId:customer}); expect(chat.status).toBe('succeeded');
  const jobs=(chat.result!.data as {jobs:{id:string}[]}).jobs;
  for(const [i,jobId] of ids.entries()){
    const row=http.body.data.find((r:{id:string})=>r.id===jobId);
    const detail=(await request(app).get(`/api/production/jobs/${jobId}`).expect(200)).body.data;
    const fields={completedAt:completedAt.toISOString(),undoAllowed:i===0,previousStation:'roll',previousStatus:'paused',restoredAt:null,restoreUntil:i===0?new Date(+completedAt+3_600_000).toISOString():null};
    const historyFields={...fields,restoreStatusLabel:row.restoreStatusLabel,legacyRecoveryAction:i===0?null:'reopen_combined_run',productionRunId:i===0?null:runId,productionRunDisplayNumber:i===0?null:'PR-0123',productionRunStatus:i===0?null:'completed',undoUnavailableReason:row.undoUnavailableReason};
    expect(row).toMatchObject({...historyFields,restoreReason:privateReason}); expect(detail).toMatchObject({...fields,restoreReason:privateReason});
    expect(jobs.find(job=>job.id===jobId)).toMatchObject(historyFields);
    const ticket=await dispatch(detailOp,{jobId});expect(ticket.status).toBe('succeeded');expect(ticket.result!.data).toMatchObject(fields);
    expect(JSON.stringify(ticket)).not.toContain(privateReason);
  }
  expect(JSON.stringify(chat)).not.toContain(privateReason);
  for(const [op,args] of [[historyOp,{customerId:customer}],[detailOp,{jobId:ids[0]}]] as const){
    await expect(operations.read(op,{...actor,organizationRole:null},args)).rejects.toMatchObject({status:403});
    expect((await dispatch(op,args,'customer')).status).not.toBe('succeeded');
  }
});

test('native ink issue and persisted GO decrease unreserved stock exactly once and reject stale stock',async()=>{
  const materialId=randomUUID();await db.insert(s.materials).values({id:materialId,organizationId:org,name:'Synthetic ink',sku:materialId,type:'ink',materialForm:'liquid',inventoryUnit:'milliliter',consumptionUnit:'milliliter',stockQuantity:'60',costPerUnit:'1'});
  const choices=await call('GET','/api/production/ink-issue-options',{},undefined,{station:'roll'});const make=()=>({requestId:randomUUID(),station:'roll',machine:choices.body.data.machines[0],color:'Black',materialId,action:'ink_refill',quantity:10,unit:'inventory'});
  const stock=async()=>Number((await db.select().from(s.materials).where(eq(s.materials.id,materialId)))[0].stockQuantity);
  const stale=await review('production.ink.issue',make());const i=make();const native=()=>call('POST','/api/production/ink-issues',{},i,{}, {'idempotency-key':i.requestId});
  expect(await stock()).toBe(60);expect(await native()).toMatchObject({status:201,body:{data:{duplicate:false}}});expect(await native()).toMatchObject({status:200,body:{data:{duplicate:true}}});expect(await stock()).toBe(50);
  expect((await stale()).status).not.toBe(200);expect(await stock()).toBe(50);const a=make(),go=await review('production.ink.issue',a);expect(await stock()).toBe(50);expect(await go()).toMatchObject({status:200,body:{data:{result:{status:'succeeded'}}}});expect((await go()).status).toBe(200);expect(await stock()).toBe(40);
  expect(await db.select().from(s.auditLogs).where(inArray(s.auditLogs.entityId,[i.requestId,a.requestId]))).toHaveLength(2);
});

test('legacy recovery protects a completed standalone ticket, reconciles durable state and replays without another event',async()=>{
  for(const mode of ['native','go']){const {ids,orderId}=await fixture(),jobId=ids[0],reason='Recover fixture job';await db.update(s.productionJobs).set({status:'done',completedAt:new Date(),previousStatus:'paused',previousStation:'roll'}).where(eq(s.productionJobs.id,jobId));
    if(mode==='go'){const stale=await review('production.jobs.recover_legacy',{jobId,reason});await db.update(s.orders).set({fulfillmentStatus:'shipped'}).where(eq(s.orders.id,orderId));expect((await stale()).status).not.toBe(200);expect(await events([jobId])).toHaveLength(0);await db.update(s.orders).set({fulfillmentStatus:'pending'}).where(eq(s.orders.id,orderId));}
    const go=mode==='go'?await review('production.jobs.recover_legacy',{jobId,reason}):()=>call('POST','/api/production/jobs/:jobId/recover-legacy-completion',{jobId},{reason});expect(await events([jobId])).toHaveLength(0);expect(await go()).toMatchObject({status:200});if(mode==='go')expect(await go()).toMatchObject({status:200});
    expect(await state([jobId])).toMatchObject([{status:'paused'}]);const history=await events([jobId]);expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([expect.objectContaining({payload:expect.objectContaining({eventType:'legacy_production_completion_recovered',reason})}),expect.objectContaining({payload:expect.objectContaining({eventType:'order_fulfillment_readiness_restored_by_undo',orderId})})]));
    expect(await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId,jobId))).toHaveLength(1);
  }
});

test('default HTTP board retains line and artwork data; every dispatch format releases only authorized display fields',async()=>{
  const {orderId,lines,ids}=await fixture();const query={orderId};
  const thumbKey='private/board-thumb-sentinel',previewKey='private/board-preview-sentinel',snapshot='board-option-snapshot-sentinel';
  await db.update(s.orderLineItems).set({optionSelectionsJson:{privateFixture:snapshot},quantity:7,standaloneProductionCompletedQuantity:2}).where(eq(s.orderLineItems.id,lines[0]));
  // Legacy Order-level tickets display attachment thumbnails instead of resolved line-file references.
  await db.update(s.productionJobs).set({lineItemId:null}).where(eq(s.productionJobs.id,ids[1]));
  await db.insert(s.orderAttachments).values({orderId,orderLineItemId:lines[0],fileName:'board.pdf',role:'artwork',side:'front',isPrimary:true,thumbKey,previewKey});
  const raw=await call('GET','/api/production/jobs',{},undefined,query);expect(raw.status).toBe(200);
  for(const sentinel of [thumbKey,previewKey,snapshot])expect(JSON.stringify(raw.body)).toContain(sentinel);
  const visible=await call('GET','/api/production/jobs',{},undefined,{...query,format:'summary'});expect(visible.status).toBe(200);
  expect(visible.body.jobs).toHaveLength(2);expect(visible.body.jobs).toContainEqual(expect.objectContaining({id:ids[0],qty:7,standaloneProductionCompletedQuantity:2}));
  const dispatch=(args:Record<string,unknown>)=>gateway.execute({toolName:'application.dispatch',arguments:{operation:'production.jobs.queue',arguments:args},context:{scope:{organizationId:org,userId:user},actor:{userId:user,organizationRole:actor.organizationRole,email:null},permissions:actor.permissions,correlationId:randomUUID(),conversationId:randomUUID(),goal:'Inspect production queue',context:assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/production',pageTitle:'Production board',capturedAt:new Date().toISOString(),unsavedChanges:false})}});
  for(const input of [query,{...query,format:'summary'}]){
    const result=await dispatch(input);expect(result.status).toBe('succeeded');expect(JSON.parse(JSON.stringify(result.result?.data))).toEqual(visible.body);
    expect(result.result?.provenance?.sourceLinks.map(link=>link.href)).toEqual(raw.body.data.map((j:{id:string})=>`/production/jobs/${j.id}`));
    for(const denied of [thumbKey,previewKey,snapshot,'optionSelectionsJson','lineItems','thumbKey','previewKey','fileUrl','artwork'])expect(JSON.stringify(result)).not.toContain(denied);
  }
  expect((await dispatch({...query,format:'raw'})).status).not.toBe('succeeded');
  await db.insert(s.productionJobs).values(Array.from({length:19},()=>({organizationId:org,orderId,stationKey:'roll',stepKey:'queued',status:'queued' as const})));
  const limited=await dispatch(query);expect(limited.result?.data).toMatchObject({matchingWithinBoard:21,truncated:true,byStation:{roll:21},byStatus:{queued:21}});
  expect((limited.result?.data as {jobs:unknown[]}).jobs).toHaveLength(20);expect(limited.result?.provenance?.sourceLinks).toHaveLength(10);
});

test('mounted staff and persisted GO assign exactly once per unique job; replay adds no events',async()=>{
  for(const mode of ['staff','go']){const {ids}=await fixture(),input=args(ids),before=await state(ids);const go=mode==='go'?await review(id,input):()=>call('PATCH',path,{},input);
    expect(await state(ids)).toEqual(before);expect(await events(ids)).toHaveLength(0);
    const result=await go();expect(result).toMatchObject({status:200});if(mode==='go')expect(result.body.data.result.status).toBe('succeeded');else expect(result.body.data).toMatchObject({requestedItemCount:3,updatedItemCount:2});
    expect((await state(ids)).map(j=>j.printer)).toEqual(['Synthetic only','Synthetic only']);const history=await events(ids);expect(history.map(e=>e.type)).toEqual(['printer_assigned','printer_assigned']);
    if(mode==='go'){expect((await go()).body.data.result).toEqual(result.body.data.result);expect(await events(ids)).toEqual(history);}
  }});

test('second-member database failure rolls back first member, events and timestamps in both transports',async()=>{
  for(const mode of ['staff','go']){const {ids}=await fixture(),before=await state(ids),input=args(ids);const go=mode==='go'?await review(id,input):()=>call('PATCH',path,{},input);
    const last=before[1].id; // Writer uses stable job-ID order.
    await pool.query(`ALTER TABLE production_events ADD CONSTRAINT fixture_assignment_failure CHECK (NOT (production_job_id='${last}' AND type='printer_assigned'))`);
    try{const response=await go();expect(response.status!==200 || response.body.data?.result?.status==='failed').toBe(true);expect(await state(ids)).toEqual(before);expect(await events(ids)).toEqual([]);}
    finally{await pool.query('ALTER TABLE production_events DROP CONSTRAINT fixture_assignment_failure');}
  }});

test('single-job note is stale after state change; foreign job and demoted routing cannot write',async()=>{
  const {ids}=await fixture(),one=ids[0],note='private shop fixture',go=await review('production.jobs.add_shop_note',{jobId:one,text:note});
  expect(await events(ids)).toHaveLength(0);await db.update(s.productionJobs).set({status:'paused'}).where(eq(s.productionJobs.id,one));expect((await go()).status).not.toBe(200);expect(await events(ids)).toHaveLength(0);
  const valid=await review('production.jobs.add_shop_note',{jobId:one,text:note});expect((await valid()).body.data.result.status).toBe('succeeded');expect((await valid()).status).toBe(200);
  expect((await call('POST','/api/production/jobs/:jobId/note',{jobId:ids[1]},{text:note})).status).toBe(200);expect((await events(ids)).map(e=>e.payload)).toEqual([expect.objectContaining({text:note}),expect.objectContaining({text:note})]);
  const routing={jobId:ids[1],stationKey:'roll',stepKey:'queued',reason:'Fixture'},r=await review('production.jobs.route',routing);
  await db.update(s.userOrganizations).set({role:'member'}).where(membership);try{expect((await r()).status).not.toBe(200);expect((await call('POST','/api/production/jobs/:jobId/routing',{jobId:ids[1]},{stationKey:'roll',stepKey:'queued'})).status).toBe(403);}
  finally{await db.update(s.userOrganizations).set({role:'admin'}).where(membership);}
  await db.update(s.productionJobs).set({organizationId:other}).where(eq(s.productionJobs.id,ids[1]));const foreign={jobId:ids[1],text:'foreign'};
  expect((await call('POST','/api/production/jobs/:jobId/note',{jobId:ids[1]},foreign)).status).toBe(404);await expect(review('production.jobs.add_shop_note',foreign)).rejects.toThrow();expect(await events(ids)).toHaveLength(2);
});

test('native schedule retains the eligible line and reports the held line, including on GO replay',async()=>{
  for(const mode of ['staff','go']){const {orderId,lines}=await fixture(true),args={orderId,lineItemIds:lines};const go=mode==='go'?await review('production.intake.schedule',args):()=>call('POST','/api/orders/:orderId/production/schedule',{orderId},{lineItemIds:lines});
    const jobs=()=>db.select().from(s.productionJobs).where(eq(s.productionJobs.orderId,orderId));expect(await jobs()).toHaveLength(0);const res=await go();expect(res.status).toBe(200);
    expect((await jobs()).map(j=>j.lineItemId)).toEqual([lines[0]]);if(mode==='staff')expect(res.body.data.failed).toMatchObject([{lineItemId:lines[1],code:'LINE_ITEM_ON_HOLD'}]);else{expect(res.body.data.result.status).toBe('partially_failed');const before=await jobs();
      const plan=res.body.data.plan;
      const restored=await call('GET','/api/assistant/plans/:planId/status',{planId:plan.id},undefined);
      expect(restored).toMatchObject({status:200,body:{data:{status:'partially_failed'}}});
      expect((await go()).body.data.result).toEqual(res.body.data.result);expect(await jobs()).toEqual(before);}
  }});

test('bulk start and status use the native eligibility gates, timers and durable state on both paths',async()=>{
  for(const mode of ['staff','go']){
    const {ids}=await fixture(), input={station:'roll',jobIds:ids};
    const start=mode==='go'?await review('production.jobs.bulk_start',input):()=>call('POST','/api/production/jobs/bulk-start',{},input);
    expect((await state(ids)).map(j=>j.status)).toEqual(['queued','queued']);expect(await events(ids)).toHaveLength(0);
    expect(await start()).toMatchObject({status:200});expect((await state(ids)).map(j=>j.status)).toEqual(['in_progress','in_progress']);
    const started=await events(ids);expect(started.filter(e=>e.type==='timer_started')).toHaveLength(2);
    if(mode==='go'){expect(await start()).toMatchObject({status:200});expect(await events(ids)).toEqual(started);}
    const stop={...input,status:'queued'};const queue=mode==='go'?await review('production.jobs.bulk_status',stop):()=>call('PATCH','/api/production/jobs/bulk-status',{},stop);
    expect(await events(ids)).toEqual(started);expect(await queue()).toMatchObject({status:200});expect((await state(ids)).map(j=>j.status)).toEqual(['queued','queued']);
    const history=await events(ids);expect(history.filter(e=>e.type==='status_changed' && (e.payload as any)?.newStatus==='queued')).toHaveLength(2);
    if(mode==='go'){expect(await queue()).toMatchObject({status:200});expect(await events(ids)).toEqual(history);}
  }
});

test.each([
  ['production.jobs.record_media','PUT','media-used','media_used_set',{text:'Fixture vinyl',qty:4,unit:'ft',comment:'Meter reading'}],
  ['production.jobs.reprint','POST','reprint','reprint_incremented',{}],
  ['production.jobs.record_print_event','POST','ticket-print','ticket_printed',{reason:'reprint'}],
] satisfies [string,string,string,string,Record<string,unknown>][])('%s is a job event only; staff and GO agree and replay cannot enqueue a print',async(op,method,suffix,eventType,body)=>{
  const {ids}=await fixture(),prints=()=>db.select({id:s.directPrintJobs.id}).from(s.directPrintJobs).where(eq(s.directPrintJobs.organizationId,org));
  expect(await prints()).toHaveLength(0);const go=await review(op,{...body,jobId:ids[1]});expect(await events(ids)).toHaveLength(0);
  expect(await call(method,`/api/production/jobs/:jobId/${suffix}`,{jobId:ids[0]},body)).toMatchObject({status:200});expect(await go()).toMatchObject({status:200,body:{data:{result:{status:'succeeded'}}}});
  const history=await events(ids);expect(history).toHaveLength(2);for(const event of history)expect(event).toMatchObject({type:eventType,actorUserId:user,payload:expect.objectContaining(body)});
  expect(await go()).toMatchObject({status:200});expect(await events(ids)).toEqual(history);expect(await prints()).toHaveLength(0);
});

test('individual assignment, routing, status and line reprint persist the same changes through staff and GO',async()=>{
  for(const mode of ['staff','go']){const {ids,lines}=await fixture(),jobId=ids[0];
    const act=async(op:string,method:string,path:string,params:Record<string,string>,body:Record<string,unknown>)=>{
      if(mode==='staff')expect(await call(method,path,params,body)).toMatchObject({status:200});
      else{const go=await review(op,{...params,...body});const first=await go();expect(first).toMatchObject({status:200,body:{data:{result:{status:'succeeded'}}}});expect((await go()).body.data.result).toEqual(first.body.data.result);}};
    await act('production.jobs.assign_printer','PATCH','/api/production/jobs/:jobId/printer-assignment',{jobId},{assignedPrinterName:'Board A'});
    await act('production.jobs.route','POST','/api/production/jobs/:jobId/routing',{jobId},{stationKey:'roll',stepKey:'fixture-step',reason:'Fixture routing'});
    await act('production.jobs.set_status','PATCH','/api/production/jobs/:jobId/status',{jobId},{status:'in_progress'});
    const [job]=await db.select().from(s.productionJobs).where(eq(s.productionJobs.id,jobId));expect(job).toMatchObject({status:'in_progress',stepKey:'fixture-step',assignedPrinterName:'Board A'});
    for(const kind of ['routing_override','printer_assigned','status_changed'])expect((await events([jobId])).filter(e=>e.type===kind)).toHaveLength(1);
    await act('production.reprints.line','POST','/api/production/line-item/:lineItemId/reprint',{lineItemId:lines[0]},{filename:'fixture.pdf',quantity:1,units:'copy',reason:'Fixture request'});
    const requests=await db.select().from(s.reprintRequests).where(eq(s.reprintRequests.lineItemId,lines[0]));expect(requests).toHaveLength(1);expect(requests[0]).toMatchObject({status:'open',createdByUserId:user});
    expect(await db.select().from(s.auditLogs).where(eq(s.auditLogs.entityId,requests[0].id))).toHaveLength(1);
  }
});

test.each(['return_prepress','return'])('production.correction.%s restores one owner and one session per line across transports',async(kind)=>{
  for(const mode of ['staff','go']){const {ids,lines}=await fixture(),reason='Fixture correction';
    const input=kind==='return'?{jobIds:ids,destination:'prepress',reason}:{jobIds:ids,station:'roll',reason};
    const sessions=()=>db.select().from(s.prepressSessions).where(inArray(s.prepressSessions.lineItemId,lines));
    const go=mode==='go'?await review(`production.correction.${kind}`,input):()=>call('POST',`/api/production/jobs/${kind==='return'?'return-for-correction':'return-to-prepress'}`,{},input);
    expect(await sessions()).toHaveLength(0);const first=await go();expect(first).toMatchObject({status:200});const after=await sessions();expect(after).toHaveLength(2);
    expect(after.map(r=>r.lineItemId).sort()).toEqual([...lines].sort());expect(after.every(r=>r.issueFlag && r.lockOwnerUserId===user)).toBe(true);
    const owners=await db.select().from(s.productionJobs).where(inArray(s.productionJobs.lineItemId,lines));expect(owners.filter(j=>j.stationKey==='prepress' && j.status==='queued')).toHaveLength(2);
    if(mode==='go'){expect(await go()).toMatchObject({status:200});expect(await sessions()).toEqual(after);}
  }
});
