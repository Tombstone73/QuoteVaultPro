import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID, createHash } from 'node:crypto';
import express from 'express';
import { readFileSync } from 'node:fs';
import { PDFDocument } from 'pdf-lib';
import { registerFulfillmentRoutes } from '../routes/fulfillment.routes';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { db, pool } from '../db';
import { localBridgeAgents, organizations, users, printerProfiles, directPrintJobs, shipments, shipmentPackages, upsShipmentRateQuotes, upsLabelPurchases, upsPackageLabels } from '@shared/schema';
import sharp from 'sharp';
import { registerPrinterProfileRoutes } from '../routes/printerProfiles.routes';
import { registerLocalBridgeRoutes } from '../routes/localBridge.routes';
const org = randomUUID(), otherOrg = randomUUID(), agentId = randomUUID(), otherAgentId = randomUUID();
const token = 'synthetic-agent-' + randomUUID(), otherToken = 'synthetic-other-' + randomUUID();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const previousWebOrigin = process.env.APP_PUBLIC_WEB_ORIGIN;
const app = express(); app.use(express.json());
const middleware = {
  isAuthenticated: (req: any, res: any, next: any) => req.headers['x-staff'] ? (req.user = {role: req.headers['x-staff'] === 'portal' ? 'customer' : 'employee'}, next()) : res.sendStatus(401),
  tenantContext: (req: any, _res: any, next: any) => { req.organizationId = req.headers['x-other-tenant'] ? otherOrg : org; req.orgRole=req.headers['x-staff']==='admin'?'admin':'member';req.user.id='test-staff'; next(); },
  requireOrgOwnerAdmin: (req: any, res: any, next: any) => req.headers['x-staff'] === 'admin' ? next() : res.sendStatus(403),
};
registerLocalBridgeRoutes(app, middleware);
registerFulfillmentRoutes(app, middleware);
registerPrinterProfileRoutes(app, {...middleware, isAdminOrOwner: middleware.requireOrgOwnerAdmin});
beforeAll(async () => {
  process.env.APP_PUBLIC_WEB_ORIGIN = 'https://dev.printershero.com';
  await db.insert(organizations).values([org, otherOrg].map(id => ({ id, name: 'Synthetic bridge QA', slug: id })));
  await db.insert(localBridgeAgents).values([{ id: agentId, organizationId: org, name: 'QA Epson and Zebra', status: 'active', tokenHash: hash(token), agentVersion: '1.0.29' },
    { id: otherAgentId, organizationId: otherOrg, name: 'Other tenant', status: 'active', tokenHash: hash(otherToken), agentVersion: '1.0.29' }]);
});
afterAll(async () => { if (previousWebOrigin === undefined) delete process.env.APP_PUBLIC_WEB_ORIGIN; else process.env.APP_PUBLIC_WEB_ORIGIN = previousWebOrigin; await pool.end(); });
test('authenticated heartbeat persists and independently reads back; malformed status cannot replace saved state; tenant boundaries remain', async () => {
  const post = (body: object) => request(app).post('/api/local-bridge/heartbeat').auth(token, { type: 'bearer' }).send(body);
  expect((await request(app).post('/api/local-bridge/heartbeat').send({})).status).toBe(401);
  for (const state of ['connected', 'reconnecting', 'disconnected']) {
    expect((await post({ agentVersion: '1.0.29', windowsQueues: ['Epson TM-L90', 'Zebra 450'], connection: { state, error: null } })).status).toBe(200);
    const [saved] = await db.select().from(localBridgeAgents).where(eq(localBridgeAgents.id, agentId));
    expect(saved.connectionHealth?.state).toBe(state); expect(saved.knownWindowsQueues).toEqual(['Epson TM-L90', 'Zebra 450']);
    expect(saved.connectionHealth?.reportedAt).toBeTruthy();
  }
  expect((await post({ connection: { state: 'bad', error: 'private text' } })).status).toBe(400);
  expect((await post({ name: 'Legacy diagnostics' })).status).toBe(200);
  const [saved] = await db.select().from(localBridgeAgents).where(eq(localBridgeAgents.id, agentId));
  expect(saved.connectionHealth?.state).toBe('disconnected'); expect(saved.agentVersion).toBe('1.0.29');
  expect((await request(app).get('/api/local-bridge/admin/agents').set('x-staff', 'employee')).status).toBe(403);
  const response = await request(app).get('/api/local-bridge/admin/agents').set('x-staff', 'admin');
  expect(response.status).toBe(200); expect(response.body.data.map((agent: { id: string }) => agent.id)).toEqual([agentId]);
  expect(JSON.stringify(response.body)).not.toContain(token);
  expect((await db.select().from(localBridgeAgents).where(eq(localBridgeAgents.id, otherAgentId)))[0].connectionHealth).toBeNull();
});
test.each(['Zebra 450', 'Epson TM-L90'])('%s job remains bound to its queue and is never reclaimed after reconnect/submission', async queue => {
  const [profile] = await db.insert(printerProfiles).values({ organizationId: org, displayName: queue, printerType: 'production_ticket',
    windowsQueueName: queue, printAgentId: agentId, supportedDocuments: ['traveler'], isActive: true }).returning();
  const [job] = await db.insert(directPrintJobs).values({ organizationId: org, agentId, destinationId: profile.id,
    documentType: 'profile_test', copies: 1, requestKey: randomUUID() }).returning();
  const claim = () => request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/claim`).auth(token, { type: 'bearer' }).send({});
  const claims = await Promise.all([claim(), claim()]);
  expect(claims.map(result => result.status).sort()).toEqual([200, 409]);
  expect(claims.find(result => result.status === 200)?.body.data.queueName).toBe(queue);
  expect((await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/submitted`).auth(token, { type: 'bearer' }).send({})).status).toBe(200);
  expect((await claim()).status).toBe(409);
  const pending = await request(app).get('/api/local-bridge/direct-print/jobs').auth(token, { type: 'bearer' });
  expect(pending.body.data).toEqual([]);
  const crossTenant = await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/claim`).auth(otherToken, { type: 'bearer' }).send({});
  expect(crossTenant.status).toBe(409);
  const [saved] = await db.select().from(directPrintJobs).where(eq(directPrintJobs.id, job.id));
  expect(saved.status).toBe('submitted'); expect(saved.attempts).toBe(1);
});

test('authenticated download and bridge renderer share portrait geometry while original carrier bytes and tracking remain intact', async () => {
  const [shipment] = await db.insert(shipments).values({ organizationId: org, status: 'DRAFT', trackingNumber: 'SYNTHETIC-NOT-FOR-SHIPPING' }).returning();
  const [box] = await db.insert(shipmentPackages).values({ organizationId: org, shipmentId: shipment.id, ordinal: 1, packageReference: 'QA-BOX-1' }).returning();
  const [quote] = await db.insert(upsShipmentRateQuotes).values({ organizationId: org, shipmentId: shipment.id, requestFingerprint: 'synthetic', rates: [], expiresAt: new Date() }).returning();
  const [purchase] = await db.insert(upsLabelPurchases).values({ organizationId: org, shipmentId: shipment.id, quoteId: quote.id, status: 'PURCHASED', environment: 'test', serviceCode: '03', serviceName: 'Synthetic', estimateCents: 0, estimateCurrency: 'USD', providerTransactionId: randomUUID().slice(0, 32), requestFingerprint: 'synthetic' }).returning();
  const original = readFileSync('server/tests/fixtures/shipping-labels/landscape-left.gif');
  const [label] = await db.insert(upsPackageLabels).values({ organizationId: org, purchaseId: purchase.id, packageId: box.id, trackingNumber: 'SYNTHETIC-NOT-FOR-SHIPPING', labelFormat: 'GIF', labelBytes: original, labelSha256: createHash('sha256').update(original).digest('hex') }).returning();
  const url = `/api/fulfillment/shipments/${shipment.id}/ups-labels/${purchase.id}/packages/${box.id}/image`;
  const raw = await request(app).get(url).set('x-staff', 'admin'); expect(raw.status).toBe(200); expect(raw.headers['content-type']).toContain('image/gif'); expect(raw.body).toEqual(original);
  const preview = await request(app).get(url + '?view=print').set('x-staff', 'admin'); expect(preview.status).toBe(200); expect(preview.headers['content-type']).toContain('image/png');
  const pdf = await request(app).get(url + '?format=pdf&download=1').set('x-staff', 'admin'); expect(pdf.status).toBe(200); expect(pdf.headers['content-disposition']).toContain('.pdf');
  const page = (await PDFDocument.load(pdf.body)).getPage(0); expect(page.getSize()).toEqual({ width: 288, height: 432 }); expect(page.getRotation().angle).toBe(0);
  expect((await request(app).get(url + '?format=pdf')).status).toBe(401);
  expect((await request(app).get(url + '?format=pdf').set('x-staff', 'admin').set('x-other-tenant', 'yes')).status).toBe(404);
  const [saved] = await db.select().from(upsPackageLabels).where(eq(upsPackageLabels.id, label.id));
  expect(saved.labelBytes).toEqual(original); expect(saved.labelSha256).toBe(label.labelSha256); expect(saved.trackingNumber).toBe('SYNTHETIC-NOT-FOR-SHIPPING');
});


test('heartbeat catches missed wakes for queued compatible jobs only; persisted diagnostics retain failures and isolate tenants', async () => {
  const [profile] = await db.insert(printerProfiles).values({organizationId:org,displayName:'Synthetic Zebra',printerType:'shipping_label',windowsQueueName:'Zebra 450',printAgentId:agentId,supportedDocuments:['ups_label'],isActive:true}).returning();
  const [job] = await db.insert(directPrintJobs).values({organizationId:org,agentId,destinationId:profile.id,documentType:'profile_test',copies:1,requestKey:randomUUID()}).returning();
  const heartbeat = () => request(app).post('/api/local-bridge/heartbeat').auth(token,{type:'bearer'}).send({agentVersion:'1.0.30'});
  expect((await heartbeat()).body.data.hasPendingDirectPrintJobs).toBe(true);
  expect((await request(app).post('/api/local-bridge/heartbeat').auth(otherToken,{type:'bearer'}).send({agentVersion:'1.0.30'})).body.data.hasPendingDirectPrintJobs).toBe(false);
  expect((await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/claim`).auth(token,{type:'bearer'}).send({})).status).toBe(200);
  expect((await heartbeat()).body.data.hasPendingDirectPrintJobs).toBe(false);
  expect((await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/failed`).auth(token,{type:'bearer'}).send({error:'UPS label stock unavailable'})).status).toBe(200);
  const statusUrl = `/api/direct-print/jobs/status?ids=${job.id}`;
  const status = await request(app).get(statusUrl).set('x-staff','employee');
  expect(status.status).toBe(200);expect(status.headers['cache-control']).toContain('no-store');
  expect(status.body.data).toEqual([expect.objectContaining({id:job.id,status:'failed',agentId,queueName:'Zebra 450',claimedAt:expect.any(String),failedAt:expect.any(String),lastError:'UPS label stock unavailable'})]);
  expect(JSON.stringify(status.body)).not.toContain(token);expect(JSON.stringify(status.body)).not.toContain(hash(token));
  expect((await request(app).get(statusUrl).set('x-staff','employee').set('x-other-tenant','yes')).body.data).toEqual([]);
  expect((await request(app).get(statusUrl)).status).toBe(401);
  expect((await request(app).get(statusUrl).set('x-staff','portal')).status).toBe(403);
  expect((await request(app).get('/api/printer-profiles/print-jobs').set('x-staff','employee')).status).toBe(403);
  expect((await request(app).get('/api/printer-profiles/print-jobs').set('x-staff','admin')).body.data.some((row:any)=>row.id===job.id)).toBe(true);
  expect((await heartbeat()).body.data.hasPendingDirectPrintJobs).toBe(false);
  expect((await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/claim`).auth(token,{type:'bearer'}).send({})).status).toBe(409);
  const [saved]=await db.select().from(directPrintJobs).where(eq(directPrintJobs.id,job.id));expect(saved.status).toBe('failed');expect(saved.attempts).toBe(1);
});

