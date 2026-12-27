import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { db, pool } from '../db';
import { organizations, users, userOrganizations, customers, products, orders, orderLineItems, productionJobs, productionRuns, productionRunMembers, stations, productionStationSteps, invoices, payments, auditLogs, productionEvents, fulfillmentAdministrativeReconciliations, orderStatusPills, orderStatusEvents } from '@shared/schema';
import { fulfillmentEvents, inventoryReservations, materials, orderMaterialUsage } from '@shared/schema';
import { registerOrderRoutes } from '../routes/orders.routes';
import { seedDefaultPillsForOrg } from '../services/orderStatusPillService';
import { registerProductionBulletReconciliationRoutes } from '../routes/productionBulletReconciliation.routes';
import { getDailyProductionReport } from '../services/dailyProductionReport';
import { applyHistoricalCloseJobProductionRepair, previewHistoricalCloseJobProductionRepair } from '../services/historicalCloseJobProductionRepairService';

const org=randomUUID(), otherOrg=randomUUID(), actor=randomUUID(), stationId=randomUUID();
const poolSettings=(pool as typeof pool & {options:{max:number}}).options;
let customer:string, product:string;
let productionPillId: string;
const app=express();app.use(express.json());
const auth=(req:any,_res:any,next:any)=>{req.organizationId=req.headers['x-tenant']||org;req.orgRole=req.headers['x-role']||'admin';req.user={id:actor,role:req.orgRole};next();};
const admin=(req:any,res:any,next:any)=>['admin','owner'].includes(req.orgRole)?next():res.status(403).json({message:'Admin or owner required'});
let measuredQueries=0, measuring=false;
beforeAll(async()=>{
  const logger={logQuery:()=>{if(measuring)measuredQueries++;}};
  (db as any)._.session.logger=logger; (db as any)._.session.options.logger=logger;
  await db.insert(organizations).values([org,otherOrg].map(id=>({id,name:'Isolated Close Job QA',slug:id,settings:{preferences:{proofing:{policy:'manual_requested_only' as const}}}})));
  await seedDefaultPillsForOrg(org);
  [{ id: productionPillId }] = await db.select({ id: orderStatusPills.id }).from(orderStatusPills).where(and(eq(orderStatusPills.organizationId, org), eq(orderStatusPills.key, 'in_production'))).limit(1);
  await db.insert(users).values({id:actor,email:`${actor}@example.invalid`,role:'admin'});
  await db.insert(userOrganizations).values({userId:actor,organizationId:org,role:'admin'});
  [{id:customer}]=await db.insert(customers).values({organizationId:org,companyName:'Synthetic only',creditLimit:'100000',creditLimitConfiguredAt:new Date()}).returning();
  [{id:product}]=await db.insert(products).values({organizationId:org,name:'QA flatbed',description:'Synthetic',requiresProductionJob:true,requiresProofApproval:false,isActive:true}).returning();
  await db.insert(stations).values([{id:stationId,organizationId:org,key:'flatbed',name:'Flatbed',active:true},{id:randomUUID(),organizationId:org,key:'fulfillment',name:'Fulfillment',active:true}]);
  await db.insert(productionStationSteps).values({organizationId:org,stationKey:'flatbed',key:'queued',label:'Queued',sortOrder:0,active:true,triggers:[{type:'on_complete_route',config:{stationKey:'fulfillment',stepKey:'fulfillment'}}]});
  await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:admin,isAdminOrOwner:admin});
  registerProductionBulletReconciliationRoutes(app,{isAuthenticated:auth,tenantContext:auth});
},120000);
afterAll(async()=>{await pool.end();});
async function fixture(history=false, ownerCount=1) {
  const [order]=await db.insert(orders).values({organizationId:org,customerId:customer,createdByUserId:actor,orderNumber:`QA-${randomUUID()}`,state:'open',status:'in_production',statusPillId:productionPillId,statusPillValue:'In Production',shippingMethod:'ship'}).returning();
  const lines=await db.insert(orderLineItems).values(Array.from({length:3},(_,i)=>({orderId:order.id,productId:product,description:`Synthetic component ${i}`,quantity:10,unitPrice:'1',totalPrice:'10',workflowState:i===0?'in_production':'ready_for_production',status:'in_production',requiresDesign:false,requiresProofApproval:false,requiresPrepress:false,productType:'flatbed'}))).returning();
  const [job]=await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:lines[0]!.id,stationKey:'flatbed',stepKey:'queued',status:'in_progress',startedAt:new Date()}).returning();
  for(const line of lines.slice(1,ownerCount)) await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:line.id,stationKey:'flatbed',stepKey:'queued',status:'in_progress',startedAt:new Date()});
  if(history) await db.insert(productionJobs).values({organizationId:org,orderId:order.id,lineItemId:lines[1]!.id,stationKey:'flatbed',stepKey:'queued',status:'done',completedAt:new Date()});
  // This existing database column is intentionally accessed through canonical
  // routing SQL in production; it is not mapped on the legacy Drizzle model.
  await pool.query('update production_jobs set station_id=$1 where organization_id=$2 and order_id=$3',[stationId,org,order.id]);
  const [invoice]=await db.insert(invoices).values({organizationId:org,orderId:order.id,customerId:customer,createdByUserId:actor,invoiceNumber:Math.floor(Math.random()*100000000),status:'paid',total:'30',totalCents:3000,balanceDue:'0',amountPaid:'30'}).returning();
  return {order,lines,job,invoice};
}
const complete=(id:string)=>request(app).post(`/api/orders/${id}/complete-production`).send({confirmBypass:true,confirmProductionBootstrap:true,closeJobOverride:true,reconciliationReason:'historical_backlog_cleanup'});

