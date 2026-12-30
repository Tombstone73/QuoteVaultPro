import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import { organizations, users, userOrganizations, customers, products, orders, orderStatusPills, orderLineItems, productionJobs, stations, productionStationSteps, productionRuns, productionRunMembers, productionEvents, orderAuditLog, invoices, invoiceLineItems, lineItemFiles, payments } from '@shared/schema';
import { auditLogs, fulfillmentAdministrativeReconciliations, inventoryAdjustments, inventoryReservations, materials, orderMaterialUsage, pickupHandoffs, shipments } from '@shared/schema';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerProductionJobsRoutes } from '../routes/productionJobs.routes';
import { updateProductionJobStatusWorkflow } from '../services/productionJobStatusWorkflow';
import { transitionToStation } from '../services/productionOwnership';
import { transitionLineItemWorkflowState } from '../services/lineItemWorkflowService';
import { transitionProductionRun } from '../services/productionRunService';
import { OrdersRepository } from '../storage/orders.repo';
import { getOrderReconciliationDiagnostic } from '../services/orderReconciliationDiagnostic';
import { assignOrderStatusPill } from '../services/orderStatusPillService';
import { computeOperationalSummary } from '../services/operationalSummary';

const org=randomUUID(), foreign=randomUUID(), actor=randomUUID(), roll=randomUUID(), flatbed=randomUUID();
let customer:string, product:string, completePillId:string, newPillId:string;
const app=express();app.use(express.json());
const auth=(req:any,_res:any,next:()=>void)=>{req.organizationId=req.headers['x-tenant']||org;req.orgRole=req.headers['x-role']||'admin';req.actorOrgRole=req.orgRole;req.user={id:actor,role:req.orgRole,email:'synthetic@example.invalid'};next();};
const admin=(req:any,res:any,next:()=>void)=>['owner','admin'].includes(req.orgRole)?next():res.status(403).json({error:'Owner/Admin required'});
beforeAll(async()=>{
 await db.insert(organizations).values([org,foreign].map(id=>({id,name:'Disposable cancellation QA',slug:id,settings:{preferences:{proofing:{policy:'manual_requested_only' as const}}}})));
 await db.insert(users).values({id:actor,email:`${actor}@example.invalid`,role:'admin'});
 await db.insert(userOrganizations).values({userId:actor,organizationId:org,role:'admin'});
 [{id:customer}]=await db.insert(customers).values({organizationId:org,companyName:'Synthetic buyer',creditLimit:'100000',creditLimitConfiguredAt:new Date()}).returning();
 [{id:product}]=await db.insert(products).values({organizationId:org,name:'Synthetic physical product',description:'QA only',requiresProductionJob:true,requiresProofApproval:false,isActive:true}).returning();
 await db.insert(stations).values([{id:roll,organizationId:org,key:'roll',name:'Roll',active:true},{id:flatbed,organizationId:org,key:'flatbed',name:'Flatbed',active:true},{id:randomUUID(),organizationId:org,key:'prepress',name:'Prepress',active:true}]);
 await db.insert(productionStationSteps).values(['roll','flatbed'].map(stationKey=>({organizationId:org,stationKey,key:'queued',label:'Queued',sortOrder:0,active:true,triggers:[{type:'on_complete_route',config:{stationKey:'fulfillment',stepKey:'fulfillment'}}]})));
 const pills=await db.insert(orderStatusPills).values([{organizationId:org,stateScope:'closed',key:'complete',name:'Complete',isActive:true},{organizationId:org,stateScope:'open',key:'new',name:'New',isActive:true}]).returning();
 completePillId=pills[0].id;newPillId=pills[1].id;
 await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:admin,isAdminOrOwner:admin});
 registerProductionJobsRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:admin,assertInternalUser:(req,res)=>{if(req.orgRole==='customer'){res.status(403).json({error:'Internal staff required'});return false;}return true;}});
},120000);
afterAll(async()=>{await pool.end();});
async function fixture(modern=true){
 const [order]=await db.insert(orders).values({organizationId:org,customerId:customer,createdByUserId:actor,orderNumber:`QA-${randomUUID()}`,state:'open',status:'in_production',shippingMethod:'ship'}).returning();
 const lines=await db.insert(orderLineItems).values(['Window Perf','Acrylic','ACM'].map((description,i)=>({orderId:order.id,productId:product,description:`Synthetic ${description}`,sortOrder:i,quantity:[2,4,2][i],unitPrice:'10',totalPrice:String([20,40,20][i]),workflowState:'in_production' as const,status:'in_production',productType:i===0?'wide_roll':'flatbed',requiresDesign:false,requiresProofApproval:false,requiresPrepress:false}))).returning();
 const jobs=await db.insert(productionJobs).values(lines.map((line,i)=>({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:i===0?'roll':'flatbed',stepKey:'queued',status:'queued'}))).returning();
 if(modern)for(let i=0;i<jobs.length;i++)await pool.query('update production_jobs set station_id=$1 where id=$2',[i===0?roll:flatbed,jobs[i].id]);
 return {order,lines,jobs};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;
const cancel=(f:Fixture,i=0,tenant=org)=>request(app).patch(`/api/production/jobs/${f.jobs[i].id}/status`).set('x-tenant',tenant).send({status:'canceled',reason:'duplicate'});
const owners=(f:Fixture,i=0)=>db.select().from(productionJobs).where(eq(productionJobs.lineItemId,f.lines[i].id));
const preview=(f:Fixture)=>request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
const closePreview = (f: Fixture) => request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation?closeJobOverride=true`);
const close = (f: Fixture, token: string, role = 'admin', tenant = org) =>
 request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).set('x-role', role).set('x-tenant', tenant)
 .send({ closeJobOverride: true, expectedPreviewToken: token, reason: 'historical_backlog_cleanup' });

test('Close Job Override retires a stale Installation owner without changing completed work or creating physical evidence', async () => {
 const f = await fixture(false);
 const [installation] = await db.insert(products).values({ organizationId: org, name: 'Synthetic Installation',
   description: 'Non-production work', workflowIntent: 'service_fee', requiresProductionJob: false }).returning();
 await db.update(orderLineItems).set({ productId: installation.id }).where(eq(orderLineItems.id, f.lines[1].id));
 const completed = [0, 2];
 for (const index of completed) {
  await db.update(orderLineItems).set({ workflowState: 'completed', status: 'complete' }).where(eq(orderLineItems.id, f.lines[index].id));
  await db.update(productionJobs).set({ status: 'done', completedAt: new Date(), totalSeconds: 18 }).where(eq(productionJobs.id, f.jobs[index].id));
 }
 const history = await Promise.all(completed.map(index => owners(f, index)));
 const prior = (await closePreview(f).expect(200)).body.data;
 expect(prior).toMatchObject({ remainingProductionQuantity: 0, activeProductionJobCount: 1, productionComplete: false, canCloseJobOverride: true });
 await close(f, prior.previewToken, 'employee').expect(403);
 await close(f, prior.previewToken, 'admin', foreign).expect(404);
 const results = await Promise.all([close(f, prior.previewToken), close(f, prior.previewToken)]);
 expect(results.map(result => result.status)).toEqual([200, 200]);
 expect(results.filter(result => result.body.data.alreadyCompleted)).toHaveLength(1);
 const [order] = await db.select().from(orders).where(eq(orders.id, f.order.id));
 expect(order).toMatchObject({ state: 'closed', status: 'completed', fulfillmentStatus: f.order.fulfillmentStatus, total: f.order.total });
 expect(await Promise.all(completed.map(index => owners(f, index)))).toEqual(history);
 expect(await owners(f, 1)).toEqual([expect.objectContaining({ id: f.jobs[1].id, status: 'canceled', totalSeconds: 0, startedAt: null })]);
 expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId, f.order.id))).toHaveLength(2);
 expect(await db.select().from(pickupHandoffs).where(eq(pickupHandoffs.orderId, f.order.id))).toEqual([]);
 expect(await db.select().from(shipments).where(eq(shipments.orderId, f.order.id))).toEqual([]);
 expect(await db.select().from(auditLogs).where(and(eq(auditLogs.entityId, f.order.id), eq(auditLogs.actionType, 'ORDER_CLOSE_JOB_OVERRIDE')))).toHaveLength(1);
 expect((await closePreview(f)).body.data).toMatchObject({ orderState: 'closed', activeProductionJobCount: 0, canCloseJobOverride: false });
});

test('Close Job Override resolves unfinished and bypassed work without inventing production or settling an invoice', async () => {
 const f = await fixture(false);
 await db.update(orderLineItems).set({ requiresProofApproval: true, standaloneProductionCompletedQuantity: 1 })
   .where(eq(orderLineItems.id, f.lines[0].id));
 await db.update(orderLineItems).set({ productionBypassed: true, productionBypassReason: 'Existing bypass' }).where(eq(orderLineItems.id, f.lines[1].id));
 await db.delete(productionJobs).where(eq(productionJobs.id, f.jobs[2].id));
 const [invoice] = await db.insert(invoices).values({ organizationId: org, orderId: f.order.id, customerId: customer,
   invoiceNumber: Math.floor(Math.random() * 100000000), createdByUserId: actor, status: 'billed',
   total: '80.00', subtotal: '80.00', totalCents: 8000, balanceDue: '80.00' }).returning();
 const prior = (await closePreview(f).expect(200)).body.data;
 await db.update(productionJobs).set({ updatedAt: new Date(Date.now() + 60000) }).where(eq(productionJobs.id, f.jobs[1].id));
 expect((await close(f, prior.previewToken).expect(409)).body.code).toBe('PRODUCTION_OVERRIDE_PREVIEW_STALE');
 const current = (await closePreview(f).expect(200)).body.data;
 expect(current).toMatchObject({ canCloseJobOverride: true, remainingProductionQuantity: 3 });
 await close(f, current.previewToken).expect(200);
 expect(await db.select().from(invoices).where(eq(invoices.id, invoice.id))).toEqual([invoice]);
 const [line] = await db.select().from(orderLineItems).where(eq(orderLineItems.id, f.lines[0].id));
 expect(line).toMatchObject({ productionBypassed: true, requiresProofApproval: true, standaloneProductionCompletedQuantity: 1 });
 expect(await owners(f, 0)).toEqual([expect.objectContaining({ id: f.jobs[0].id, status: 'canceled' })]);
 expect(await owners(f, 2)).toEqual([]);
});

test('administrative close preserves partial Combined Run evidence and blocks shared run changes', async () => {
 const f = await fixture(false);
 const other = await fixture(false);
 const [run] = await db.insert(productionRuns).values({ organizationId: org, orderId: f.order.id,
   runNumber: 20996, stationKey: 'roll', status: 'partially_completed', startedAt: new Date() }).returning();
 const [member, shared] = await db.insert(productionRunMembers).values([
  { organizationId: org, productionRunId: run.id, productionJobId: f.jobs[0].id, orderLineItemId: f.lines[0].id,
    allocatedQuantity: 2, successfulQuantity: 1, completedQuantity: 1, remainingQuantity: 1 },
  { organizationId: org, productionRunId: run.id, productionJobId: other.jobs[0].id, orderLineItemId: other.lines[0].id,
    allocatedQuantity: 2, remainingQuantity: 2 },
 ]).returning();
 const blocked = (await closePreview(f).expect(200)).body.data;
 expect(blocked).toMatchObject({ canCloseJobOverride: false, closeJobOverrideBlocker: { code: 'CLOSE_JOB_SHARED_RUN' } });
 expect((await close(f, blocked.previewToken).expect(409)).body.code).toBe('CLOSE_JOB_SHARED_RUN');
 expect((await owners(f, 0))[0].status).toBe('queued');

 await db.delete(productionRunMembers).where(eq(productionRunMembers.id, shared.id));
 const prior = (await closePreview(f).expect(200)).body.data;
 await close(f, prior.previewToken).expect(200);
 const [after] = await db.select().from(productionRunMembers).where(eq(productionRunMembers.id, member.id));
 expect(after).toMatchObject({ successfulQuantity: 1, completedQuantity: 1, damagedQuantity: 0, remainingQuantity: 0,
   outcomeStatus: 'partially_completed', recoveryDisposition: 'cancel_remaining' });
 expect((await db.select().from(productionRuns).where(eq(productionRuns.id, run.id)))[0].status).toBe('completed_with_exceptions');
 expect((await owners(other, 0))[0].status).toBe('queued');
});

test('a failed final Order write rolls back administrative work and releases no stock', async () => {
 const f = await fixture(false);
 const [reservation] = await db.insert(inventoryReservations).values({ organizationId: org, orderId: f.order.id,
   orderLineItemId: f.lines[0].id, sourceType: 'MANUAL', sourceKey: 'Synthetic stock', uom: 'each', qty: '2' }).returning();
 const prior = (await closePreview(f).expect(200)).body.data;
 await pool.query(`ALTER TABLE orders ADD CONSTRAINT qa_reject_administrative_close CHECK (id <> '${f.order.id}' OR state <> 'closed')`);
 try {
  await close(f, prior.previewToken).expect(500);
 } finally {
  await pool.query('ALTER TABLE orders DROP CONSTRAINT qa_reject_administrative_close');
 }
 expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id))).toEqual(f.jobs);
 expect(await db.select().from(inventoryReservations).where(eq(inventoryReservations.id, reservation.id))).toEqual([reservation]);
 expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId, f.order.id))).toEqual([]);
 expect((await closePreview(f)).body.data).toMatchObject({ orderState: 'open', canCloseJobOverride: true, activeProductionJobCount: 3 });
 await close(f, prior.previewToken).expect(200);
 expect((await db.select().from(inventoryReservations).where(eq(inventoryReservations.id, reservation.id)))[0].status).toBe('RELEASED');
});

test('an already closed legacy Order can retire residual ownership without replacing its close timestamp', async () => {
 const f = await fixture(false);
 const closedAt = '2026-01-01T00:00:00.000Z';
 await db.update(orders).set({ state: 'closed', status: 'completed', closedAt }).where(eq(orders.id, f.order.id));
 const prior = (await closePreview(f).expect(200)).body.data;
 expect(prior).toMatchObject({ orderState: 'closed', canCloseJobOverride: true });
 await close(f, prior.previewToken).expect(200);
 const [after] = await db.select().from(orders).where(eq(orders.id, f.order.id));
 expect(new Date(after.closedAt!).toISOString()).toBe(closedAt);
 const settled = (await closePreview(f)).body.data;
 expect(settled).toMatchObject({ productionComplete: true, alreadyOperationallyComplete: true, canCloseJobOverride: false });
});

test('same-station terminal uniqueness cannot strand a retained active line: cancellation rolls back',async()=>{
 const f=await fixture();const result=await cancel(f);
 expect(result.status).toBe(409);expect(result.body.code).toBe('PRODUCTION_CANCELLATION_OWNER_REQUIRED');
 expect((await owners(f))[0].status).toBe('queued');expect(await owners(f)).toHaveLength(1);
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,activeProductionJobCount:3,productionBootstrapLineCount:0});
});

test('legacy routing can create a distinct canonical replacement without rewriting canceled history',async()=>{
 const f=await fixture(false);const result=await cancel(f);expect(result.status).toBe(200);
 const rows=await owners(f);expect(rows).toHaveLength(2);expect(rows.find(row=>row.id===f.jobs[0].id)?.status).toBe('canceled');
 expect(rows.filter(row=>row.status==='queued')).toHaveLength(1);
 const second=await cancel(f);expect(second.status).toBe(200);expect(await owners(f)).toEqual(rows);
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,productionBootstrapLineCount:0});
 const events=await db.select().from(productionEvents).where(eq(productionEvents.productionJobId,f.jobs[0].id));
 expect(events.some(event=>(event.payload as any)?.reason==='duplicate')).toBe(true);
});

test('failed canonical replacement rolls back cancellation, timer events, and audit',async()=>{
 const f=await fixture(false);
 await db.update(productionJobs).set({stationKey:'unconfigured_qa'}).where(eq(productionJobs.id,f.jobs[0].id));
 await db.insert(productionEvents).values({organizationId:org,productionJobId:f.jobs[0].id,orderId:f.order.id,orderLineItemId:f.lines[0].id,type:'timer_started',createdAt:new Date(Date.now()-5000)});
 expect((await cancel(f)).status).toBe(409);
 expect(await owners(f)).toHaveLength(1);expect((await owners(f))[0]).toMatchObject({status:'queued',totalSeconds:0});
 expect(await db.select().from(productionEvents).where(eq(productionEvents.productionJobId,f.jobs[0].id))).toHaveLength(1);
 expect(await db.select().from(orderAuditLog).where(eq(orderAuditLog.orderId,f.order.id))).toHaveLength(0);
});

test('replacement preserves mixed active ownership and multiple canceled history records',async()=>{
 const f=await fixture(false);
 const [history]=await db.insert(productionJobs).values({organizationId:org,orderId:f.order.id,lineItemId:f.lines[0].id,stationKey:'design',stepKey:'design',status:'canceled'}).returning();
 expect((await cancel(f)).status).toBe(200);
 const rows=await owners(f);expect(rows.filter(row=>row.status==='queued')).toHaveLength(1);
 expect(rows.filter(row=>row.status==='canceled')).toHaveLength(2);
 expect(rows.find(row=>row.id===history.id)).toEqual(history);
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,activeProductionJobCount:3,productionBootstrapLineCount:0});
});

/** Both operations are held at the real line-row lock before either reads authority. */
async function concurrent(f:Fixture, first:()=>Promise<unknown>, second:()=>Promise<unknown>){
 const gate=await pool.connect();const pending:Array<Promise<PromiseSettledResult<unknown>>>=[];
 const launch=(fn:()=>Promise<unknown>)=>pending.push(fn().then(value=>({status:'fulfilled' as const,value}),reason=>({status:'rejected' as const,reason})));
 const wait=async(count:number)=>{
  const until=Date.now()+2000;
  while(Date.now()<until){
   const result=await pool.query("select count(*)::int as n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%order_line_items%'");
   if(result.rows[0].n>=count)return;
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error('Expected real line-lock waiters');
 };
 await gate.query('BEGIN');
 try{await gate.query('select id from order_line_items where id=$1 for update',[f.lines[0].id]);launch(first);await wait(1);launch(second);await wait(2);}
 finally{await gate.query('COMMIT');gate.release();}
 return Promise.all(pending);
}
const cancelInTransaction=(f:Fixture)=>db.transaction(tx=>updateProductionJobStatusWorkflow(tx,{organizationId:org,jobId:f.jobs[0].id,status:'canceled',userId:actor,reason:'Retain line; reroute canonically'}));

test('concurrent duplicate cancellation creates only one replacement and one cancellation audit',async()=>{
 const f=await fixture(false);const results=await concurrent(f,()=>cancelInTransaction(f),()=>cancelInTransaction(f));
 expect(results.every(row=>row.status==='fulfilled')).toBe(true);expect(await owners(f)).toHaveLength(2);
 const events=await db.select().from(productionEvents).where(eq(productionEvents.productionJobId,f.jobs[0].id));
 expect(events.filter(event=>event.type==='status_changed' && (event.payload as any)?.newStatus==='canceled')).toHaveLength(1);
});

test.each([true,false])('concurrent cancellation and reassignment preserve one owner (cancel first: %s)',async cancelFirst=>{
 const f=await fixture(false);
 const reassign=()=>db.transaction(tx=>transitionToStation(tx,{organizationId:org,orderId:f.order.id,lineItemId:f.lines[0].id,targetStationKey:'prepress',targetStepKey:'prepress',actorUserId:actor,reason:'QA correction'}));
 const results=await concurrent(f,cancelFirst?()=>cancelInTransaction(f):reassign,cancelFirst?reassign:()=>cancelInTransaction(f));
 expect(results[0].status).toBe('fulfilled');
 const rows=await owners(f);expect(rows.filter(row=>!['done','void','canceled','cancelled'].includes(row.status))).toHaveLength(1);
 expect(rows.find(row=>row.stationKey==='prepress')?.status).toBe('queued');
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,productionBootstrapLineCount:0});
});

test('current workflow refuses routing to a terminal slot instead of committing ownerless state',async()=>{
 const f=await fixture();await db.update(productionJobs).set({status:'canceled'}).where(eq(productionJobs.id,f.jobs[0].id));
 await expect(db.transaction(tx=>transitionLineItemWorkflowState(tx,{organizationId:org,lineItemId:f.lines[0].id,toState:'in_production',actorUserId:actor}))).rejects.toMatchObject({code:'WORKFLOW_OWNER_REQUIRED'});
 expect((await owners(f))[0].status).toBe('canceled');
});

test('canonical line cancellation records canceled rather than physically completed production',async()=>{
 const f=await fixture();await db.transaction(tx=>transitionLineItemWorkflowState(tx,{organizationId:org,lineItemId:f.lines[0].id,toState:'canceled',actorUserId:actor}));
 expect((await owners(f))[0].status).toBe('canceled');
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:6,remainingFulfillmentQuantity:6});
});

test('actual duplicate-line removal preserves history, synchronizes totals, and is replay-safe',async()=>{
 const f=await fixture();
 const [invoice]=await db.insert(invoices).values({organizationId:org,orderId:f.order.id,customerId:customer,createdByUserId:actor,invoiceNumber:Math.floor(Math.random()*100000000),status:'draft',total:'80',totalCents:8000,balanceDue:'80',amountPaid:'0'}).returning();
 const [artwork]=await db.insert(lineItemFiles).values({organizationId:org,orderId:f.order.id,lineItemId:f.lines[0].id,role:'original',storagePath:'synthetic/never-read.pdf',originalFilename:'synthetic-source.pdf',mimeType:'application/pdf',sizeBytes:1,createdByUserId:actor}).returning();
 const remove=()=>request(app).post(`/api/order-line-items/${f.lines[0].id}/corrective-remove`).send({reason:'Confirmed duplicate commercial line'});
 expect((await remove()).status).toBe(200);expect((await remove()).status).toBe(200);
 expect((await owners(f))[0].status).toBe('canceled');
 const [line]=await db.select().from(orderLineItems).where(eq(orderLineItems.id,f.lines[0].id));expect(line).toMatchObject({status:'canceled',workflowState:'canceled'});
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:6,remainingFulfillmentQuantity:6,productionBootstrapLineCount:0});
 expect(await db.select().from(orderAuditLog).where(and(eq(orderAuditLog.orderId,f.order.id),eq(orderAuditLog.actionType,'line_item.correctively_removed_with_active_workflow')))).toHaveLength(1);
 expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0].subtotal).toBe('60.00');
 expect((await db.select().from(invoices).where(eq(invoices.id,invoice.id)))[0]).toMatchObject({total:'60.00',totalCents:6000});
 expect((await db.select().from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId,invoice.id))).map(row=>row.orderLineItemId).sort()).toEqual(f.lines.slice(1).map(row=>row.id).sort());
 expect((await db.select().from(lineItemFiles).where(eq(lineItemFiles.id,artwork.id)))[0]).toEqual(artwork);
});

test('database rejects a conflicting active owner without changing the existing line or owner',async()=>{
 const f=await fixture();
 const before=await owners(f);
 await expect(db.insert(productionJobs).values({organizationId:org,orderId:f.order.id,lineItemId:f.lines[0].id,stationKey:'design',stepKey:'design',status:'queued'})).rejects.toThrow('uq_active_job_per_line_item');
 expect(await owners(f)).toEqual(before);expect((await db.select().from(orderLineItems).where(eq(orderLineItems.id,f.lines[0].id)))[0].status).toBe('in_production');
 expect(await db.select().from(orderAuditLog).where(eq(orderAuditLog.orderId,f.order.id))).toHaveLength(0);
});

test('failure after replacement rolls back every owner and event in the caller transaction',async()=>{
 const f=await fixture(false);const before=await owners(f);
 await expect(db.transaction(async tx=>{
  await updateProductionJobStatusWorkflow(tx,{organizationId:org,jobId:f.jobs[0].id,status:'canceled',userId:actor});
  throw new Error('Synthetic transaction failure after routing');
 })).rejects.toThrow('Synthetic transaction failure');
 expect(await owners(f)).toEqual(before);
 expect(await db.select().from(productionEvents).where(eq(productionEvents.orderId,f.order.id))).toHaveLength(0);
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,activeProductionJobCount:3,productionBootstrapLineCount:0});
});

test('authorized canonical production bypass can retire work without creating replacement',async()=>{
 const f=await fixture();await db.update(orderLineItems).set({productionBypassed:true}).where(eq(orderLineItems.id,f.lines[0].id));
 expect((await cancel(f)).status).toBe(200);
 expect(await owners(f)).toHaveLength(1);expect((await owners(f))[0].status).toBe('canceled');
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:6,productionBootstrapLineCount:0});
});

test('mounted bypass reconciliation closes a running job once without replacing it or changing inventory', async () => {
  const f = await fixture();
  const job = f.jobs[0], line = f.lines[0];
  const startedAt = new Date(Date.now() - 12_000);
  await db.update(orderLineItems).set({ productionBypassed: true }).where(eq(orderLineItems.id, line.id));
  await db.update(productionJobs).set({ status: 'in_progress', startedAt }).where(eq(productionJobs.id, job.id));
  await db.insert(productionEvents).values({
    organizationId: org, productionJobId: job.id, orderId: f.order.id, orderLineItemId: line.id, type: 'timer_started', createdAt: startedAt,
  });
  const [material] = await db.insert(materials).values({
    organizationId: org, name: 'Disposable reserved material', sku: randomUUID(), type: 'each', materialForm: 'each',
    inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: '1', stockQuantity: '10',
  }).returning();
  const [reservation] = await db.insert(inventoryReservations).values({
    organizationId: org, orderId: f.order.id, orderLineItemId: line.id, sourceType: 'PBV2_MATERIAL',
    sourceKey: material.sku, uom: 'each', qty: '2',
  }).returning();
  const reconcile = () => request(app).post(`/api/orders/${f.order.id}/production-bypass-conflict/reconcile`).send({
    lineItemId: line.id, jobId: job.id, resolution: 'production_not_required', reason: 'Synthetic confirmed bypass',
  });
  await reconcile().set('x-role', 'employee').expect(403);
  await reconcile().set('x-tenant', foreign).expect(404);
  const stillActive = await owners(f);
  expect(stillActive).toMatchObject([{ id: job.id, status: 'in_progress', totalSeconds: 0 }]);

  const result = await reconcile().expect(200);
  expect(result.body).toMatchObject({ success: true, data: { orderId: f.order.id, lineItemId: line.id, jobId: job.id, jobStatus: 'canceled' } });
  const retired = await owners(f);
  expect(retired).toMatchObject([{ id: job.id, status: 'canceled', previousStatus: 'in_progress', completedByUserId: actor }]);
  expect(retired[0].totalSeconds).toBeGreaterThan(0);
  const events = () => db.select().from(productionEvents).where(eq(productionEvents.productionJobId, job.id));
  expect((await events()).map(event => event.type).sort()).toEqual(['status_changed', 'timer_started', 'timer_stopped']);
  const reconciliationAudit = () => db.select().from(auditLogs)
    .where(and(eq(auditLogs.organizationId, org), eq(auditLogs.entityId, line.id), eq(auditLogs.actionType, 'PRODUCTION_BYPASS_CONFLICT_RECONCILED')));
  expect(await reconciliationAudit()).toMatchObject([{ newValues: { jobStatus: 'canceled', productionBypassed: true } }]);
  const [savedLine] = await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id));
  expect(savedLine).toMatchObject({ productionBypassed: true, workflowState: line.workflowState, status: line.status });
  await reconcile().expect(409);
  expect(await owners(f)).toEqual(retired);
  expect(await events()).toHaveLength(3);
  expect(await reconciliationAudit()).toHaveLength(1);
  expect(await db.select().from(materials).where(eq(materials.id, material.id))).toEqual([material]);
  expect(await db.select().from(inventoryReservations).where(eq(inventoryReservations.id, reservation.id))).toEqual([reservation]);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, material.id))).toEqual([]);
  expect(await db.select().from(orderMaterialUsage).where(eq(orderMaterialUsage.orderId, f.order.id))).toEqual([]);
});

test('replacement routing never bypasses the existing proof requirement',async()=>{
 const f=await fixture(false);await db.update(orderLineItems).set({requiresProofApproval:true}).where(eq(orderLineItems.id,f.lines[0].id));
 const before=await owners(f);const result=await cancel(f);expect(result.status).toBe(409);
 expect(await owners(f)).toEqual(before);
});

test('retained-line cancellation never changes Invoice or payment history',async()=>{
 const f=await fixture(false);
 const [invoice]=await db.insert(invoices).values({organizationId:org,orderId:f.order.id,customerId:customer,createdByUserId:actor,invoiceNumber:Math.floor(Math.random()*100000000),status:'paid',total:'80',totalCents:8000,balanceDue:'0',amountPaid:'80'}).returning();
 const paymentsBefore=await db.select().from(payments).where(eq(payments.organizationId,org));
 expect((await cancel(f)).status).toBe(200);
 expect((await db.select().from(invoices).where(eq(invoices.id,invoice.id)))[0]).toEqual(invoice);
 expect(await db.select().from(payments).where(eq(payments.organizationId,org))).toEqual(paymentsBefore);
});

test('existing read-only diagnostic distinguishes terminal history with replacement from missing ownership',async()=>{
 const f=await fixture(false);expect((await cancel(f)).status).toBe(200);
 const retained=await getOrderReconciliationDiagnostic({organizationId:org,orderId:f.order.id});
 expect(retained.findings).toContainEqual(expect.objectContaining({code:'TERMINAL_HISTORY_WITH_REMAINING_OBLIGATION',lineItemId:f.lines[0].id}));
 expect(retained.canonicalPreview.productionBootstrapLineCount).toBe(0);
 const rows=await owners(f);const replacement=rows.find(row=>row.status==='queued')!;
 // Synthetic historical inconsistency, never a live-data repair.
 await db.update(productionJobs).set({status:'canceled'}).where(eq(productionJobs.id,replacement.id));
 const orphan=await getOrderReconciliationDiagnostic({organizationId:org,orderId:f.order.id});
 expect(orphan.canonicalPreview).toMatchObject({productionBootstrapLineCount:1,remainingProductionQuantity:8});
 expect(orphan.mutationAvailable).toBe(false);
 expect((await owners(f)).map(row=>row.status)).toEqual(['canceled','canceled']);
});

test('permission and tenant boundaries reject cancellation and commercial removal',async()=>{
 const f=await fixture(false),url=`/api/order-line-items/${f.lines[0].id}/corrective-remove`;
 expect((await cancel(f,0,foreign)).status).toBe(404);
 expect((await request(app).patch(`/api/production/jobs/${f.jobs[0].id}/status`).set('x-role','customer').send({status:'canceled'})).status).toBe(403);
 expect((await request(app).post(url).set('x-role','employee').send({reason:'duplicate'})).status).toBe(403);
 expect((await request(app).post(url).set('x-tenant',foreign).send({reason:'duplicate'})).status).toBe(404);
 expect((await owners(f))[0].status).toBe('queued');
});

test('Combined Run owns cancellation of its members; job and line endpoints roll back',async()=>{
 const f=await fixture();const [run]=await db.insert(productionRuns).values({organizationId:org,runNumber:Math.floor(Math.random()*100000000),stationKey:'roll',status:'draft',createdByUserId:actor,productionFileStrategy:'rip_managed'}).returning();
 const [member]=await db.insert(productionRunMembers).values({organizationId:org,productionRunId:run.id,productionJobId:f.jobs[0].id,orderLineItemId:f.lines[0].id,allocatedQuantity:2,remainingQuantity:2}).returning();
 expect((await cancel(f)).status).toBe(409);
 await expect(db.transaction(tx=>transitionLineItemWorkflowState(tx,{organizationId:org,lineItemId:f.lines[0].id,toState:'canceled',actorUserId:actor}))).rejects.toMatchObject({code:'WORKFLOW_CANCELLATION_RUN_OWNED'});
 const removal=await request(app).post(`/api/order-line-items/${f.lines[0].id}/corrective-remove`).send({reason:'duplicate'});expect(removal.status).toBe(409);
 await transitionProductionRun({organizationId:org,actorUserId:actor,runId:run.id,action:'cancel',reason:'Unstarted run canceled'});
 expect((await owners(f))[0].status).toBe('queued');
 expect((await db.select().from(productionRunMembers).where(eq(productionRunMembers.id,member.id)))[0]).toEqual(member);
 expect((await preview(f)).body.data.productionBootstrapLineCount).toBe(0);
});

test('manual Complete moves the mixed-history Order from Open to Prod Complete without changing obligations',async()=>{
 const f=await fixture();
 await assignOrderStatusPill({organizationId:org,orderId:f.order.id,statusPillId:completePillId,actorUserId:actor});
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,activeProductionJobCount:3,orderState:'open',orderStatus:'in_production'});
 const repo=new OrdersRepository(db);
 const args={state:'open',search:f.order.orderNumber,page:1,pageSize:1,includeThumbnails:false} as const;
 const result=await repo.getAllOrdersPaginated(org,args);expect(result.items).toHaveLength(0);expect(result.totalCount).toBe(0);
 expect((await repo.getAllOrdersPaginated(foreign,args)).items).toHaveLength(0);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'closed'})).items).toHaveLength(0);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete'})).items.map(row=>row.id)).toContain(f.order.id);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'canceled'})).items).toHaveLength(0);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:undefined})).items.map(row=>row.id)).toContain(f.order.id);
 const other=await fixture();await db.update(orders).set({orderNumber:`${f.order.orderNumber}-second`}).where(eq(orders.id,other.order.id));
 await assignOrderStatusPill({organizationId:org,orderId:other.order.id,statusPillId:completePillId,actorUserId:actor});
 const first=await repo.getAllOrdersPaginated(org,{...args,state:'production_complete',sortBy:'orderNumber',sortDir:'asc'});
 const second=await repo.getAllOrdersPaginated(org,{...args,state:'production_complete',sortBy:'orderNumber',sortDir:'asc',page:2});
 expect(first.totalCount).toBe(2);expect(first.items).toHaveLength(1);expect(second.items).toHaveLength(1);
 expect(first.items[0].id).not.toBe(second.items[0].id);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete',statusPillIds:[newPillId]})).totalCount).toBe(0);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete',statusPillIds:[completePillId]})).totalCount).toBe(2);
});

test.each(['new','in_production'])('%s Orders remain in the Open operational work queue',async status=>{
 const f=await fixture();await db.update(orders).set({status:status as 'new'|'in_production'}).where(eq(orders.id,f.order.id));
 const result=await new OrdersRepository(db).getAllOrdersPaginated(org,{state:'open',search:f.order.orderNumber,page:1,pageSize:25,includeThumbnails:false});
 expect(result.items.map(row=>row.id)).toEqual([f.order.id]);
});

test.each(['open','production_complete','closed','canceled'] as const)('current Complete selection never hides %s from every operational view',async state=>{
 const f=await fixture();await db.update(orders).set({state,statusPillId:completePillId,statusPillValue:'Complete'}).where(eq(orders.id,f.order.id));
 const repo=new OrdersRepository(db),expected=state==='open'?'production_complete':state;
 for(const tab of ['open','production_complete','closed','canceled']){
  const page=await repo.getAllOrdersPaginated(org,{state:tab,search:f.order.orderNumber,page:1,pageSize:25,includeThumbnails:false});
  expect(page.items.map(row=>row.id)).toEqual(tab===expected?[f.order.id]:[]);
 }
 expect((await repo.getAllOrdersPaginated(org,{search:f.order.orderNumber,page:1,pageSize:25,includeThumbnails:false})).totalCount).toBe(1);
});

test('latest catalog identity wins over stale copied text; legacy current Complete remains discoverable',async()=>{
 const f=await fixture(),repo=new OrdersRepository(db),args={search:f.order.orderNumber,page:1,pageSize:25,includeThumbnails:false};
 await db.update(orders).set({statusPillId:newPillId,statusPillValue:'Complete'}).where(eq(orders.id,f.order.id));
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'open'})).totalCount).toBe(1);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete'})).totalCount).toBe(0);
 await db.update(orders).set({statusPillId:null,statusPillValue:' COMPLETE '}).where(eq(orders.id,f.order.id));
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete'})).totalCount).toBe(1);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'open'})).totalCount).toBe(0);
});

test('actual staff status action persists Complete, keeps history, and a later selection restores Open',async()=>{
 const f=await fixture();
 const beforeJobs=await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id));
 const beforeLines=await db.select().from(orderLineItems).where(eq(orderLineItems.orderId,f.order.id));
 const [invoice]=await db.insert(invoices).values({organizationId:org,orderId:f.order.id,customerId:customer,createdByUserId:actor,invoiceNumber:Math.floor(Math.random()*100000000),status:'paid',total:'80',totalCents:8000,balanceDue:'0',amountPaid:'80'}).returning();
 const paymentsBefore=await db.select().from(payments).where(eq(payments.organizationId,org));
 const change=(pillId:string)=>request(app).patch(`/api/orders/${f.order.id}/status-pill`).set('x-role','member').send({statusPillId:pillId});
 const result=await change(completePillId);expect(result.status).toBe(200);expect(result.body.data).toMatchObject({state:'open',status:'in_production',statusPillValue:'Complete'});
 const repo=new OrdersRepository(db),args={search:f.order.orderNumber,page:1,pageSize:25,includeThumbnails:false};
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete'})).totalCount).toBe(1);
 expect((await preview(f)).body.data).toMatchObject({remainingProductionQuantity:8,remainingFulfillmentQuantity:8,activeProductionJobCount:3,alreadyOperationallyComplete:false});
 expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id))).toEqual(beforeJobs);
 expect(await db.select().from(orderLineItems).where(eq(orderLineItems.orderId,f.order.id))).toEqual(beforeLines);
 expect((await db.select().from(invoices).where(eq(invoices.id,invoice.id)))[0]).toEqual(invoice);
 expect(await db.select().from(payments).where(eq(payments.organizationId,org))).toEqual(paymentsBefore);
 expect((await change(completePillId)).status).toBe(200);
 expect((await change(newPillId)).status).toBe(200);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'open'})).totalCount).toBe(1);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'production_complete'})).totalCount).toBe(0);
 const history=await db.select().from(orderAuditLog).where(and(eq(orderAuditLog.orderId,f.order.id),eq(orderAuditLog.actionType,'status_pill_changed')));
 expect(history).toHaveLength(2);expect(history.map(row=>row.toStatus)).toEqual(['Complete','New']);
 const blocked=await request(app).patch(`/api/orders/${f.order.id}/status-pill`).set('x-tenant',foreign).send({statusPillId:completePillId});
 expect(blocked.status).not.toBe(200);
 expect((await repo.getAllOrdersPaginated(org,{...args,state:'open'})).totalCount).toBe(1);
});

test('sidebar Open count and paginated list share the same operational population after Complete',async()=>{
 const f=await fixture(),before=await computeOperationalSummary(org);
 await assignOrderStatusPill({organizationId:org,orderId:f.order.id,statusPillId:completePillId,actorUserId:actor});
 const after=await computeOperationalSummary(org);
 expect(after.orders).toBe(before.orders-1);
 const list=await new OrdersRepository(db).getAllOrdersPaginated(org,{state:'open',page:1,pageSize:1,includeThumbnails:false});
 expect(list.totalCount).toBe(after.orders);
});