test('claimed UPS source accepts padded carrier canvas without altering source identity or submitting Windows work', async () => {
  const [shipment]=await db.insert(shipments).values({organizationId:org,status:'DRAFT'}).returning();
  const [box]=await db.insert(shipmentPackages).values({organizationId:org,shipmentId:shipment.id,ordinal:1,packageReference:'PADDED-QA'}).returning();
  const [quote]=await db.insert(upsShipmentRateQuotes).values({organizationId:org,shipmentId:shipment.id,requestFingerprint:'qa',rates:[],expiresAt:new Date()}).returning();
  const [purchase]=await db.insert(upsLabelPurchases).values({organizationId:org,shipmentId:shipment.id,quoteId:quote.id,status:'PURCHASED',environment:'live',serviceCode:'03',serviceName:'QA',estimateCents:0,estimateCurrency:'USD',providerTransactionId:randomUUID().slice(0,32),requestFingerprint:'qa'}).returning();
  const pixels=Buffer.alloc(800*1400*3,255);pixels.fill(0,0,800*1202*3);
  const original=await sharp(pixels,{raw:{width:800,height:1400,channels:3}}).rotate(270).gif().toBuffer();
  const [label]=await db.insert(upsPackageLabels).values({organizationId:org,purchaseId:purchase.id,packageId:box.id,trackingNumber:'SYNTHETIC',labelFormat:'GIF',labelBytes:original,labelSha256:createHash('sha256').update(original).digest('hex')}).returning();
  const [profile]=await db.insert(printerProfiles).values({organizationId:org,displayName:'Padded QA',printerType:'shipping_label',windowsQueueName:'Zebra 450',printAgentId:agentId,supportedDocuments:['ups_label'],isActive:true}).returning();
  const [job]=await db.insert(directPrintJobs).values({organizationId:org,agentId,destinationId:profile.id,documentType:'ups_label',copies:1,requestKey:randomUUID(),printContext:{shipmentId:shipment.id,purchaseId:purchase.id,packageId:box.id}}).returning();
  expect((await request(app).post(`/api/local-bridge/direct-print/jobs/${job.id}/claim`).auth(token,{type:'bearer'}).send({})).status).toBe(200);
  const response=await request(app).get(`/api/local-bridge/direct-print/jobs/${job.id}/document`).auth(token,{type:'bearer'});
  expect(response.status).toBe(200);expect(response.body.data).toMatchObject({jobId:job.id,documentType:'ups_label',purchaseId:purchase.id,packageId:box.id,labelFormat:'PNG'});
  expect(await sharp(Buffer.from(response.body.data.labelBase64,'base64')).metadata()).toMatchObject({width:800,height:1202});
  expect((await request(app).get(`/api/local-bridge/direct-print/jobs/${job.id}/document`).auth(otherToken,{type:'bearer'})).status).toBe(404);
  expect((await db.select().from(upsPackageLabels).where(eq(upsPackageLabels.id,label.id)))[0].labelBytes).toEqual(original);
  expect((await db.select().from(directPrintJobs).where(eq(directPrintJobs.id,job.id)))[0]).toMatchObject({status:'claimed',submittedAt:null,attempts:1});
});