async function terminalProductionRepairFixture() {
  const [order] = await db.insert(orders).values({
    organizationId: org, customerId: customer, createdByUserId: actor, orderNumber: `QA-REPAIR-${randomUUID()}`,
    state: 'production_complete', status: 'completed', fulfillmentStatus: 'delivered', shippingMethod: 'ship',
  }).returning();
  const [line] = await db.insert(orderLineItems).values({
    orderId: order.id, productId: product, description: 'Synthetic unowned line', quantity: 2, unitPrice: '1', totalPrice: '2',
    workflowState: 'needs_design', status: 'in_production', designStatus: 'needs_design',
    requiresDesign: true, requiresProofApproval: true, requiresPrepress: false, productType: 'flatbed',
  }).returning();
  return { order, line, input: { organizationId: org, orderId: order.id } };
}

async function recordLegacyRepairEvidence(orderId: string) {
  const [event] = await db.insert(fulfillmentEvents).values({
    organizationId: org, actorUserId: actor, entityType: 'ORDER', entityId: orderId,
    eventType: 'FULFILLMENT_HISTORICAL_RECONCILED',
    payloadJson: { source: 'administrative_historical_reconciliation', shipmentOrPickupEvidenceCreated: false, billingAutomationSuppressed: true },
  }).returning();
  const [audit] = await db.insert(auditLogs).values({
    organizationId: org, userId: actor, actionType: 'ORDER_HISTORICAL_FULFILLMENT_RECONCILED', entityType: 'order', entityId: orderId,
    description: 'Synthetic historical fulfillment reconciliation',
  }).returning();
  return { eventId: event.id, auditId: audit.id, actorUserId: actor };
}

test('terminal production repair previews and completes missing prerequisites without consuming a reserved material', async () => {
  const { order, line, input } = await terminalProductionRepairFixture();
  const evidence = await recordLegacyRepairEvidence(order.id);
  const [material] = await db.insert(materials).values({
    organizationId: org, name: 'Synthetic material', sku: randomUUID(), type: 'each', materialForm: 'each',
    inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: '1', stockQuantity: '10',
  }).returning();
  const [reservation] = await db.insert(inventoryReservations).values({
    organizationId: org, orderId: order.id, orderLineItemId: line.id, sourceType: 'PBV2_MATERIAL',
    sourceKey: material.sku, uom: 'each', qty: '2',
  }).returning();
  const orderJobs = () => db.select().from(productionJobs).where(eq(productionJobs.orderId, order.id));
  const preview = await previewHistoricalCloseJobProductionRepair(db, input);
  expect(preview).toMatchObject({
    safe: true, blockers: [], originalEvidence: evidence, proposedAdministrativeProductionQuantity: 2,
    targetLines: [{ lineItemId: line.id, quantity: 2, productionCompleteQuantity: 0 }],
  });
  expect(await orderJobs()).toEqual([]);
  const result = await applyHistoricalCloseJobProductionRepair(db, input);
  expect(result).toMatchObject({ status: 'applied', completedJobIds: [expect.any(String)] });
  const jobs = await orderJobs();
  expect(jobs).toContainEqual(expect.objectContaining({ id: result.completedJobIds?.[0], stationKey: 'flatbed', status: 'done' }));
  const [after] = await db.select().from(orders).where(eq(orders.id, order.id));
  expect(after).toEqual(order);
  const [updatedLine] = await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id));
  expect(updatedLine).toMatchObject({ requiresDesign: false, requiresProofApproval: false, designStatus: 'bypassed' });
  const events = await db.select().from(productionEvents).where(eq(productionEvents.productionJobId, result.completedJobIds![0]));
  expect(events.map(event => event.payload)).toEqual(expect.arrayContaining([
    expect.objectContaining({ eventType: 'production_prerequisites_bypassed', bypassedStages: ['Design', 'Proof'], historicalRepairEvidence: { eventId: evidence.eventId, auditId: evidence.auditId } }),
    expect.objectContaining({ eventType: 'production_job_completed', materialsConsumed: false }),
  ]));
  expect(await db.select().from(inventoryReservations).where(eq(inventoryReservations.id, reservation.id))).toEqual([reservation]);
  expect(await db.select().from(materials).where(eq(materials.id, material.id))).toEqual([material]);
  expect(await db.select().from(orderMaterialUsage).where(eq(orderMaterialUsage.orderId, order.id))).toEqual([]);
  await expect(applyHistoricalCloseJobProductionRepair(db, input)).resolves.toMatchObject({ status: 'already_repaired' });
  expect(await orderJobs()).toEqual(jobs);
});

