import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { shipments, shipmentPackages, upsLabelPurchases, upsPackageLabels, upsShipmentRateQuotes } from '@shared/schema';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { auditLogs, directPrintJobs, fileRecords, lineItemFiles, storagePlacements, storageProviderConfigs, localBridgeAgents, organizationAiSettings, organizations, orderLineItems, orders, printerProfiles, productionJobs, productionRunMembers, productionRuns, productionStationSteps, products, stations, userOrganizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { registerPrinterProfileRoutes } from '../routes/printerProfiles.routes';
import { registerLocalBridgeRoutes } from '../routes/localBridge.routes';
import { registerProductionRunRoutes } from '../routes/productionRuns.routes';
import { registerProductionConfigRoutes } from '../routes/productionConfig.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { storageApplicationService } from '../services/storage/StorageApplicationService';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');
const organizationId = randomUUID(), userId = randomUUID();
const actor = { organizationId, userId, permissions: ['assistant.internal_staff'], organizationRole: 'admin' };
const app = express(); app.use(express.json());
const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole: req.header('X-Fixture-Membership') ?? 'admin', user: { id: userId, role: 'admin' } }); next(); };
const middleware = { isAuthenticated: identity, tenantContext: identity, isAdminOrOwner: identity, assertInternalUser: () => true };
registerPrinterProfileRoutes(app, middleware);
registerLocalBridgeRoutes(app, { ...middleware, requireOrgOwnerAdmin: identity });
registerProductionConfigRoutes(app, middleware);
registerProductionRunRoutes(app, middleware);
registerAssistantExecutionRoutes(app, middleware);
const registry = staffOperationsFor(app);
const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
const review = (id: string, args: Record<string, unknown>) => dispatchNativeGoFixture(app, gateway, actor, id, args);
beforeAll(async () => {
  await db.insert(organizations).values({ id: organizationId, slug: organizationId, name: 'Shop floor fixture' });
  await db.insert(users).values({ id: userId, role: 'admin' });
  await db.insert(userOrganizations).values({ organizationId, userId, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
});
afterAll(() => pool.end());

test('native and GO print the identical durable selection through authenticated fake-agent claim and document delivery', async () => {
  const token=randomUUID(), queue='Offline fixture', alternate='Other fixture';
  const [agent]=await db.insert(localBridgeAgents).values({organizationId,name:'Fake workstation',status:'active',tokenHash:createHash('sha256').update(token).digest('hex'),agentVersion:'1.0.33',knownWindowsQueues:[queue,alternate],lastSeenAt:new Date()}).returning();
  const profile={displayName:'Fixture receipt',printerType:'production_ticket',receiptWidthMm:'80',windowsQueueName:queue,printAgentId:agent.id,supportedDocuments:['traveler','packing_slip','package_ticket','shipment_manifest']};
  await (await review('printing.profiles.create',{profile})).go().expect(200);
  const [printer]=await db.select().from(printerProfiles).where(eq(printerProfiles.printAgentId,agent.id));
  const [product]=await db.insert(products).values({organizationId,name:'Printed fixture',description:'Synthetic'}).returning();
  const [order]=await db.insert(orders).values({organizationId,orderNumber:randomUUID(),createdByUserId:userId,shippingMethod:'pickup'}).returning();
  const [line]=await db.insert(orderLineItems).values({orderId:order.id,productId:product.id,description:'Reviewed text',quantity:2,unitPrice:'1',totalPrice:'2'}).returning();
  const [job]=await db.insert(productionJobs).values({organizationId,orderId:order.id,lineItemId:line.id,stationKey:'roll',status:'queued'}).returning();
  const origin=process.env.APP_PUBLIC_WEB_ORIGIN;process.env.APP_PUBLIC_WEB_ORIGIN='https://dev.printershero.com';
  const rows=[{key:'orderNumber',label:'Order',value:'Reviewed text',format:{show:true,order:1,fontSize:'normal',fontWeight:'normal',align:'left',dividerBefore:false,dividerAfter:false}}];
  try {
    const cases:[string,string,Record<string,string>,Record<string,unknown>,string][]=[
      ['printing.ticket.queue',`/api/production/jobs/${job.id}/direct-print/ticket`,{jobId:job.id},{destinationId:printer.id,ticket:{reason:'standard',rows,reprintCount:0,artworkSets:[]}},'document'],
      ['printing.traveler.direct_job',`/api/orders/${order.id}/direct-print/traveler`,{orderId:order.id},{destinationId:printer.id,copies:2},'traveler'],
      ['printing.item_tag.queue',`/api/orders/${order.id}/direct-print/item-tag`,{orderId:order.id},{destinationId:printer.id,selection:{scope:'order'}},'item-tag'],
      ['printing.traveler.pickup_job',`/api/orders/${order.id}/direct-print/pickup-travelers`,{orderId:order.id},{destinationId:printer.id,lineQuantities:[{orderLineItemId:line.id,quantity:1}]},'traveler'],
      ['printing.profiles.test_job',`/api/printer-profiles/${printer.id}/test-print`,{profileId:printer.id},{},'document'],
    ];
    const shipmentId=randomUUID(),packageId=randomUUID();
    const party={name:'Fixture',company:null,address1:null,address2:null,city:null,state:null,postalCode:null,country:null,phone:null,email:null};
    await db.insert(shipments).values({id:shipmentId,organizationId,orderId:order.id,status:'SHIPPED',documentSnapshot:{version:1,basis:'shipped',organizationId,shipmentId,capturedAt:new Date().toISOString(),shipmentReference:'Synthetic shipment',shipDate:null,carrier:null,serviceLevel:null,trackingNumber:null,destination:party,sender:party,blindShipping:false,orders:[],lines:[],internalNotes:null,packages:[{id:packageId,ordinal:1,packageReference:'Box A',weightLbs:null,dimLengthIn:null,dimWidthIn:null,dimHeightIn:null,internalNotes:null,lines:[]}]}});
    for(const documentType of ['packing_slip','shipment_manifest','package_ticket']) cases.push(['printing.shipping.document',`/api/fulfillment/shipments/${shipmentId}/direct-print`,{shipmentId},{printerProfileId:printer.id,copies:1,documentType,...(documentType==='package_ticket'?{packageId}:{})},'document']);
    await db.insert(shipmentPackages).values({organizationId,shipmentId,id:packageId,ordinal:1,packageReference:'Fixture box'});
    const [labelPrinter]=await db.insert(printerProfiles).values({organizationId,displayName:'Fixture label',printAgentId:agent.id,windowsQueueName:queue,printerType:'shipping_label',supportedDocuments:['ups_label']}).returning();
    const [quote]=await db.insert(upsShipmentRateQuotes).values({organizationId,shipmentId,requestFingerprint:'f'.repeat(64),rates:[],expiresAt:new Date()}).returning();
    const [purchase]=await db.insert(upsLabelPurchases).values({organizationId,shipmentId,quoteId:quote.id,status:'PURCHASED',environment:'live',serviceCode:'00',serviceName:'Fixture',estimateCents:0,estimateCurrency:'USD',providerTransactionId:randomUUID().replace(/-/g,''),requestFingerprint:'f'.repeat(64)}).returning();
    const bytes=readFileSync('server/tests/fixtures/shipping-labels/landscape-left.gif');
    await db.insert(upsPackageLabels).values({organizationId,purchaseId:purchase.id,packageId,labelBytes:bytes,labelSha256:createHash('sha256').update(bytes).digest('hex'),trackingNumber:'SYNTHETIC-FIXTURE',labelFormat:'GIF'});
    cases.push(['printing.shipping.ups_label',`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchase.id}/packages/${packageId}/direct-print`,{shipmentId,purchaseId:purchase.id,packageId},{printerProfileId:labelPrinter.id,copies:1},'document']);
    for(const [id,path,params,body,renderer] of cases){
      const requestKey=randomUUID(), args={...params,...body,requestKey};
      const go=await review(id,id==='printing.traveler.pickup_job'?{request:args,requestKey}:id==='printing.shipping.document'?{...params,request:{...body,requestKey},requestKey}:args); await go.go().expect(200); await go.go().expect(200);
      const result=await request(app).post(path).set('Idempotency-Key',requestKey).send({...body,requestKey}).expect(200);
      expect(result.body.data.duplicate).toBe(true);
      const url=`/api/local-bridge/direct-print/jobs/${result.body.data.id}`;
      const claimed=await request(app).post(url+'/claim').auth(token,{type:'bearer'}).expect(200);expect(claimed.body.data.queueName).toBe(queue);
      await request(app).post(url+'/claim').auth(token,{type:'bearer'}).expect(409);
      await db.update(orderLineItems).set({description:'Unreviewed change'}).where(eq(orderLineItems.id,line.id));
      expect(JSON.stringify((await request(app).get(url+'/'+renderer).auth(token,{type:'bearer'}).expect(200)).body)).not.toContain('Unreviewed change');
      await db.update(orderLineItems).set({description:'Reviewed text'}).where(eq(orderLineItems.id,line.id));
      const fresh=await request(app).post(path).set('Idempotency-Key',randomUUID()).send(body).expect(202);
      const changed=id==='printing.shipping.ups_label'?labelPrinter.id:printer.id;
      await request(app).patch('/api/printer-profiles/'+changed).send({windowsQueueName:alternate}).expect(200);
      await request(app).post(`/api/local-bridge/direct-print/jobs/${fresh.body.data.id}/claim`).auth(token,{type:'bearer'}).expect(409);
      await request(app).patch('/api/printer-profiles/'+changed).send({windowsQueueName:queue}).expect(200);
    }
  } finally {if(origin===undefined)delete process.env.APP_PUBLIC_WEB_ORIGIN;else process.env.APP_PUBLIC_WEB_ORIGIN=origin;}
});

test('Quick Note freezes mapped destination, queues only after approval, never accepts arbitrary delivery, and deduplicates across UI and review', async () => {
  const token = randomUUID(); // synthetic bridge identity, never used by a real agent
  const [agent] = await db.insert(localBridgeAgents).values({ organizationId, name: 'Unconnected fixture', status: 'active', tokenHash: createHash('sha256').update(token).digest('hex'), agentVersion: '1.0.33', knownWindowsQueues: ['fixture A', 'fixture B'] }).returning();
  const [printer] = await db.insert(printerProfiles).values({ organizationId, displayName: 'Packing', printerType: 'production_ticket', windowsQueueName: 'fixture A', printAgentId: agent.id, supportedDocuments: ['traveler'] }).returning();
  const id = 'printing.quickNote.submit', path = '/api/direct-print/quick-note';
  const input = { destinationId: printer.id, requestKey: randomUUID(), copies: 2, note: 'Check sleeve count' };
  const jobs = () => db.select().from(directPrintJobs).where(eq(directPrintJobs.agentId, agent.id));
  const listed = await request(app).get(path + '-destinations').expect(200);
  expect(listed.body.data).toContainEqual(expect.objectContaining({ id: printer.id, available: true }));
  expect(JSON.stringify(listed.body)).not.toContain('fixture A');
  await expect(registry.preview(id, actor, { ...input, url: 'https://example.invalid' })).rejects.toMatchObject({ status: 400 });
  await expect(registry.preview(id, { ...actor, organizationId: randomUUID() }, input)).rejects.toMatchObject({ status: 409 });
  const stale = await review(id, input);
  expect(await jobs()).toHaveLength(0);
  await db.update(printerProfiles).set({ windowsQueueName: 'fixture B' }).where(eq(printerProfiles.id, printer.id));
  expect((await stale.go()).status).not.toBe(200);
  expect(await jobs()).toHaveLength(0);
  const valid = await review(id, input);
  await valid.go().expect(200); await valid.go().expect(200);
  await request(app).post(path).send(input).expect(200);
  await request(app).post(path).send({ ...input, note: 'Different note' }).expect(409);
  expect(await jobs()).toEqual([expect.objectContaining({ createdByUserId: userId, destinationId: printer.id, copies: 2, status: 'queued', documentType: 'quick_note', printContext: expect.objectContaining({ body: input.note, queueName: 'fixture B', version: 1 }) })]);

  // Exercise the mounted agent protocol without running a workstation or fetching any returned URL.
  const originalOrigin = process.env.APP_PUBLIC_WEB_ORIGIN;
  process.env.APP_PUBLIC_WEB_ORIGIN = 'https://dev.printershero.com';
  try {
    const base = '/api/local-bridge/direct-print/jobs';
    const claim = (id: string) => request(app).post(`${base}/${id}/claim`).auth(token, { type: 'bearer' });
    const render = (id: string) => request(app).get(`${base}/${id}/quick-note`).auth(token, { type: 'bearer' });
    const [queued] = await jobs();
    await db.update(printerProfiles).set({ windowsQueueName: 'fixture A' }).where(eq(printerProfiles.id, printer.id));
    const poll = await request(app).get(base).auth(token, { type: 'bearer' }).expect(200);
    expect(poll.body.data[0]).toMatchObject({ id: queued.id, printContext: null, queueName: null });
    await claim(queued.id).expect(409);
    await valid.go().expect(200);
    await request(app).post(path).send(input).expect(200);
    await claim(queued.id).expect(409); await render(queued.id).expect(404);
    expect(await jobs()).toEqual([expect.objectContaining({ id: queued.id, status: 'failed', attempts: 1 })]);

    const fresh = await request(app).post(path).send({ ...input, requestKey: randomUUID() }).expect(202);
    const freshId = fresh.body.data.id;
    expect((await claim(freshId).expect(200)).body.data).toMatchObject({ queueName: 'fixture A', printContext: null });
    expect((await render(freshId).expect(200)).body.data.body).toBe(input.note);
    await db.update(printerProfiles).set({ isActive: false }).where(eq(printerProfiles.id, printer.id));
    await render(freshId).expect(409); await render(freshId).expect(404);

    await db.update(printerProfiles).set({ isActive: true }).where(eq(printerProfiles.id, printer.id));
    const [legacy] = await db.insert(directPrintJobs).values({ organizationId, agentId: agent.id, destinationId: printer.id, documentType: 'quick_note', copies: 1, requestKey: randomUUID(), printContext: { headline: 'legacy', body: '', receiptWidthMm: 80 } }).returning();
    await claim(legacy.id).expect(409);
    expect((await jobs()).find(job => job.id === legacy.id)?.status).toBe('failed');
  } finally {
    if (originalOrigin === undefined) delete process.env.APP_PUBLIC_WEB_ORIGIN; else process.env.APP_PUBLIC_WEB_ORIGIN = originalOrigin;
  }
});

test('station step reorder enforces tenant admin authority and all current keys; stale review cannot overwrite UI change', async () => {
  const stationKey = 'roll', id = 'production.stationSteps.reorder';
  await db.insert(stations).values({ id: randomUUID(), organizationId, key: stationKey, name: 'Roll', active: true });
  await db.insert(productionStationSteps).values(['cut', 'finish'].map((key, i) => ({ organizationId, stationKey, key, label: key, sortOrder: i * 10 })));
  const input = { stationKey, keys: ['finish', 'cut'] };
  await expect(registry.preview(id, { ...actor, organizationRole: 'employee' }, input)).rejects.toMatchObject({ status: 404 });
  await expect(registry.preview(id, actor, { stationKey, keys: ['cut', 'cut'] })).rejects.toThrow();
  const stale = await review(id, input);
  await request(app).put('/api/production/steps/roll/reorder').send({ keys: input.keys }).expect(200);
  expect((await stale.go()).status).not.toBe(200);
  const fresh = await review(id, { stationKey, keys: ['cut', 'finish'] });
  await fresh.go().expect(200);
  expect((await db.select().from(productionStationSteps).where(eq(productionStationSteps.organizationId, organizationId)).orderBy(productionStationSteps.sortOrder)).map(r => r.key)).toEqual(['cut', 'finish']);
});

test('reviewed printer configuration replaces only the intended default and deactivation removes it', async () => {
  const [old, target] = await db.insert(printerProfiles).values(['Old', 'New'].map((displayName, i) => ({ organizationId, displayName, intendedUse: 'labels', printerType: 'shipping_label' as const, isDefault: i === 0 }))).returning();
  const input = { profileId: target.id };
  await expect(registry.preview('printing.profiles.default', { ...actor, organizationRole: 'employee' }, input)).rejects.toThrow();
  await expect(registry.preview('printing.profiles.default', { ...actor, organizationId: randomUUID() }, input)).rejects.toMatchObject({ status: 404 });
  const proposal = await review('printing.profiles.default', input);
  await proposal.go().expect(200); await proposal.go().expect(200);
  const readProfile = async (id: string) => (await db.select().from(printerProfiles).where(eq(printerProfiles.id, id)))[0];
  expect((await readProfile(old.id)).isDefault).toBe(false);
  expect(await readProfile(target.id)).toMatchObject({ isDefault: true, updatedByUserId: userId });
  const stale = await review('printing.profiles.deactivate', input);
  await request(app).post(`/api/printer-profiles/${old.id}/default`).expect(200);
  expect((await stale.go()).status).not.toBe(200);
  await (await review('printing.profiles.deactivate', input)).go().expect(200);
  expect(await readProfile(target.id)).toMatchObject({ isActive: false, isDefault: false });
  await request(app).post(`/api/printer-profiles/${target.id}/default`).expect(400);
});

test('confirmed pause and restart update the actual run and its jobs with canonical audits', async () => {
  const [product] = await db.insert(products).values({ organizationId, name: 'Fixture product', description: 'Fixture' }).returning();
  const [order] = await db.insert(orders).values({ organizationId, orderNumber: 'fixture', createdByUserId: userId }).returning();
  const [line] = await db.insert(orderLineItems).values({ orderId: order.id, productId: product.id, description: 'Fixture', quantity: 3, unitPrice: '1', totalPrice: '3' }).returning();
  const [job] = await db.insert(productionJobs).values({ organizationId, orderId: order.id, lineItemId: line.id, stationKey: 'roll', status: 'in_progress' }).returning();
  const [run] = await db.insert(productionRuns).values({ organizationId, stationKey: 'roll', runNumber: 1, status: 'draft' }).returning();
  await db.insert(productionRunMembers).values({ organizationId, productionRunId: run.id, productionJobId: job.id, orderLineItemId: line.id, allocatedQuantity: 3 });
  await expect(registry.preview('production.runs.release', actor, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  await db.update(productionRuns).set({ productionFileStrategy: 'rip_managed' }).where(eq(productionRuns.id, run.id));
  await (await review('production.runs.release', { runId: run.id })).go().expect(200);
  expect((await db.select().from(directPrintJobs).where(eq(directPrintJobs.orderId, order.id)))).toEqual([]);
  const printerToken = randomUUID(), queue = 'Synthetic released Traveler';
  const hash = createHash('sha256').update(printerToken).digest('hex');
  const [agent] = await db.insert(localBridgeAgents).values({organizationId,name:queue,status:'active',tokenHash:hash,
    agentVersion:'1.0.34',knownWindowsQueues:[queue]}).returning();
  const [profile] = await db.insert(printerProfiles).values({organizationId,displayName:queue,windowsQueueName:queue,
    printAgentId:agent.id,printerType:'production_ticket',supportedDocuments:['traveler']}).returning();
  const requestKey = randomUUID();
  const env = { SUPABASE_URL:'https://wake.invalid', SUPABASE_PUBLISHABLE_KEY:'fixture',
    SUPABASE_SERVICE_ROLE_KEY:'fixture', APP_PUBLIC_WEB_ORIGIN:'https://dev.printershero.com' };
  const previous = Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  const observed: Array<{destination:string; queuedId?:string}> = [];
  const wake = jest.spyOn(globalThis,'fetch').mockImplementation(async target => {
    const [queued] = await db.select().from(directPrintJobs).where(eq(directPrintJobs.requestKey,requestKey));
    observed.push({ destination:String(target), queuedId:queued?.status === 'queued' ? queued.id : undefined });
    return new Response(null,{status:202});
  });
  try {
    Object.assign(process.env,env);
    const reply = await request(app).post(`/api/orders/${order.id}/direct-print/traveler`).set('Idempotency-Key',requestKey)
      .send({destinationId:profile.id,copies:1}).expect(202);
    const id = reply.body.data.id;
    expect(observed).toEqual([{destination:expect.stringContaining(encodeURIComponent('printershero:traveler-wake:'+hash)),queuedId:id}]);
    const agentRequest = (action:string) => request(app).post(`/api/local-bridge/direct-print/jobs/${id}/${action}`)
      .auth(printerToken,{type:'bearer'}).send({});
    await agentRequest('claim').expect(200);
    await agentRequest('submitted').expect(200);
    await agentRequest('claim').expect(409);
    await request(app).get('/api/local-bridge/direct-print/jobs').auth(printerToken,{type:'bearer'}).expect(200);
  } finally {
    wake.mockRestore();
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
  await db.update(productionJobs).set({ assignedPrinterName: 'Synthetic machine' }).where(eq(productionJobs.id, job.id));
  await request(app).post(`/api/production/runs/${run.id}/transition`).send({ action: 'start' }).expect(200);
  const go = await review('production.runs.pause', { runId: run.id, reason: 'Inspect stock' });
  await go.go().expect(200); await go.go().expect(200);
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, job.id)))[0].status).toBe('paused');
  expect((await db.select().from(productionRuns).where(eq(productionRuns.id, run.id)))[0].status).toBe('ready_for_production');
  const audits = () => db.select().from(auditLogs).where(eq(auditLogs.entityId, run.id));
  expect((await audits()).filter(a => a.description === 'Production run pause')).toEqual([expect.objectContaining({ userId })]);
  await request(app).post(`/api/production/runs/${run.id}/transition`).send({ action: 'pause' }).expect(409);
  await db.update(productionJobs).set({ assignedPrinterName: null }).where(eq(productionJobs.id, job.id));
  await expect(registry.preview('production.runs.start', actor, { runId: run.id })).rejects.toMatchObject({ status: 409 });
  await db.update(productionJobs).set({ assignedPrinterName: 'Synthetic roll machine' }).where(eq(productionJobs.id, job.id));
  const resume = await review('production.runs.start', { runId: run.id });
  await resume.go().expect(200); await resume.go().expect(200);
  expect((await db.select().from(productionJobs).where(eq(productionJobs.id, job.id)))[0].status).toBe('in_progress');
  expect(await audits()).toHaveLength(4);
  const complete = await review('production.runs.complete', { runId: run.id });
  await complete.go().expect(200); await complete.go().expect(200);
  const readMember = async () => (await db.select().from(productionRunMembers).where(eq(productionRunMembers.productionRunId, run.id)))[0];
  expect(await readMember()).toMatchObject({ completedQuantity: 3, remainingQuantity: 0, outcomeStatus: 'completed' });
  const repair = await review('production.runs.repairHandoff', { runId: run.id });
  expect((await repair.go().set('X-Fixture-Membership', 'employee')).status).not.toBe(200);
  await repair.go().expect(200);
  const reason = 'Entered results on the wrong batch';
  const reopen = await review('production.runs.reopen', { runId: run.id, reason });
  await db.update(orders).set({ fulfillmentStatus: 'shipped' }).where(eq(orders.id, order.id));
  expect((await reopen.go()).status).not.toBe(200);
  await request(app).post(`/api/production/runs/${run.id}/reopen-completed`).send({ reason }).expect(409);
  expect((await readMember()).completedQuantity).toBe(3);
  await db.update(orders).set({ fulfillmentStatus: order.fulfillmentStatus }).where(eq(orders.id, order.id));
  await (await review('production.runs.reopen', { runId: run.id, reason })).go().expect(200);
  expect(await readMember()).toMatchObject({ completedQuantity: 0, remainingQuantity: 3, outcomeStatus: 'pending' });
  const sheetProgressSnapshot = { version: 'production-run-sheet-progress-v1', source: 'operator', sheets: [{ id: 'panel', label: 'Panels', requiredImpressions: 3, goodImpressions: 1, damagedImpressions: 0 }] };
  await (await review('production.runs.sheetProgress', { runId: run.id, sheetProgressSnapshot })).go().expect(200);
  const member = await readMember(); expect(member).toMatchObject({ successfulQuantity: 1, remainingQuantity: 2 });
  const invalid = { members: [{ memberId: member.id, successfulQuantity: 0 }] };
  await request(app).post(`/api/production/runs/${run.id}/outcomes`).send(invalid).expect(409);
  await expect(registry.preview('production.runs.outcomes', actor, { ...invalid, runId: run.id })).rejects.toMatchObject({ status: 409 });
  await (await review('production.runs.outcomes', { runId: run.id, members: [{ memberId: member.id, successfulQuantity: 2, remainingQuantity: 1 }] })).go().expect(200);
  expect(await readMember()).toMatchObject({ completedQuantity: 2, remainingQuantity: 1 });
});

test('draft creation, cancellation, repair policy and stale GO use the native ledger without duplicating reservations', async () => {
  await db.insert(stations).values({ id: randomUUID(), organizationId, key: 'roll', name: 'Roll', active: true }).onConflictDoNothing();
  const [product] = await db.insert(products).values({ organizationId, name: 'Board fixture', description: 'Fixture' }).returning();
  const [order] = await db.insert(orders).values({ organizationId, orderNumber: randomUUID(), createdByUserId: userId }).returning();
  const [line] = await db.insert(orderLineItems).values({ orderId: order.id, productId: product.id, description: 'Panels', quantity: 8, unitPrice: '1', totalPrice: '8' }).returning();
  const [job] = await db.insert(productionJobs).values({ organizationId, orderId: order.id, lineItemId: line.id, stationKey: 'roll', status: 'queued' }).returning();
  const args = { stationKey: 'roll', orderId: order.id, members: [{ productionJobId: job.id, allocatedQuantity: 4 }], productionFileStrategy: 'rip_managed' };
  const creation = await review('production.runs.create', args);
  await creation.go().expect(200); await creation.go().expect(200);
  const listing = await request(app).get('/api/production/runs').query({ orderId: order.id }).expect(200);
  expect(listing.body.data).toHaveLength(1);
  const { id: runId, members } = listing.body.data[0];
  expect(members[0]).toMatchObject({ allocatedQuantity: 4, remainingQuantity: 4 });
  const base = `/api/production/runs/${runId}`;
  // Replace only provider storage. Multipart parsing, receipt issuance, GO and file relationships are real.
  const [provider] = await db.insert(storageProviderConfigs).values({ organizationId, providerType: 'local_filesystem', role: 'canonical', displayName: 'Never opened', status: 'validated', configJson: {} }).returning();
  const stage = async (replacing: string | null) => {
    const fixture = jest.spyOn(storageApplicationService, 'finalizeUpload').mockImplementationOnce(async (input: any) => db.transaction(async tx => {
      const { buffer, originalFilename, mimeType } = input.source;
      const [fileRecord] = await tx.insert(fileRecords).values({ organizationId, originalFilename, mimeType, sizeBytes: buffer.length, checksum: createHash('sha256').update(buffer).digest('hex'), lifecycleState: 'stored_hot', createdByUserId: userId }).returning();
      const [placement] = await tx.insert(storagePlacements).values({ fileRecordId: fileRecord.id, providerConfigId: provider.id, localPathRef: 'unused-fixture.pdf', sizeBytes: buffer.length }).returning();
      return { fileRecord, placement, linkedRecord: await input.persistLink(tx, { fileRecord, placement }) } as any;
    }));
    try {
      const staged = await request(app).post(`${base}/files/${replacing ? `${replacing}/replace` : 'upload'}`).query({ stageOnly: 'true' }).attach('file', Buffer.from('%PDF fixture'), 'Fixture.pdf').expect(201);
      expect(fixture).toHaveBeenCalledTimes(1);
      return staged.body.data.sourceId as string;
    } finally { fixture.mockRestore(); }
  };
  const sourceId = await stage(null);
  await expect(registry.preview('production.runs.uploadFile', { ...actor, userId: randomUUID() }, { runId, sourceId })).rejects.toMatchObject({ status: 409 });
  const upload = await review('production.runs.uploadFile', { runId, sourceId });
  await upload.go().expect(200); await upload.go().expect(200);
  const [first] = await db.select().from(lineItemFiles).where(eq(lineItemFiles.productionRunId, runId));
  const replacement = await stage(first.id);
  await request(app).post(`${base}/files/${first.id}/replace`).send({ sourceId: replacement }).expect(200);
  const fileList = await request(app).get(`${base}/files`).query({ includeHistory: 'true' }).expect(200);
  expect(fileList.body.data.files).toHaveLength(2);
  const current = fileList.body.data.files.find((f: any) => f.status === 'active');
  expect(current.supersedesFileId).toBe(first.id);
  await expect(registry.read('production.runs.downloadFile', { ...actor, organizationId: randomUUID() }, { runId, fileId: current.id })).rejects.toMatchObject({ status: 404 });
  await (await review('production.runs.retireFile', { runId, fileId: current.id, reason: 'Withdrawn' })).go().expect(200);
  expect((await request(app).get(`${base}/files`).expect(200)).body.data.activeCount).toBe(0);
  for (const [id, path] of [['reconcile', 'reconcile-canceled-members'], ['repairReturn', 'complete-return-to-prepress'], ['repairHandoff', 'repair-fulfillment-handoff'], ['reopen', 'reopen-completed']]) {
    const input = ['repairReturn','reopen'].includes(id) ? { runId, reason: 'Recovery fixture' } : { runId };
    await expect(registry.preview(`production.runs.${id}`, { ...actor, organizationRole: 'employee' }, input)).rejects.toMatchObject({ status: 404 });
    await request(app).post(`${base}/${path}`).set('X-Fixture-Membership', 'employee').send(input).expect(403);
    await expect(registry.preview(`production.runs.${id}`, actor, input)).rejects.toMatchObject({ status: 409 });
  }
  await request(app).post(`${base}/repair-fulfillment-handoff`).expect(409);
  await expect(registry.preview('production.runs.complete', actor, { runId })).rejects.toMatchObject({ status: 409 });
  await request(app).post(`${base}/transition`).send({ action: 'complete' }).expect(409);
  const stale = await review('production.runs.cancel', { runId, reason: 'Duplicated work' });
  await db.update(productionRunMembers).set({ operatorNote: 'A new operator note' }).where(eq(productionRunMembers.id, members[0].id));
  expect((await stale.go()).status).not.toBe(200);
  await (await review('production.runs.cancel', { runId, reason: 'Duplicated work' })).go().expect(200);
  await (await review('production.runs.reconcile', { runId })).go().expect(200);
  expect((await db.select().from(productionRuns).where(eq(productionRuns.id, runId)))[0].status).toBe('canceled');
  await request(app).post(`${base}/outcomes`).send({ members: [{ memberId: members[0].id, successfulQuantity: 1 }] }).expect(409);
  const canceledRepair = await review('production.runs.repairReturn', { runId, reason: 'Restore before re-nesting' });
  await canceledRepair.go().expect(200);
  expect((await db.select().from(productionJobs).where(eq(productionJobs.lineItemId, line.id))).some(j => (j.stationKey === 'prepress' || j.stepKey === 'prepress') && j.status !== 'done')).toBe(true);
  const prep = { stationKey: 'roll', members: [{ lineItemId: line.id, allocatedQuantity: 4 }], productionFileStrategy: 'rip_managed' };
  const rejected = await review('production.runs.createPrepress', prep);
  await rejected.go().expect(409);
  await request(app).post('/api/production/runs/prepress').send(prep).expect(409);
  await db.insert(lineItemFiles).values({ organizationId, orderId: order.id, lineItemId: line.id, role: 'final', originalFilename: 'Production.pdf', status: 'active', productionQuantity: 8, storagePath: 'fixture', storageKey: 'fixture', mimeType: 'application/pdf', sizeBytes: 4, createdByUserId: userId });
  const prepress = await review('production.runs.createPrepress', prep);
  await prepress.go().expect(200);
  const runs = await db.select().from(productionRuns).where(eq(productionRuns.orderId, order.id));
  const next = runs.find(r => r.id !== runId)!;
  expect(next.status).toBe('draft');
  const returnRun = await review('production.runs.returnPrepress', { runId: next.id, reason: 'Artwork correction' });
  await returnRun.go().expect(409);
  const rejectedReturn = await request(app).post(`/api/production/runs/${next.id}/return-to-prepress`).send({ reason: 'Artwork correction' }).expect(409);
  expect(rejectedReturn.body.code).toBe('PRODUCTION_RUN_RETURN_MEMBER_BLOCKED');
  expect((await db.select().from(productionRuns).where(eq(productionRuns.id, next.id)))[0].status).toBe('draft');
  await db.insert(stations).values({ id: randomUUID(), organizationId, key: 'prepress', name: 'Prepress', active: true });
  await (await review('production.runs.returnPrepress', { runId: next.id, reason: 'Artwork correction' })).go().expect(200);
  expect((await db.select().from(productionRuns).where(eq(productionRuns.id, next.id)))[0].status).toBe('canceled');
  const selected = await review('production.runs.returnMembers', { runId, memberIds: [members[0].id], reason: 'Check alignment' });
  await selected.go().expect(200);
  expect((await db.select().from(productionRunMembers).where(eq(productionRunMembers.id, members[0].id)))[0].recoveryDisposition).toBe('return_to_prepress');
});