test('profile tests and Quick Notes wake only the paired agent after the durable job commits', async () => {
  const queue='Synthetic PDF queue';
  await db.insert(users).values({id:'test-staff',email:'print-test@example.invalid'}).onConflictDoNothing();
  await request(app).post('/api/local-bridge/heartbeat').auth(token,{type:'bearer'})
    .send({agentVersion:'1.0.29',windowsQueues:[queue]}).expect(200);
  const [profile]=await db.insert(printerProfiles).values({organizationId:org,displayName:queue,windowsQueueName:queue,
    printerType:'production_ticket',supportedDocuments:['quick_note'],printAgentId:agentId,isActive:true}).returning();
  const names=['SUPABASE_URL','SUPABASE_PUBLISHABLE_KEY','SUPABASE_SERVICE_ROLE_KEY'] as const;
  const previous=names.map(name=>process.env[name]);
  let key=randomUUID();
  const seen:string[]=[];
  const broadcast=jest.spyOn(globalThis,'fetch').mockImplementation(async(url)=>{
    expect(String(url)).toContain(encodeURIComponent('printershero:traveler-wake:'+hash(token)));
    // A separate database connection is what the waking agent will see.
    const [committed]=await db.select().from(directPrintJobs).where(eq(directPrintJobs.requestKey,key));
    if(committed?.status==='queued') seen.push(committed.id);
    return new Response(null,{status:202});
  });
  try {
    [process.env.SUPABASE_URL,process.env.SUPABASE_PUBLISHABLE_KEY,process.env.SUPABASE_SERVICE_ROLE_KEY]=['https://wake.invalid','fixture','fixture'];
    for(const type of ['profile_test','quick_note']) {
      key=randomUUID();
      const submit=()=>type==='profile_test'
        ? request(app).post('/api/printer-profiles/'+profile.id+'/test-print').set('x-staff','admin').set('Idempotency-Key',key).send({})
        : request(app).post('/api/direct-print/quick-note').set('x-staff','admin').send({destinationId:profile.id,note:'Fixture',copies:1,requestKey:key});
      const job=(await submit().expect(202)).body.data;
      expect(job.wake).toEqual({status:'published',attempts:1});
      expect(seen.at(-1)).toBe(job.id);
      expect((await submit().expect(200)).body.data).toMatchObject({id:job.id,duplicate:true});
      await request(app).post('/api/local-bridge/direct-print/jobs/'+job.id+'/claim').auth(token,{type:'bearer'}).send({}).expect(200);
      await request(app).post('/api/local-bridge/direct-print/jobs/'+job.id+'/submitted').auth(token,{type:'bearer'}).send({}).expect(200);
      const count=broadcast.mock.calls.length;
      expect((await submit().expect(200)).body.data.wake.attempts).toBe(0);
      expect(broadcast.mock.calls.length).toBe(count);
    }
  } finally {
    broadcast.mockRestore();
    names.forEach((name,i)=>{if(previous[i]===undefined)delete process.env[name];else process.env[name]=previous[i];});
  }
});