test('terminal production repair rejects a foreign tenant, missing evidence, and active ownership without writes', async () => {
  const { order, line, input } = await terminalProductionRepairFixture();
  await expect(previewHistoricalCloseJobProductionRepair(db, { ...input, organizationId: otherOrg }))
    .resolves.toMatchObject({ found: false, safe: false, blockers: ['ORDER_NOT_FOUND'] });
  await expect(applyHistoricalCloseJobProductionRepair(db, input)).rejects.toMatchObject({
    code: 'HISTORICAL_PRODUCTION_REPAIR_BLOCKED',
    preview: { blockers: expect.arrayContaining(['UNPROVEN_LEGACY_CLOSE_JOB_OVERRIDE']) },
  });
  await recordLegacyRepairEvidence(order.id);
  const [job] = await db.insert(productionJobs).values({
    organizationId: org, orderId: order.id, lineItemId: line.id, stationKey: 'flatbed', stepKey: 'queued', status: 'queued',
  }).returning();
  await expect(applyHistoricalCloseJobProductionRepair(db, input)).rejects.toMatchObject({
    code: 'HISTORICAL_PRODUCTION_REPAIR_BLOCKED',
    preview: { blockers: expect.arrayContaining(['ACTIVE_PRODUCTION_OWNER_CONFLICT']) },
  });
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, order.id))).toEqual([job]);
  expect(await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id))).toEqual([line]);
});

test('stale production_complete parent cannot short-circuit two missing line owners', async () => {
  const f = await fixture();
  await db.update(orders).set({ state: 'production_complete', status: 'ready_for_shipment' }).where(eq(orders.id, f.order.id));
  const preview = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  expect(preview.body.data).toMatchObject({ productionComplete: false, productionBootstrapLineCount: 2, remainingProductionQuantity: 30 });
  const result = await complete(f.order.id);
  expect(result.status).toBe(200);
  expect(result.body).toMatchObject({ alreadyCompleted: false, completedJobCount: 3 });
  const fulfillment = await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup' });
  expect(fulfillment.status).toBe(200);
  expect((await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)))[0]).toEqual(f.invoice);
});

test('review token binds exact line ownership, quantities and prerequisite decisions', async () => {
  const f = await fixture();
  const read = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  expect(read.body.data.productionBootstrapLines).toEqual(expect.arrayContaining(f.lines.slice(1).map(line => expect.objectContaining({ lineItemId: line.id, description: line.description, quantity: 10, ownershipState: 'needs_bootstrap' }))));
  expect(read.body.data.previewToken).toMatch(/^[a-f0-9]{64}$/);
  await db.update(orderLineItems).set({ quantity: 12 }).where(eq(orderLineItems.id, f.lines[1]!.id));
  const result = await request(app).post(`/api/orders/${f.order.id}/complete-production`).send({ confirmBypass: true, confirmProductionBootstrap: true, closeJobOverride: true, expectedPreviewToken: read.body.data.previewToken });
  expect(result.status).toBe(409); expect(result.body).toMatchObject({ code: 'PRODUCTION_OVERRIDE_PREVIEW_STALE', committed: false });
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id))).toEqual([f.job]);
  const latest = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  await db.update(orderLineItems).set({ requiresProofApproval: true }).where(eq(orderLineItems.id, f.lines[2]!.id));
  const changedGate = await request(app).post(`/api/orders/${f.order.id}/complete-production`).send({ confirmBypass: true, confirmProductionBootstrap: true, closeJobOverride: true, expectedPreviewToken: latest.body.data.previewToken });
  expect(changedGate.status).toBe(409); expect(changedGate.body.code).toBe('PRODUCTION_OVERRIDE_PREVIEW_STALE');
});

test('reviewed production then fulfillment uses committed tokens and duplicate-safe readback', async () => {
  const f = await fixture();
  expect((await getDailyProductionReport(org)).overview.some(row => row.orderId === f.order.id)).toBe(true);
  const preview = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  const body = { confirmBypass: true, confirmProductionBootstrap: true, closeJobOverride: true, expectedPreviewToken: preview.body.data.previewToken };
  const first = await request(app).post(`/api/orders/${f.order.id}/complete-production`).send(body);
  expect(first.status).toBe(200); expect(first.body.nextPreviewToken).toMatch(/^[a-f0-9]{64}$/);
  const retry = await request(app).post(`/api/orders/${f.order.id}/complete-production`).send(body);
  expect(retry.status).toBe(200); expect(retry.body.alreadyCompleted).toBe(true);
  const stale = await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup', expectedPreviewToken: preview.body.data.previewToken });
  expect(stale.status).toBe(409); expect(stale.body.code).toBe('PRODUCTION_OVERRIDE_PREVIEW_STALE');
  const close = () => request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup', expectedPreviewToken: first.body.nextPreviewToken });
  expect((await close()).status).toBe(200); expect((await close()).status).toBe(200);
  const [completedOrder] = await db.select({ statusPillId: orders.statusPillId, statusPillValue: orders.statusPillValue }).from(orders).where(eq(orders.id, f.order.id));
  expect(completedOrder.statusPillValue).toBe('Complete');
  const bulletEvents = await db.select().from(orderStatusEvents).where(and(eq(orderStatusEvents.orderId, f.order.id), eq(orderStatusEvents.toStatusKey, 'complete')));
  expect(bulletEvents).toHaveLength(1);
  expect((await getDailyProductionReport(org)).overview.some(row => row.orderId === f.order.id)).toBe(false);
  expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId, f.order.id))).toHaveLength(3);
  const readback = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  expect(readback.body.data).toMatchObject({ productionComplete: true, alreadyOperationallyComplete: true, remainingProductionQuantity: 0, remainingFulfillmentQuantity: 0, canCloseJobOverride: false });
});

test('historical audit is read-only and an explicitly confirmed tenant-scoped repair is idempotent', async () => {
  const f = await fixture();
  expect((await complete(f.order.id)).status).toBe(200);
  expect((await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup' })).status).toBe(200);
  const [invoiceBefore] = await db.select().from(invoices).where(eq(invoices.id, f.invoice.id));
  await db.update(orders).set({ statusPillId: productionPillId, statusPillValue: 'In Production' }).where(eq(orders.id, f.order.id));
  const dryRun = await request(app).get('/api/production-bullet-reconciliation').query({ orderNumber: f.order.orderNumber });
  expect(dryRun.status).toBe(200);
  expect(dryRun.body.data.candidates).toEqual([expect.objectContaining({ orderId: f.order.id, currentPillKey: 'in_production', repairEligible: true })]);
  expect((await db.select({ statusPillValue: orders.statusPillValue }).from(orders).where(eq(orders.id, f.order.id)))[0].statusPillValue).toBe('In Production');
  const applyBody = { orderId: f.order.id, confirmOrderId: f.order.id, reason: 'Confirmed stale production bullet after completed Close Job Override' };
  expect((await request(app).post('/api/production-bullet-reconciliation/apply').send({ ...applyBody, confirmOrderId: 'wrong' })).status).toBe(400);
  expect((await request(app).post('/api/production-bullet-reconciliation/apply').set('x-tenant', otherOrg).send(applyBody)).status).toBe(404);
  const applied = await request(app).post('/api/production-bullet-reconciliation/apply').send(applyBody);
  expect(applied.status).toBe(200);
  expect(applied.body.data).toMatchObject({ changed: true, before: { currentPillKey: 'in_production' }, after: { currentPillKey: 'complete' } });
  const repeated = await request(app).post('/api/production-bullet-reconciliation/apply').send(applyBody);
  expect(repeated.status).toBe(200);
  expect(repeated.body.data.changed).toBe(false);
  expect((await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)))[0]).toEqual(invoiceBefore);
  expect(await db.select().from(payments).where(eq(payments.invoiceId, f.invoice.id))).toEqual([]);
});

test('operationally complete parent with unresolved production cannot be repaired by status alone', async () => {
  const f = await fixture();
  await db.update(orders).set({ state: 'production_complete', status: 'operationally_complete' }).where(eq(orders.id, f.order.id));
  const dryRun = await request(app).get('/api/production-bullet-reconciliation').query({ orderNumber: f.order.orderNumber });
  expect(dryRun.body.data.candidates).toEqual([]);
  expect(dryRun.body.data.conflicts).toEqual([expect.objectContaining({ orderId: f.order.id, exclusionReason: 'PRODUCTION_OBLIGATIONS_OUTSTANDING' })]);
  const report = await getDailyProductionReport(org);
  expect(report.overview.some(row => row.orderId === f.order.id)).toBe(true);
  expect(report.diagnostics.completedOrderConflictIds).toContain(f.order.id);
  const result = await request(app).post('/api/production-bullet-reconciliation/apply').send({ orderId: f.order.id, confirmOrderId: f.order.id, reason: 'Attempted incomplete Order repair must be rejected' });
  expect(result.status).toBe(409);
  expect((await db.select({ statusPillValue: orders.statusPillValue }).from(orders).where(eq(orders.id, f.order.id)))[0].statusPillValue).toBe('In Production');
});