test('opted-in agent reports idle status without querying PostgreSQL and keeps authoritative recovery and revocation', async () => {
  const id = randomUUID(), raw = 'presence-fixture-' + randomUUID();
  const lastSeenAt = new Date();
  await db.insert(localBridgeAgents).values({ id, organizationId: org, name: 'Presence fixture', status: 'active', tokenHash: hash(raw),
    agentVersion:'1.0.34', knownWindowsQueues:['Synthetic PDF'], lastSeenAt,
    connectionHealth:{presenceProtocol:1,state:'connected',error:null,reportedAt:lastSeenAt.toISOString()} });
  const [profile] = await db.insert(printerProfiles).values({organizationId:org,displayName:'Recovery fixture',
    windowsQueueName:'Synthetic PDF',printAgentId:id,printerType:'production_ticket',intendedUse:'production_ticket',
    supportedDocuments:['traveler'],isActive:true}).returning();
  const availability = async () => {
    const res = await request(app).get('/api/direct-print/production-ticket-destinations').set('x-staff','employee').expect(200);
    return res.body.data.find((p:{id:string})=>p.id===profile.id)?.available;
  };
  const settings = { PRINT_AGENT_VOLATILE_PRESENCE_ENABLED:'true', PRINT_AGENT_RECOVERY_INTERVAL_SECONDS:'420', SUPABASE_URL:'https://wake.invalid',
    SUPABASE_PUBLISHABLE_KEY:'fixture', SUPABASE_SERVICE_ROLE_KEY:'fixture' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key,process.env[key]]));
  Object.assign(process.env,settings);
  const connection = { state:'connected', error:null };
  const heartbeat = (windowsQueues = ['Synthetic PDF']) => request(app).post('/api/local-bridge/heartbeat').auth(raw,{type:'bearer'})
    .send({ agentVersion:'1.0.34', name:'Synthetic PC', windowsQueues, connection, presenceProtocol:1 });
  const presence = (key = raw, state = 'connected') => request(app).post('/api/local-bridge/presence').auth(key,{type:'bearer'}).send({state,error:null});
  try {
    await presence().expect(409); // Empty lease table with a durable pairing, as after backend restart.
    expect(await availability()).toBe(false);
    await heartbeat().expect(200).expect(r => expect(r.body.data).toMatchObject({presenceProtocol:1,recoveryIntervalSeconds:420,hasPendingDirectPrintJobs:false}));
    const select = jest.spyOn(db,'select'), update = jest.spyOn(db,'update');
    try {
      await presence().expect(200);
      await presence(raw,'reconnecting').expect(200);
      await presence(raw,'connected').expect(200);
      await presence(otherToken).expect(409);
      expect(select).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      await heartbeat().expect(200);
      expect(select).toHaveBeenCalledTimes(2); // current pairing + compatible queue probe
      expect(update).not.toHaveBeenCalled();
      await request(app).get('/api/local-bridge/direct-print/jobs').auth(raw,{type:'bearer'}).expect(200);
      expect(update).not.toHaveBeenCalled(); // An empty catch-up cannot write presence.
      await heartbeat(['Synthetic PDF','Second queue']).expect(200);
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      select.mockRestore(); update.mockRestore();
    }

    const admin = await request(app).get('/api/local-bridge/admin/agents').set('x-staff','admin').expect(200);
    expect(admin.body.data.find((a: {id:string})=>a.id===id)).toMatchObject({connectionHealth:{state:'connected'},knownWindowsQueues:['Synthetic PDF','Second queue']});
    expect(JSON.stringify(admin.body)).not.toContain(hash(raw));
    await db.update(localBridgeAgents).set({lastSeenAt:new Date(0)}).where(eq(localBridgeAgents.id,id));
    expect(await availability()).toBe(true);
    await presence(raw,'reconnecting').expect(200);
    await db.update(localBridgeAgents).set({lastSeenAt:new Date()}).where(eq(localBridgeAgents.id,id));
    expect(await availability()).toBe(false);
    await presence(raw,'connected').expect(200);
    expect(await availability()).toBe(true);
    await db.delete(printerProfiles).where(eq(printerProfiles.id,profile.id));
    const foreign = await request(app).get('/api/local-bridge/admin/agents').set('x-staff','admin').set('x-other-tenant','yes').expect(200);
    expect(foreign.body.data.map((a:{id:string})=>a.id)).not.toContain(id);

    await request(app).post('/api/local-bridge/admin/agents/'+id+'/revoke').set('x-staff','admin').send({}).expect(200);
    await presence().expect(401);
    await heartbeat().expect(401);
    await request(app).get('/api/local-bridge/direct-print/jobs').auth(raw,{type:'bearer'}).expect(401);
  } finally {
    for (const [key,value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('an offline agent catches up a queued batch after missed wakes and no completed print can be claimed twice', async () => {
  const id = randomUUID(), raw = 'offline-fixture-' + randomUUID(), queue = 'Synthetic QA queue';
  await db.insert(users).values({id:'test-staff',email:'print-test@example.invalid'}).onConflictDoNothing();
  await db.insert(localBridgeAgents).values({id,organizationId:org,name:'Offline fixture',status:'active',
    tokenHash:hash(raw),agentVersion:'1.0.34',knownWindowsQueues:[queue],configuredTravelerPrinterName:queue});
  const [profile] = await db.insert(printerProfiles).values({organizationId:org,displayName:queue,windowsQueueName:queue,
    printerType:'production_ticket',supportedDocuments:['quick_note'],printAgentId:id,isActive:true}).returning();

  const settingNames = ['SUPABASE_URL','SUPABASE_PUBLISHABLE_KEY','SUPABASE_SERVICE_ROLE_KEY','PRINT_AGENT_VOLATILE_PRESENCE_ENABLED'];
  const previous = new Map(settingNames.map(name => [name,process.env[name]]));
  Object.assign(process.env,{SUPABASE_URL:'https://wake.invalid',SUPABASE_PUBLISHABLE_KEY:'fixture',
    SUPABASE_SERVICE_ROLE_KEY:'fixture',PRINT_AGENT_VOLATILE_PRESENCE_ENABLED:'true'});
  const publish = jest.spyOn(globalThis,'fetch').mockImplementation(async () => new Response(null,{status:202}));
  try {
    const jobs = await Promise.all(['First queued job','Second queued job'].map(note =>
      request(app).post('/api/direct-print/quick-note').set('x-staff','admin')
        .send({destinationId:profile.id,note,copies:2,requestKey:randomUUID()}).expect(202)));
    expect(publish).toHaveBeenCalledTimes(2);
    const keys = jobs.map(job => job.body.data.id as string);
    // No subscriber was listening. A renewed authorization after startup or
    // a lost lease still discovers the durable batch.
    const hello = await request(app).post('/api/local-bridge/heartbeat').auth(raw,{type:'bearer'})
      .send({agentVersion:'1.0.34',windowsQueues:[queue],connection:{state:'connected',error:null},presenceProtocol:1}).expect(200);
    expect(hello.body.data.hasPendingDirectPrintJobs).toBe(true);
    const list = () => request(app).get('/api/local-bridge/direct-print/jobs').auth(raw,{type:'bearer'});
    expect((await list().expect(200)).body.data.map((job:{id:string})=>job.id).sort()).toEqual(keys.sort());
    for (const key of keys) {
      const send = (action:string) => request(app).post('/api/local-bridge/direct-print/jobs/'+key+'/'+action).auth(raw,{type:'bearer'}).send({});
      await send('claim').expect(200).expect(result => expect(result.body.data).toMatchObject({queueName:queue,copies:2}));
      await send('submitted').expect(200);
      await send('claim').expect(409);
    }
    expect((await list().expect(200)).body.data).toEqual([]);
    for (const key of keys) {
      const [saved] = await db.select().from(directPrintJobs).where(eq(directPrintJobs.id,key));
      expect(saved).toMatchObject({status:'submitted',attempts:1});
    }
  } finally {
    publish.mockRestore();
    previous.forEach((value,key) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  }
});