test('stale production_complete recovery rolls back bootstrap and parent on late failure', async () => {
  const f = await fixture(), fn = `qa_bootstrap_fail_${randomUUID().replaceAll('-', '')}`;
  const [before] = await db.update(orders).set({ state: 'production_complete', status: 'ready_for_shipment' }).where(eq(orders.id, f.order.id)).returning();
  await pool.query(`create function ${fn}() returns trigger language plpgsql as $$ begin if NEW.order_id='${f.order.id}' AND NEW.line_item_id='${f.lines[2]!.id}' then raise exception 'Synthetic owner creation failure' using errcode='23514'; end if; return NEW; end; $$`);
  await pool.query(`create trigger ${fn}_tr before insert on production_jobs for each row execute function ${fn}()`);
  try {
    const result = await complete(f.order.id); expect(result.status).toBe(500); expect(result.body.committed).toBe(false);
    expect((await db.select().from(orders).where(eq(orders.id, f.order.id)))[0]).toEqual(before);
    expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id))).toEqual([f.job]);
    expect(await db.select().from(productionEvents).where(eq(productionEvents.orderId, f.order.id))).toHaveLength(0);
    expect(await db.select().from(orderLineItems).where(eq(orderLineItems.orderId, f.order.id))).toEqual(f.lines);
  } finally { await pool.query(`drop trigger ${fn}_tr on production_jobs`); await pool.query(`drop function ${fn}()`); }
});

test('fulfillment failure rolls back allocations without undoing prior committed production', async () => {
  const f = await fixture(), fn = `qa_fulfillment_fail_${randomUUID().replaceAll('-', '')}`;
  expect((await complete(f.order.id)).status).toBe(200);
  await pool.query(`create function ${fn}() returns trigger language plpgsql as $$ begin if NEW.entity_id='${f.order.id}' AND NEW.event_type='FULFILLMENT_HISTORICAL_RECONCILED' then raise exception 'Synthetic fulfillment failure' using errcode='23514'; end if; return NEW; end; $$`);
  await pool.query(`create trigger ${fn}_tr before insert on fulfillment_events for each row execute function ${fn}()`);
  try {
    const result = await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup' });
    expect(result.status).toBe(500);
    expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId, f.order.id))).toHaveLength(0);
    const preview = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
    expect(preview.body.data).toMatchObject({ productionComplete: true, remainingFulfillmentQuantity: 30 });
    expect((await db.select().from(invoices).where(eq(invoices.id, f.invoice.id)))[0]).toEqual(f.invoice);
  } finally { await pool.query(`drop trigger ${fn}_tr on fulfillment_events`); await pool.query(`drop function ${fn}()`); }
});

test('single unowned line requires acknowledgement and then completes through canonical routing', async () => {
  const f = await fixture();
  await db.delete(productionJobs).where(eq(productionJobs.id, f.job.id));
  for (const line of f.lines.slice(1)) await db.delete(orderLineItems).where(eq(orderLineItems.id, line.id));
  const missing = await request(app).post(`/api/orders/${f.order.id}/complete-production`).send({ confirmBypass: true, closeJobOverride: true });
  expect(missing.status).toBe(409); expect(missing.body.code).toBe('PRODUCTION_BOOTSTRAP_CONFIRMATION_REQUIRED');
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id))).toHaveLength(0);
  const success = await complete(f.order.id); expect(success.status).toBe(200); expect(success.body.completedJobCount).toBe(1);
});

test('legitimate completed history is preserved while active and never-started siblings complete', async () => {
  const f = await fixture(true);
  await db.update(orderLineItems).set({ workflowState: 'completed', status: 'complete' }).where(eq(orderLineItems.id, f.lines[1]!.id));
  const history = await db.select().from(productionJobs).where(eq(productionJobs.lineItemId, f.lines[1]!.id));
  expect((await complete(f.order.id)).status).toBe(200);
  expect(await db.select().from(productionJobs).where(eq(productionJobs.lineItemId, f.lines[1]!.id))).toEqual(history);
  expect((await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({ reason: 'historical_backlog_cleanup' })).status).toBe(200);
});

test('two concurrent reviewed submissions produce one canonical owner and completion per line', async () => {
  const f = await fixture();
  const preview = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  const call = () => request(app).post(`/api/orders/${f.order.id}/complete-production`).send({ confirmBypass: true, confirmProductionBootstrap: true, closeJobOverride: true, expectedPreviewToken: preview.body.data.previewToken });
  const results = await Promise.all([call(), call()]);
  expect(results.map(result => result.status)).toEqual([200, 200]);
  expect(results.filter(result => result.body.alreadyCompleted)).toHaveLength(1);
  const jobs = await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id));
  expect(jobs.filter(job => job.status === 'done')).toHaveLength(3);
  expect(jobs.filter(job => job.stationKey === 'fulfillment')).toHaveLength(3);
});

test('confirmation is rechecked after a real concurrent line lock, not before it', async () => {
  const f = await fixture(), gate = await pool.connect();
  const preview = await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  let pending: Promise<request.Response> | undefined;
  await gate.query('BEGIN');
  try {
    await gate.query('select id from order_line_items where id=$1 for update', [f.lines[1]!.id]);
    pending = request(app).post(`/api/orders/${f.order.id}/complete-production`).send({ confirmBypass: true, confirmProductionBootstrap: true, closeJobOverride: true, expectedPreviewToken: preview.body.data.previewToken }).then(result => result);
    const until=Date.now()+2000; let waiting=false;
    while (Date.now()<until) {
      const blocked=await pool.query("select pid from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%order_line_items%' and pid<>pg_backend_pid()");
      if (blocked.rowCount) { waiting=true; break; } await new Promise(resolve=>setTimeout(resolve,10));
    }
    expect(waiting).toBe(true);
    await gate.query('update order_line_items set quantity=11 where id=$1', [f.lines[1]!.id]);
    await gate.query('COMMIT');
  } finally { await gate.query('ROLLBACK'); gate.release(); }
  const result=await pending!;
  expect(result.status).toBe(409); expect(result.body.code).toBe('PRODUCTION_OVERRIDE_PREVIEW_STALE');
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId, f.order.id))).toEqual([f.job]);
});

test.each(['closed','canceled'] as const)('historical %s parent cannot be resurrected', async state => {
  const f = await fixture();
  const [before] = await db.update(orders).set({ state }).where(eq(orders.id, f.order.id)).returning();
  const result=await complete(f.order.id);
  expect(result.status).toBe(409);expect(result.body.code).toBe('CLOSE_JOB_OVERRIDE_TERMINAL_ORDER');
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(before);
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id))).toEqual([f.job]);
});

test('one active owner and two missing owners complete via canonical bootstrap without financial changes',async()=>{
  const f=await fixture(); const started=Date.now(); const result=await complete(f.order.id);
  console.info('[Close Job synthetic result]',{durationMs:Date.now()-started,status:result.status,code:result.body.code,completedJobCount:result.body.completedJobCount});
  expect(result.status).toBe(200);
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toMatchObject({state:'production_complete',status:'ready_for_shipment'});
  expect((await db.select().from(invoices).where(eq(invoices.id,f.invoice.id)))[0]).toEqual(f.invoice);
});

test('terminal station history rejects bootstrap once with actionable review guidance',async()=>{
  const f=await fixture(true); const started=Date.now(); const result=await complete(f.order.id);
  console.info('[Close Job history result]',{durationMs:Date.now()-started,status:result.status,code:result.body.code});
  expect(result.status).toBe(409);expect(result.body.code).toBe('PRODUCTION_BOOTSTRAP_REVIEW_REQUIRED');
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(f.order);
  expect((await db.select().from(invoices).where(eq(invoices.id,f.invoice.id)))[0]).toEqual(f.invoice);
});

test('parent-line lock inversion does not deadlock concurrent canonical production updates',async()=>{
  const f=await fixture(), gate=await pool.connect();
  let pending:Promise<request.Response>|undefined, gateFailure:unknown;
  await gate.query('BEGIN'); await gate.query("SET LOCAL statement_timeout='6s'");
  try {
    await gate.query('select id from order_line_items where id=$1 for update',[f.lines[0]!.id]);
    pending=complete(f.order.id).then(result=>result);
    const until=Date.now()+6000; let blocked=false;
    while(Date.now()<until){
      const waiters=await pool.query("select pid from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like '%order_line_items%' and pid<>pg_backend_pid()");
      if(waiters.rowCount){blocked=true;break;} await new Promise(resolve=>setTimeout(resolve,20));
    }
    expect(blocked).toBe(true);
    // Normal production holds its line before updating the parent projection.
    await gate.query('update orders set updated_at=updated_at where id=$1',[f.order.id]);
    await gate.query('COMMIT');
  } catch(error){gateFailure=error;await gate.query('ROLLBACK');}
  finally {gate.release();}
  const result=await pending!;
  console.info('[Close Job lock reproduction]',{gateCode:(gateFailure as {code?:string})?.code,status:result.status,code:result.body.code});
  expect(gateFailure).toBeUndefined(); expect(result.status).toBe(200);
},15000);

test.each([3,1])('performance baseline: %i existing owners, remaining lines bootstrap',async ownerCount=>{
  const samples:Array<{durationMs:number;queries:number}>=[];
  for(let i=0;i<3;i++){
    const f=await fixture(false,ownerCount); measuredQueries=0;measuring=true;const started=performance.now();
    let result:request.Response;
    try {result=await complete(f.order.id);}finally{measuring=false;}
    samples.push({durationMs:Math.round(performance.now()-started),queries:measuredQueries});
    expect(result.status).toBe(200);
    expect(measuredQueries).toBeLessThan(ownerCount===3?131:191);
  }
  console.info('[Close Job performance]',{ownerCount,bootstrapLines:3-ownerCount,samples});
});

test('override does not require another pool connection while holding its transaction connection',async()=>{
  const f=await fixture(), priorMax=poolSettings.max;
  poolSettings.max=Math.max(pool.totalCount,2);
  const reserved=[]; let completed=false, pending:Promise<request.Response>|undefined, completedWhileReserved=false, waiting=0;
  try {
    for(let i=0;i<poolSettings.max-1;i++)reserved.push(await pool.connect());
    pending=complete(f.order.id).then(result=>{completed=true;return result;});
    const until=Date.now()+2500;
    while(!completed && Date.now()<until){waiting=Math.max(waiting,pool.waitingCount);await new Promise(resolve=>setTimeout(resolve,10));}
    completedWhileReserved=completed;
  } finally {for(const client of reserved)client.release();poolSettings.max=priorMax;}
  const result=await pending!;
  console.info('[Close Job pool contention]',{completedWhileReserved,peakWaitingConnections:waiting,status:result.status});
  expect(result.status).toBe(200); expect(completedWhileReserved).toBe(true);
},15000);

test('all lines without owners and mixed complete lines retain quantities and bootstrap acknowledgement',async()=>{
  const f=await fixture();await db.delete(productionJobs).where(eq(productionJobs.id,f.job.id));
  await db.update(orderLineItems).set({workflowState:'completed',status:'complete'}).where(eq(orderLineItems.id,f.lines[2]!.id));
  const before=await request(app).get(`/api/orders/${f.order.id}/historical-fulfillment-reconciliation`);
  expect(before.body.data).toMatchObject({productionBootstrapLineCount:2,remainingProductionQuantity:20});
  const missing=await request(app).post(`/api/orders/${f.order.id}/complete-production`).send({confirmBypass:true,closeJobOverride:true});
  expect(missing.status).toBe(409);expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(f.order);
  const result=await complete(f.order.id);expect(result.status).toBe(200);expect(result.body.completedJobCount).toBe(2);
  expect(await db.select().from(productionJobs).where(eq(productionJobs.lineItemId,f.lines[2]!.id))).toHaveLength(0);
});

test('concurrent duplicate override requests commit one completion per physical line',async()=>{
  const f=await fixture();const results=await Promise.all([complete(f.order.id),complete(f.order.id)]);
  expect(results.map(result=>result.status)).toEqual([200,200]);
  const jobs=await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id));
  expect(jobs.filter(job=>job.status==='done')).toHaveLength(3);expect(jobs.filter(job=>job.stationKey==='fulfillment')).toHaveLength(3);
  expect(results.filter(result=>result.body.alreadyCompleted)).toHaveLength(1);
});

test('an unavailable Complete pill rolls back final completion and a retry reconciles it once',async()=>{
  const f=await fixture();
  expect((await complete(f.order.id)).status).toBe(200);
  const [completePill]=await db.select({id:orderStatusPills.id}).from(orderStatusPills).where(and(eq(orderStatusPills.organizationId,org),eq(orderStatusPills.key,'complete'))).limit(1);
  await db.update(orderStatusPills).set({isActive:false}).where(eq(orderStatusPills.id,completePill.id));
  try {
    const failed=await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({reason:'historical_backlog_cleanup'});
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toMatchObject({statusPillId:productionPillId,statusPillValue:'In Production'});
    expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId,f.order.id))).toHaveLength(0);
  } finally {
    await db.update(orderStatusPills).set({isActive:true}).where(eq(orderStatusPills.id,completePill.id));
  }
  expect((await request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({reason:'historical_backlog_cleanup'})).status).toBe(200);
  expect((await db.select({statusPillValue:orders.statusPillValue}).from(orders).where(eq(orders.id,f.order.id)))[0].statusPillValue).toBe('Complete');
  expect(await db.select().from(orderStatusEvents).where(and(eq(orderStatusEvents.orderId,f.order.id),eq(orderStatusEvents.toStatusKey,'complete')))).toHaveLength(1);
});

test('Combined Run ownership blocks before mutation and preserves run quantities',async()=>{
  const f=await fixture();const [run]=await db.insert(productionRuns).values({organizationId:org,runNumber:Math.floor(Math.random()*100000000),stationKey:'flatbed',status:'in_production',startedAt:new Date(),createdByUserId:actor}).returning();
  const [member]=await db.insert(productionRunMembers).values({organizationId:org,productionRunId:run.id,productionJobId:f.job.id,orderLineItemId:f.lines[0]!.id,allocatedQuantity:10,remainingQuantity:10}).returning();
  const result=await complete(f.order.id);expect(result.status).toBe(409);expect(result.body.code).toBe('PRODUCTION_RUN_OUTCOME_REQUIRED');
  expect((await db.select().from(productionRunMembers).where(eq(productionRunMembers.id,member.id)))[0]).toEqual(member);
  expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(f.order);
});

test('lock contention returns a bounded retryable rollback without losing ownership or audit',async()=>{
  const f=await fixture(), gate=await pool.connect();await gate.query('BEGIN');
  try {
    await gate.query('select id from order_line_items where id=$1 for update',[f.lines[0]!.id]);
    const started=performance.now(), result=await complete(f.order.id);
    expect(result.status).toBe(409);expect(result.body).toMatchObject({code:'PRODUCTION_OVERRIDE_BUSY',retryable:true,committed:false});
    expect(performance.now()-started).toBeLessThan(6000);
    expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(f.order);
    expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0]).toEqual(f.job);
    expect(await db.select().from(productionEvents).where(eq(productionEvents.orderId,f.order.id))).toHaveLength(0);
  } finally {await gate.query('ROLLBACK');gate.release();}
},10000);

test('late transaction failure rolls back every completed/bootstrap line, parent, events and audit',async()=>{
  const f=await fixture(), fn=`qa_close_failure_${randomUUID().replaceAll('-','')}`;
  await pool.query(`create function ${fn}() returns trigger language plpgsql as $$ begin if NEW.order_id='${f.order.id}' AND NEW.type='note' AND NEW.payload->>'eventType'='order_ready_for_fulfillment' then raise exception 'Synthetic final handoff failure' using errcode='23514'; end if; return NEW; end; $$`);
  await pool.query(`create trigger ${fn}_tr before insert on production_events for each row execute function ${fn}()`);
  try {
    const result=await complete(f.order.id);expect(result.status).toBe(500);expect(result.body.committed).toBe(false);expect(result.body.message).not.toContain('insert into');
    expect((await db.select().from(orders).where(eq(orders.id,f.order.id)))[0]).toEqual(f.order);
    expect(await db.select().from(orderLineItems).where(eq(orderLineItems.orderId,f.order.id))).toEqual(f.lines);
    expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id))).toEqual([f.job]);
    expect(await db.select().from(productionEvents).where(eq(productionEvents.orderId,f.order.id))).toHaveLength(0);
    expect((await db.select().from(invoices).where(eq(invoices.id,f.invoice.id)))[0]).toEqual(f.invoice);
  } finally {await pool.query(`drop trigger ${fn}_tr on production_events`);await pool.query(`drop function ${fn}()`);}
});

test('operational completion is idempotent, preserves financial records and rejects foreign tenant/role',async()=>{
  const f=await fixture();
  expect((await request(app).post(`/api/orders/${f.order.id}/complete-production`).set('x-role','employee').send({confirmBypass:true})).status).toBe(403);
  expect((await request(app).post(`/api/orders/${f.order.id}/complete-production`).set('x-tenant',otherOrg).send({confirmBypass:true,closeJobOverride:true})).status).toBe(404);
  const financialBefore=await db.select().from(payments).where(eq(payments.organizationId,org));
  expect((await complete(f.order.id)).status).toBe(200);
  const reconcile=()=>request(app).post(`/api/orders/${f.order.id}/reconcile-historical-fulfillment`).send({reason:'historical_backlog_cleanup'});
  expect((await reconcile()).status).toBe(200);expect((await reconcile()).status).toBe(200);
  const [saved]=await db.select().from(orders).where(eq(orders.id,f.order.id));expect(saved!.fulfillmentStatus).toBe('delivered');
  expect(['closed','production_complete']).toContain(saved!.state);
  expect(await db.select().from(fulfillmentAdministrativeReconciliations).where(eq(fulfillmentAdministrativeReconciliations.orderId,f.order.id))).toHaveLength(3);
  expect((await db.select().from(invoices).where(eq(invoices.id,f.invoice.id)))[0]).toEqual(f.invoice);
  expect(await db.select().from(payments).where(eq(payments.organizationId,org))).toEqual(financialBefore);
});

test('administrative bootstrap cannot bypass canonical customer credit release',async()=>{
  const f=await fixture();
  await db.update(orders).set({total:'300000'}).where(eq(orders.id,f.order.id));
  const result=await complete(f.order.id);expect(result.status).toBe(409);expect(result.body.code).toBe('PRODUCTION_CREDIT_HOLD');
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id,f.job.id)))[0]).toEqual(f.job);
  expect(await db.select().from(productionJobs).where(eq(productionJobs.orderId,f.order.id))).toHaveLength(1);
  expect((await db.select().from(invoices).where(eq(invoices.id,f.invoice.id)))[0]).toEqual(f.invoice);
});
