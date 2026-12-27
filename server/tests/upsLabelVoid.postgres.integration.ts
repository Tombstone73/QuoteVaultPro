import { afterAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { and, eq, sql } from 'drizzle-orm';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { customers, companySettings, products, orderLineItems, fulfillmentReadyQuantities, shipmentItems, fulfillmentEvents, invoices, orders, organizations, organizationAiSettings, userOrganizations, shipmentOrders, shipmentPackages, shipments,
  upsAccountConnections, upsLabelPurchases, upsPackageLabels, upsShipmentRateQuotes, users } from '@shared/schema';

const realConnection = await import('../services/ups/upsConnection');
const credentials = jest.fn<() => Promise<any>>();
jest.unstable_mockModule('../services/ups/upsConnection', () => ({
  ...realConnection, upsRateCredentials: credentials, upsEnvironmentMode: () => 'live',
}));
const { registerFulfillmentRoutes } = await import('../routes/fulfillment.routes');
const { ShipmentRepo } = await import('../services/fulfillment/repository');
const fetchMock = jest.fn<typeof fetch>();
const originalFetch = globalThis.fetch;
let org: string, actor: string, shipmentId: string, purchaseId: string, orderId: string;
let app: express.Express;
const tracks = ['1ZTEST000000000001', '1ZTEST000000000002'];
const bytes = Buffer.from('original GIF label evidence');
function application(organizationId = org, authorized = true) {
  const instance = express(); instance.use(express.json());
  registerFulfillmentRoutes(instance, {
    isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: actor }; next(); },
    tenantContext: (req: any, _res: any, next: any) => { req.organizationId = organizationId; req.actorOrgRole = authorized ? 'admin' : 'member'; next(); },
    requireOrgOwnerAdmin: (_req: any, res: any, next: any) => authorized ? next() : res.status(403).json({ success: false }),
  }); return instance;
}
const endpoint = () => `/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchaseId}/void`;
const externalEndpoint = () => endpoint().replace(/void$/, 'external-cancellation');
const response = (codes = ['1', '1']) => ({ VoidShipmentResponse: {
  Response: { ResponseStatus: { Code: '1' } }, SummaryResult: { Status: { Code: '1' } },
  PackageLevelResults: codes.map((code, i) => ({ TrackingNumber: tracks[i], Status: { Code: code } })),
} });
const carrier = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const purchase = async () => (await db.select().from(upsLabelPurchases).where(eq(upsLabelPurchases.id, purchaseId)))[0];
const shipment = async () => (await db.select().from(shipments).where(eq(shipments.id, shipmentId)))[0];
const postVoid = () => request(app).post(endpoint());
const labelRows = () => db.select().from(upsPackageLabels).where(eq(upsPackageLabels.purchaseId, purchaseId));

beforeEach(async () => {
  org = `ups-void-${randomUUID()}`; actor = randomUUID(); shipmentId = randomUUID(); purchaseId = randomUUID(); orderId = randomUUID();
  credentials.mockReset(); credentials.mockResolvedValue({ row: { mode: 'live' }, baseUrl: 'https://ups.invalid', token: 'synthetic', accountNumber: 'TEST' });
  fetchMock.mockReset(); fetchMock.mockResolvedValue(carrier(response())); globalThis.fetch = fetchMock;
  await db.insert(organizations).values({ id: org, name: 'UPS isolated QA', slug: org });
  await db.insert(users).values({ id: actor, email: `${actor}@example.invalid`, role: 'admin' });
  await db.insert(userOrganizations).values({ organizationId: org, userId: actor, role: 'admin', isDefault: true });
  const [customer] = await db.insert(customers).values({ organizationId: org, companyName: 'UPS QA buyer' }).returning();
  await db.insert(orders).values({ id: orderId, organizationId: org, orderNumber: `QA-${randomUUID()}`, customerId: customer.id,
    status: 'completed', shippingMethod: 'ship', createdByUserId: actor, shippingCents: 1700 });
  await db.insert(invoices).values({ organizationId: org, orderId, customerId: customer.id, invoiceNumber: 1, createdByUserId: actor, status: 'paid', totalCents: 50000, total: '500.00', amountPaid: '500.00', balanceDue: '0.00' });
  await db.insert(shipments).values({ id: shipmentId, organizationId: org, orderId, primaryOrderId: orderId,
    status: 'SHIPPED', scope: 'SINGLE_ORDER', carrier: 'UPS', trackingNumber: tracks[0], carrierShipmentId: tracks[0], createdByUserId: actor });
  await db.insert(shipmentOrders).values({ organizationId: org, shipmentId, orderId });
  const [quote] = await db.insert(upsShipmentRateQuotes).values({ organizationId: org, shipmentId, environment: 'live',
    requestFingerprint: 'a'.repeat(64), rates: [], expiresAt: new Date(Date.now() + 60000) }).returning();
  await db.insert(upsLabelPurchases).values({ id: purchaseId, organizationId: org, shipmentId, quoteId: quote.id, environment: 'live',
    status: 'PURCHASED', serviceCode: '03', serviceName: 'UPS Ground', estimateCents: 1700, estimateCurrency: 'USD', carrierCostCents: 1600,
    carrierCurrency: 'USD', providerShipmentId: tracks[0], providerTransactionId: randomUUID().replaceAll('-', ''), requestFingerprint: 'a'.repeat(64),
    providerEvidence: { originalPurchase: 'preserved' }, createdByUserId: actor, purchasedAt: new Date() });
  for (let i = 0; i < 2; i++) {
    const [pkg] = await db.insert(shipmentPackages).values({ organizationId: org, shipmentId, ordinal: i + 1, packageReference: `BOX-${i + 1}` }).returning();
    await db.insert(upsPackageLabels).values({ organizationId: org, purchaseId, packageId: pkg.id, providerResultOrdinal: i + 1,
      trackingNumber: tracks[i], labelFormat: 'GIF', labelBytes: bytes, labelSha256: createHash('sha256').update(bytes).digest('hex') });
  }
  app = application();
});
afterAll(async () => { globalThis.fetch = originalFetch; await pool.end(); });

test('five private UPS captures resolve only existing scope and never attest or persist a tenant preference',async()=>{
  const base=`/api/fulfillment/shipments/${shipmentId}`,label=`${base}/ups-labels/${purchaseId}`;
  const paths=[
    ['payer',`${base}/ups-payer`,{mode:'company'},'ups.savePayer'],
    ['mapping',`${label}/map-packages`,{operatorConfirmed:true,assignments:[1,2].map(()=>({labelId:randomUUID(),packageId:randomUUID()}))},'ups.mapPackages'],
    ['retire',`${label}/retire-sample`,{reason:'Synthetic private sample evidence.'},'ups.retireSample'],
    ['cancellation',`${label}/external-cancellation`,{reason:'Synthetic private cancellation evidence.'},'ups.reportExternalCancellation'],
    ['adjustment',`${label}/carrier-adjustments`,{kind:'CONFIRMED_CREDIT',amountCents:27,currency:'USD',providerReference:'synthetic-private'},'ups.recordCarrierAdjustment'],
  ] as const;
  await db.update(userOrganizations).set({isDefault:false}).where(eq(userOrganizations.userId,actor));
  const before=await purchase();
  for(const [action,path,body,operation] of paths){
    const setup=await request(app).get(`${base}/ups-handoff`).query({action}).expect(200);
    expect(setup.body.data).toMatchObject({operation,submitted:false,href:`/fulfillment/shipments/${shipmentId}`,humanInput:expect.any(String),effectOnSubmission:expect.any(String)});
    const response=await request(app).post(`${path}/capture`).send(body).expect(200).expect('Cache-Control','private, no-store');
    expect(response.body.data).toEqual({handle:expect.any(String)});
  }
  expect((await db.select().from(users).where(eq(users.id,actor)))[0].lastActiveOrgId).toBeNull();expect(await purchase()).toEqual(before);
  expect((await db.select().from(fulfillmentEvents).where(eq(fulfillmentEvents.organizationId,org)))).toHaveLength(0);
  await db.delete(userOrganizations).where(eq(userOrganizations.userId,actor));
  for(const [,path,body] of paths)expect((await request(app).post(`${path}/capture`).send(body).expect(409)).body.code).toBe('ORG_SELECTION_REQUIRED');
  expect(await db.select().from(userOrganizations).where(eq(userOrganizations.userId,actor))).toHaveLength(0);expect(fetchMock).not.toHaveBeenCalled();expect(credentials).not.toHaveBeenCalled();
});

test('captured carrier adjustment is private, tenant-bound and records evidence exactly once on GO; label reads only release authenticated links',async()=>{
  const prepare=await mountReviews(), root=endpoint().replace(/\/void$/,''), identity={organizationId:org,userId:actor,organizationRole:'admin',permissions:[]};
  const form={kind:'CONFIRMED_CREDIT',amountCents:225,currency:'USD',providerReference:'PRIVATE-REFERENCE',note:'PRIVATE-NOTE'};
  const captured=(await request(app).post(`${root}/carrier-adjustments/capture`).send(form).expect(200)).body.data;
  expect(Object.keys(captured)).toEqual(['handle']);
  const ops=staffOperationsFor(app);await expect(ops.preview('ups.reportExternalCancellation',identity,captured)).rejects.toMatchObject({status:404});
  const review=await prepare('ups.recordCarrierAdjustment',captured);expect(JSON.stringify(review.plan)).not.toContain('PRIVATE-');
  const adjustments=()=>db.execute(sql`select amount_cents,provider_reference from ups_carrier_adjustments where purchase_id=${purchaseId}`);
  expect((await adjustments()).rows).toHaveLength(0);await review.go().expect(200);await review.go().expect(200);
  expect((await adjustments()).rows).toEqual([{amount_cents:225,provider_reference:'PRIVATE-REFERENCE'}]);expect((await purchase()).carrierCostCents).toBe(1600);
  const [label]=await labelRows();for(const [name,input,link] of [
    ['ups.packageLabelImage',{packageId:label.packageId},`${root}/packages/${label.packageId}/image`],
    ['ups.labelEvidenceImage',{labelId:label.id},`${root}/labels/${label.id}/image`],
    ['ups.labelArchive',{},`${root}/all-labels.zip`],
  ] as const){expect((await ops.readWithReceipt(name,identity,{shipmentId,purchaseId,...input})).data).toEqual({href:link,requiresAuthentication:true});await request(app).get(link).expect(200).expect('Cache-Control','private, no-store');}
  const setup = await ops.readWithReceipt('ups.connectHandoff',identity,{});
  expect(setup.data).toMatchObject({requiresBrowser:true,href:'/settings/shipping'});
  await ops.verifyReadReceipt('ups.connectHandoff',identity,setup.receipt);
  const read = jest.spyOn(ops,'read');
  try {
    // This test app has no logged-in browser session. It can inspect setup but cannot begin consent.
    await request(app).post('/api/integrations/ups/connect').send({accountNumber:'QA1234'}).expect(401);
    expect(read).toHaveBeenCalledWith('ups.connectHandoff',expect.objectContaining({organizationId:org,userId:actor}),{});
    await expect(ops.readWithReceipt('ups.connectHandoff',identity,{accountNumber:'QA1234'})).rejects.toMatchObject({status:400});
  } finally { read.mockRestore(); }
  expect(fetchMock).not.toHaveBeenCalled();expect(credentials).not.toHaveBeenCalled();
});

async function mountReviews() {
  const { registerAssistantExecutionRoutes } = await import('../routes/assistantExecution.routes');
  const { dispatchNativeGoFixture } = await import('./helpers/nativeGoFixture');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: actor, accountType: 'INTERNAL_USER' }, organizationId: org, actorOrgRole: 'admin', orgRole: 'admin' }); next(); };
  registerAssistantExecutionRoutes(app, { isAuthenticated: identity, tenantContext: identity });
  await db.insert(organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const identityActor = { organizationId: org, userId: actor, organizationRole: 'admin', permissions: [...resolveOrganizationRoleAuthority('admin').grants] };
  return (name: string, args: Record<string, unknown>) => dispatchNativeGoFixture(app, gateway, identityActor, name, args);
}

test('disconnect GO deletes only the local connection; replay does not touch a later connection',async()=>{
  const prepare=await mountReviews();const row={organizationId:org,encryptedAccountNumber:'synthetic-placeholder',encryptedAccessToken:'synthetic-placeholder',encryptedRefreshToken:'synthetic-placeholder',accessExpiresAt:new Date(),mode:'test' as const};
  await db.insert(upsAccountConnections).values(row);const plan=await prepare('ups.disconnect',{});expect(JSON.stringify(plan.plan)).not.toContain('synthetic-placeholder');await plan.go().expect(200);
  expect(await db.select().from(upsAccountConnections).where(eq(upsAccountConnections.organizationId,org))).toHaveLength(0);
  await db.insert(upsAccountConnections).values(row);await plan.go().expect(200);expect(await db.select().from(upsAccountConnections).where(eq(upsAccountConnections.organizationId,org))).toHaveLength(1);expect(fetchMock).not.toHaveBeenCalled();
});

test('explicit box matches, then external cancellation, preserve original labels and customer billing',async()=>{
  const prepare=await mountReviews(),root=endpoint().replace(/\/void$/,'');
  const labels=await labelRows();const assignments=labels.map((l,i)=>({labelId:l.id,packageId:labels[1-i].packageId}));
  await db.update(shipments).set({status:'DRAFT'}).where(eq(shipments.id,shipmentId));await db.update(upsLabelPurchases).set({status:'MAPPING_REQUIRED'}).where(eq(upsLabelPurchases.id,purchaseId));await db.update(upsPackageLabels).set({packageId:null}).where(eq(upsPackageLabels.purchaseId,purchaseId));
  const form=(await request(app).post(`${root}/map-packages/capture`).send({assignments,operatorConfirmed:true}).expect(200)).body.data;
  const map=await prepare('ups.mapPackages',form);expect((await purchase()).status).toBe('MAPPING_REQUIRED');await map.go().expect(200);await map.go().expect(200);
  expect((await labelRows()).map(l=>({labelId:l.id,packageId:l.packageId}))).toEqual(expect.arrayContaining(assignments));
  const confirmation=(await request(app).post(`${root}/external-cancellation/capture`).send({reason:'Private evidence of external cancellation'}).expect(200)).body.data;
  const cancel=await prepare('ups.reportExternalCancellation',confirmation);expect(JSON.stringify(cancel.plan)).not.toContain('Private evidence');await cancel.go().expect(200);await cancel.go().expect(200);expect((await purchase()).status).toBe('EXTERNAL_CANCEL_REPORTED');
  expect((await db.select().from(orders).where(eq(orders.id,orderId)))[0].shippingCents).toBe(1700);expect(fetchMock).not.toHaveBeenCalled();
});

test('only a proven draft sample is retired; captured company payer needs no account disclosure',async()=>{
  const prepare=await mountReviews(),root=endpoint().replace(/\/void$/,''),sample='1ZXXXXXXXXXXXXXXXX';
  const [first,other]=await labelRows();await db.delete(upsPackageLabels).where(eq(upsPackageLabels.id,other.id));await db.update(upsPackageLabels).set({trackingNumber:sample}).where(eq(upsPackageLabels.id,first.id));
  await db.update(shipments).set({status:'DRAFT',trackingNumber:sample,carrierShipmentId:sample}).where(eq(shipments.id,shipmentId));await db.update(upsLabelPurchases).set({environment:'test',providerShipmentId:sample}).where(eq(upsLabelPurchases.id,purchaseId));
  const form=(await request(app).post(`${root}/retire-sample/capture`).send({reason:'Verified synthetic placeholder sample.'}).expect(200)).body.data;const retire=await prepare('ups.retireSample',form);await retire.go().expect(200);expect((await purchase()).status).toBe('SAMPLE_RETIRED');
  const payer=(await request(app).post(`/api/fulfillment/shipments/${shipmentId}/ups-payer/capture`).send({mode:'company'}).expect(200)).body.data;const save=await prepare('ups.savePayer',payer);await save.go().expect(200);await save.go().expect(200);expect(fetchMock).not.toHaveBeenCalled();
});

// Deferred trigger fires at COMMIT, after the writer and GO receipt have returned to the transaction.
async function failSubmissionCommit(go:()=>PromiseLike<{status:number}>) {
  await db.execute(sql`create function qa_fail_ups_commit() returns trigger language plpgsql as $$ begin raise exception 'synthetic deferred failure'; end $$`);
  await db.execute(sql`create constraint trigger qa_fail_ups_commit after insert on ups_staff_submissions deferrable initially deferred for each row execute function qa_fail_ups_commit()`);
  try { expect((await go()).status).toBeGreaterThanOrEqual(400); }
  finally { await db.execute(sql`drop trigger qa_fail_ups_commit on ups_staff_submissions`);await db.execute(sql`drop function qa_fail_ups_commit()`); }
}

async function losePostCommitWake<T>(work:()=>Promise<T>) {
  await db.execute(sql`create function qa_skip_ups_claim() returns trigger language plpgsql as $$ begin return null; end $$`);
  await db.execute(sql`create trigger qa_skip_ups_claim before update on ups_staff_submissions for each row when (new.state='claimed') execute function qa_skip_ups_claim()`);
  try{return await work();}
  finally{await db.execute(sql`drop trigger qa_skip_ups_claim on ups_staff_submissions`);await db.execute(sql`drop function qa_skip_ups_claim()`);}
}
test('manual shipping decision stays unchanged until human GO; repeated GO does not rebill', async () => {
  const prepare = await mountReviews();
  await db.delete(invoices).where(eq(invoices.orderId, orderId));
  const [before] = await db.select().from(orders).where(eq(orders.id, orderId));
  const review = await prepare('ups.billManualShipping', { shipmentId, intent: 'bill_manual', shippingCents: 0, expectedOrderUpdatedAt: new Date(before.updatedAt).toISOString() });
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0].shippingCents).toBe(1700);
  await review.go().expect(200); await review.go().expect(200);
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0]).toMatchObject({ shippingCents: 0, shippingChargeDecision: 'free' });
  expect(fetchMock).not.toHaveBeenCalled(); expect(credentials).not.toHaveBeenCalled();
});

test.each(['reviewed','browser'])('%s carrier submission: committed claim, purchase and void, no double billing', async transport => {
  const prepare = await mountReviews();
  await db.delete(upsPackageLabels).where(eq(upsPackageLabels.purchaseId,purchaseId));
  await db.delete(upsLabelPurchases).where(eq(upsLabelPurchases.id,purchaseId));
  await db.delete(invoices).where(eq(invoices.orderId,orderId));
  const address = {name:'Synthetic customer',company:'QA',address1:'Private QA Street',address2:null,city:'Los Angeles',state:'CA',postalCode:'90001',country:'US',phone:null,email:null};
  await db.insert(companySettings).values({organizationId:org,companyName:'Synthetic shop',physicalAddress:{line1:'Private origin',city:'Los Angeles',state:'CA',postalCode:'90002',country:'US'},upsShippingHandlingFeeCents:250});
  await db.update(orders).set({state:'production_complete',status:'ready_for_shipment',shippingChargeDecision:'unset',shippingCents:0}).where(eq(orders.id,orderId));
  await db.update(shipments).set({status:'DRAFT',trackingNumber:null,carrierShipmentId:null,shippingContext:{version:1,source:'staff',sourceOrderId:orderId,destination:address,blindShipping:false,blindSender:null}}).where(eq(shipments.id,shipmentId));
  const [pkg,other] = await db.update(shipmentPackages).set({upsPackagingType:'02',weightLbs:'1',dimLengthIn:'6',dimWidthIn:'4',dimHeightIn:'2'}).where(eq(shipmentPackages.shipmentId,shipmentId)).returning();
  await db.delete(shipmentPackages).where(eq(shipmentPackages.id,other.id));
  const [product]=await db.insert(products).values({organizationId:org,name:'Synthetic sign',description:'QA',requiresProductionJob:true}).returning();
  const [line]=await db.insert(orderLineItems).values({orderId,productId:product.id,quantity:1,description:'QA',unitPrice:'1',totalPrice:'1',standaloneProductionCompletedQuantity:1,workflowState:'completed',status:'complete'}).returning();
  await db.insert(fulfillmentReadyQuantities).values({organizationId:org,orderId,orderLineItemId:line.id,readyWaitingQuantity:1});
  await db.insert(shipmentItems).values({organizationId:org,orderId,orderLineItemId:line.id,packageId:pkg.id,shipmentId,quantity:1});
  const urls:string[]=[];
  credentials.mockResolvedValue({row:{mode:'live',verifiedAt:new Date()},accountNumber:'TEST',token:'synthetic',baseUrl:'https://ups.invalid'});
  fetchMock.mockImplementation(async url=>{const path=new URL(String(url));expect(path.hostname).toBe('ups.invalid');urls.push(path.pathname);
    if(path.pathname.includes('addressvalidation'))return carrier({XAVResponse:{NoCandidatesIndicator:''}});
    if(path.pathname.includes('rating'))return carrier({RateResponse:{RatedShipment:{Service:{Code:'03'},TotalCharges:{CurrencyCode:'USD',MonetaryValue:'12.00'}}}});
    if(path.pathname.endsWith('/ship'))return carrier({ShipmentResponse:{ShipmentResults:{ShipmentIdentificationNumber:tracks[0],ShipmentCharges:{TotalCharges:{CurrencyCode:'USD',MonetaryValue:'12.37'}},PackageResults:{TrackingNumber:tracks[0],ShippingLabel:{ImageFormat:{Code:'GIF'},GraphicImage:'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'}}}}});
    if(path.pathname.includes('/void/'))return carrier({VoidShipmentResponse:{Response:{ResponseStatus:{Code:'1'}},SummaryResult:{Status:{Code:'1'}}}});
    throw new Error('Unexpected carrier call');});
  const verify=await prepare('ups.verifyDestination',{shipmentId});expect(JSON.stringify(verify.plan)).not.toContain(address.address1);expect(urls).toEqual([]);
  await verify.go().expect(200);await verify.go().expect(200);expect(urls.length).toBe(1);
  const rate=await prepare('ups.requestRates',{shipmentId});expect(JSON.stringify(rate.plan)).not.toContain('Private origin');expect(urls.length).toBe(1);
  await rate.go().expect(200);await rate.go().expect(200);expect(urls.filter(u=>u.includes('rating'))).toHaveLength(1);
  const {body}=await request(app).get(`/api/fulfillment/shipments/${shipmentId}/ups-rates`).expect(200);
  const offer={shipmentId,quoteId:body.data.quoteId,optionId:body.data.rates[0].optionId};
  const select=()=>prepare('ups.applySelectedRate',{...offer,intent:'use_ups_rate',expectedShippingCents:1450});
  const stale=await select();await db.update(companySettings).set({upsShippingHandlingFeeCents:251}).where(eq(companySettings.organizationId,org));
  await stale.go().expect(409);await db.update(companySettings).set({upsShippingHandlingFeeCents:250}).where(eq(companySettings.organizationId,org));
  const bill=await select();await bill.go().expect(200);await bill.go().expect(200);
  expect((await db.select().from(orders).where(eq(orders.id,orderId)))[0].shippingCents).toBe(1450);
  if(transport==='browser'){
    const postBuy=()=>request(app).post(`/api/fulfillment/shipments/${shipmentId}/ups-labels/purchase`).send({quoteId:offer.quoteId,optionId:offer.optionId});
    await failSubmissionCommit(postBuy);expect(urls.filter(u=>u.endsWith('/ship'))).toHaveLength(0);
    const bought=await postBuy().expect(201);expect(bought.body.data).toMatchObject({carrierCostCents:1237,carrierCurrency:'USD',mappingRequired:false});
    const id=bought.body.data.attemptId, postCancel=()=>request(app).post(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${id}/void`);
    await postBuy().expect(409);expect(urls.filter(u=>u.endsWith('/ship'))).toHaveLength(1);
    await failSubmissionCommit(postCancel);expect(urls.filter(u=>u.includes('/void/'))).toHaveLength(0);
    await postCancel().expect(200);const replay=await postCancel().expect(200);expect(replay.body).toEqual({success:true,data:{status:'VOID_ACCEPTED',carrierCreditConfirmed:false}});
    expect(urls.filter(u=>u.includes('/void/'))).toHaveLength(1);expect((await db.select().from(orders).where(eq(orders.id,orderId)))[0].shippingCents).toBe(1450);
    expect((await db.execute(sql`select operation from ups_staff_submissions where organization_id=${org} and origin='browser' and plan_id is null and state='succeeded' and purchase_id=${id} order by operation`)).rows).toEqual([{operation:'ups.purchaseLabel'},{operation:'ups.voidLabel'}]);return;
  }
  const buy=await prepare('ups.purchaseLabel',offer);expect(urls.some(u=>u.endsWith('/ship'))).toBe(false);
  const before=urls.length; await failSubmissionCommit(buy.go);
  expect(urls).toHaveLength(before);expect((await db.execute(sql`select id from ups_staff_submissions where organization_id=${org}`)).rows).toHaveLength(0);
  // Simulate loss of the immediate post-commit wake-up. Leave a real committed queued row for restart recovery.
  await losePostCommitWake(async()=>{const submitted=await buy.go().expect(200);expect(JSON.stringify(submitted.body)).toContain('Queued UPS submission');});
  expect(urls).toHaveLength(before);
  const {recoverQueuedUpsSubmissions}=await import('../services/ups/upsStaffSubmissions');
  await Promise.all([recoverQueuedUpsSubmissions(),recoverQueuedUpsSubmissions(),buy.go().expect(200)]);
  expect(urls.filter(u=>u.endsWith('/ship'))).toHaveLength(1);
  const [attempt]=await db.select().from(upsLabelPurchases).where(eq(upsLabelPurchases.shipmentId,shipmentId));expect(attempt).toMatchObject({status:'PURCHASED',estimateCents:1200,carrierCostCents:1237});
  const cancel=await prepare('ups.voidLabel',{shipmentId,purchaseId:attempt.id});await failSubmissionCommit(cancel.go);expect(urls.filter(u=>u.includes('/void/'))).toHaveLength(0);
  await cancel.go().expect(200);await cancel.go().expect(200);expect(urls.filter(u=>u.includes('/void/'))).toHaveLength(1);
  expect((await db.select().from(upsLabelPurchases).where(eq(upsLabelPurchases.id,attempt.id)))[0].status).toBe('VOID_ACCEPTED');
  expect((await db.select().from(orders).where(eq(orders.id,orderId)))[0].shippingCents).toBe(1450);
});

test('only human GO recovers saved carrier evidence, preserving authoritative costs and package labels on replay', async () => {
  const prepare = await mountReviews();
  await db.delete(upsPackageLabels).where(eq(upsPackageLabels.purchaseId, purchaseId));
  await db.update(shipments).set({ status: 'DRAFT', trackingNumber: null, carrierShipmentId: null }).where(eq(shipments.id, shipmentId));
  const response = { ShipmentResponse: { ShipmentResults: { ShipmentIdentificationNumber: tracks[0], ShipmentCharges: {TotalCharges: {CurrencyCode:'USD',MonetaryValue:'19.23'}},
    PackageResults: tracks.map(TrackingNumber => ({ TrackingNumber, ShippingLabel: { ImageFormat: {Code:'GIF'}, GraphicImage:'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' } })) } } };
  await db.update(upsLabelPurchases).set({ status:'UNCERTAIN', purchasedAt:null, carrierCostCents:null, environment:'test', providerEvidence:{ response } }).where(eq(upsLabelPurchases.id, purchaseId));
  const review = await prepare('ups.recoverRecordedPurchase', { shipmentId, purchaseId });
  expect(await labelRows()).toHaveLength(0);
  await review.go().expect(200); await review.go().expect(200);
  expect(await labelRows()).toHaveLength(2); expect(await purchase()).toMatchObject({ status:'MAPPING_REQUIRED', carrierCostCents:1923 });
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0].shippingCents).toBe(1700);
  expect(fetchMock).not.toHaveBeenCalled(); expect(credentials).not.toHaveBeenCalled();
});

test('attended handoff, charge and profitability reads are scoped, redacted, and never talk to the carrier', async () => {
  const ops = staffOperationsFor(app), identity = { organizationId: org, userId: actor, organizationRole: 'admin', permissions: [] };
  const member = { ...identity, organizationRole: 'member' };
  const range = { from: new Date().toISOString().slice(0, 10), to: new Date().toISOString().slice(0, 10) };
  const start = await purchase();
  const handoff = await ops.read('ups.shipmentHandoff', member, { shipmentId });
  expect(handoff).toMatchObject({ attended: true, href: `/fulfillment/shipments/${shipmentId}`, adminRecovery: false });
  await expect(ops.read('ups.shipmentHandoff', { ...member, organizationId: randomUUID() }, { shipmentId })).rejects.toMatchObject({ status: 404 });
  await expect(ops.read('ups.shipmentHandoff', member, { shipmentId, accountNumber: 'not-accepted' })).rejects.toMatchObject({ status: 400 });
  await expect(ops.read('ups.profitability', member, range)).rejects.toMatchObject({ status: 404 });
  const released = await ops.readWithReceipt('ups.labelHistory', member, { shipmentId });
  expect(released.data).toEqual([{ id: purchaseId, status: 'PURCHASED', canRecoverRecordedPurchase: false, savedPurchaseResponseAvailable: false }]);
  const native = await request(app).get(`/api/reports/ups-shipping-profitability`).query(range).expect(200);
  expect((await ops.readWithReceipt('ups.profitability', identity, range)).data).toMatchObject({ purchaseCount: 1, totals: native.body.data.totals });
  expect(await ops.read('ups.customerCharges', identity, { shipmentId })).toMatchObject([{ orderId, shippingCents: 1700 }]);
  expect((await ops.readWithReceipt('fulfillment.orderShipments', member, { orderId })).data).toMatchObject([{ id: shipmentId, status: 'SHIPPED' }]);
  expect(await ops.read('fulfillment.bulkPermissions', identity, {})).toEqual({ canOperate:true, canReconcileLegacy:true });
  await db.update(userOrganizations).set({role:'member'}).where(and(eq(userOrganizations.organizationId, org),eq(userOrganizations.userId, actor)));
  await expect(ops.read('ups.profitability', identity, range)).rejects.toMatchObject({status:404});
  expect(await purchase()).toEqual(start); expect(credentials).not.toHaveBeenCalled(); expect(fetchMock).not.toHaveBeenCalled();
});

test('route → canonical void → durable readback preserves shipped state, original labels, Order, Invoice and audit', async () => {
  const before = await shipment(); const labels = await labelRows();
  const beforeOrder = await db.select().from(orders).where(eq(orders.id, orderId));
  const beforeInvoice = await db.select().from(invoices).where(eq(invoices.organizationId, org));
  const result = await postVoid(); expect(result.status).toBe(200); expect(result.body.data.status).toBe('VOID_ACCEPTED');
  expect(await shipment()).toEqual(before); expect(await labelRows()).toEqual(labels);
  const stored = await request(app).get(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchaseId}/labels/${labels[0].id}/image`);
  expect(stored.status).toBe(200); expect(Buffer.from(stored.body)).toEqual(bytes);
  expect((await request(application('other')).get(`/api/fulfillment/shipments/${shipmentId}/ups-labels/${purchaseId}/labels/${labels[0].id}/image`)).status).toBe(404);
  expect(await db.select().from(orders).where(eq(orders.id, orderId))).toEqual(beforeOrder);
  expect(await db.select().from(invoices).where(eq(invoices.organizationId, org))).toEqual(beforeInvoice);
  const saved = await purchase(); expect(saved.voidAcceptedAt).toBeInstanceOf(Date);
  expect(saved.providerEvidence).toMatchObject({ originalPurchase: 'preserved', voidResult: { outcome: 'ACCEPTED', packages: [
    { trackingNumber: tracks[0], code: '1' }, { trackingNumber: tracks[1], code: '1' }] } });
  const history = await request(app).get(`/api/fulfillment/shipments/${shipmentId}/ups-labels`);
  expect(history.body.data[0]).toMatchObject({ status: 'VOID_ACCEPTED', labels: expect.arrayContaining([expect.objectContaining({ trackingNumber: tracks[0] })]) });
  const events = await db.select().from(fulfillmentEvents).where(eq(fulfillmentEvents.organizationId, org));
  expect(events.map(event => (event.payloadJson as any).action)).toEqual(['ups_label_void_requested', 'ups_label_void_accepted']);
  expect(fetchMock.mock.calls[0][0]).toContain(`/api/shipments/v2409/void/cancel/${tracks[0]}`);
});
test('already-voided provider result and repeated clicks cannot call UPS twice', async () => {
  expect((await postVoid()).status).toBe(200); credentials.mockRejectedValue(new Error('Disconnected'));
  expect((await postVoid()).status).toBe(200); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('ineligible labels retain confirmed purchase and can be deliberately retried after correction', async () => {
  fetchMock.mockResolvedValueOnce(carrier({ response: { errors: [{ code: '190100' }] } }, 400));
  expect((await postVoid()).body.code).toBe('UPS_VOID_REJECTED'); expect((await purchase()).status).toBe('PURCHASED');
  expect((await postVoid()).status).toBe(200); expect(fetchMock).toHaveBeenCalledTimes(2);
});
test('timeout remains uncertain; no retry, local reversal or replacement unlock without UPS reconciliation', async () => {
  fetchMock.mockRejectedValueOnce(new DOMException('Synthetic timeout', 'TimeoutError'));
  expect((await postVoid()).body.code).toBe('UPS_VOID_UNCERTAIN'); expect((await purchase()).voidAcceptedAt).toBeNull();
  expect((await postVoid()).status).toBe(409); expect(fetchMock).toHaveBeenCalledTimes(1);
  const result = await new ShipmentRepo().reverseTerminalFulfillment(org, { sourceType: 'SHIPMENT', sourceId: shipmentId,
    reason: 'QA', items: [{ orderLineItemId: randomUUID(), quantity: 1 }], actorUserId: actor });
  expect(result).toMatchObject({ ok: false, code: 'UPS_VOID_UNRESOLVED' });
  expect((await request(app).post(externalEndpoint()).send({ reason: 'Unknown still' })).body.code).toBe('UPS_VOID_RECONCILIATION_REQUIRED');
});
test('restart schedules a browser UPS submission at its durable grace deadline and competing workers void once', async () => {
  await losePostCommitWake(async () => { await postVoid().expect(409); });
  const { rows: [queued] } = await db.execute(sql`select created_at, state from ups_staff_submissions where organization_id=${org}`);
  expect(queued.state).toBe('queued');
  const timestamp = queued.created_at instanceof Date ? queued.created_at : new Date(String(queued.created_at));
  const due = timestamp.getTime() + 120_000;
  const { recoverQueuedUpsSubmissions } = await import('../services/ups/upsStaffSubmissions');
  const clock = jest.spyOn(Date, 'now').mockReturnValue(due - 1);
  try {
    const before = await recoverQueuedUpsSubmissions();
    expect(before.nextDueAt).toEqual(new Date(due));
    expect(fetchMock).not.toHaveBeenCalled();
    clock.mockReturnValue(due);
    await Promise.all([recoverQueuedUpsSubmissions(), recoverQueuedUpsSubmissions()]);
    expect((await purchase()).status).toBe('VOID_ACCEPTED');
    await postVoid().expect(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

test('browser recovery refuses a stale native submission without credentials or carrier contact',async()=>{
  await losePostCommitWake(async()=>{await postVoid().expect(409);});
  await db.execute(sql`update ups_staff_submissions set created_at=now()-interval '1 hour' where organization_id=${org}`);
  await db.update(upsLabelPurchases).set({updatedAt:new Date('2031-01-01')}).where(eq(upsLabelPurchases.id,purchaseId));
  const {recoverQueuedUpsSubmissions}=await import('../services/ups/upsStaffSubmissions');await recoverQueuedUpsSubmissions();
  expect((await db.execute(sql`select state from ups_staff_submissions where organization_id=${org}`)).rows).toEqual([{state:'blocked'}]);
  expect(credentials).not.toHaveBeenCalled();expect(fetchMock).not.toHaveBeenCalled();
});

test('human GO timeout produces an unresolved receipt, not a successful void or a second carrier call', async () => {
  const prepare=await mountReviews();
  const pending=await prepare('ups.voidLabel',{shipmentId,purchaseId});
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockRejectedValueOnce(new DOMException('Synthetic carrier timeout','TimeoutError'));
  const first=await pending.go().expect(200);
  expect(JSON.stringify(first.body)).toContain('Queued UPS submission');
  const {rows:[submission]}=await db.execute(sql`select id,state from ups_staff_submissions where organization_id=${org}`);
  expect(submission.state).toBe('uncertain');expect((await request(app).get(`/api/fulfillment/ups-submissions/${submission.id}`).expect(200)).body.data.state).toBe('uncertain');
  const {recoverQueuedUpsSubmissions}=await import('../services/ups/upsStaffSubmissions');await recoverQueuedUpsSubmissions();
  await pending.go().expect(200);
  expect((await purchase()).status).toBe('VOID_UNCERTAIN');expect(fetchMock).toHaveBeenCalledTimes(1);
});

test.each(['revoked','changed label','changed input','changed version','crashed after claim'])('restart cannot submit a %s void',async variant=>{
  const prepare=await mountReviews(), plan=await prepare('ups.voidLabel',{shipmentId,purchaseId});
  await losePostCommitWake(async()=>{await plan.go().expect(200);});
  if(variant==='revoked')await db.update(userOrganizations).set({isActive:false}).where(and(eq(userOrganizations.organizationId,org),eq(userOrganizations.userId,actor)));
  if(variant==='changed label')await db.update(upsLabelPurchases).set({updatedAt:new Date('2030-01-01')}).where(eq(upsLabelPurchases.id,purchaseId));
  if(variant==='changed input')await db.execute(sql`update ups_staff_submissions set reviewed_input=reviewed_input || jsonb_build_object('purchaseId',gen_random_uuid()) where organization_id=${org}`);
  if(variant==='changed version')await db.execute(sql`update ups_staff_submissions set operation_version='obsolete' where organization_id=${org}`);
  if(variant==='crashed after claim')await db.execute(sql`update ups_staff_submissions set state='claimed',updated_at=now()-interval '3 days' where organization_id=${org}`);
  const {recoverQueuedUpsSubmissions}=await import('../services/ups/upsStaffSubmissions');await recoverQueuedUpsSubmissions();
  const {rows:[row]}=await db.execute(sql`select state from ups_staff_submissions where organization_id=${org}`);
  expect(row.state).toBe(variant==='crashed after claim'?'claimed':'blocked');expect(fetchMock).not.toHaveBeenCalled();expect(credentials).not.toHaveBeenCalled();
});
test('partial multi-package void records exact results and requires confirmation of every UPS tracking identity', async () => {
  fetchMock.mockResolvedValueOnce(carrier(response(['1', '0'])));
  expect((await postVoid()).body.code).toBe('UPS_VOID_UNCERTAIN'); expect((await purchase()).status).toBe('VOID_UNCERTAIN');
  const input = { reason: 'Confirmed with UPS support', reference: 'QA-confirmation', confirmedTrackingNumbers: [tracks[0]] };
  expect((await request(app).post(externalEndpoint()).send(input)).status).toBe(409);
  expect((await request(app).post(externalEndpoint()).send({ ...input, confirmedTrackingNumbers: tracks })).status).toBe(200);
  expect((await purchase()).status).toBe('EXTERNAL_CANCEL_REPORTED'); expect((await purchase()).voidAcceptedAt).toBeNull();
  expect((await shipment()).status).toBe('SHIPPED'); expect(fetchMock).toHaveBeenCalledTimes(1);
});
test('concurrent duplicate clicks serialize before the one external call', async () => {
  let release!: (response: Response) => void; let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(() => { started(); return new Promise(resolve => { release = resolve; }); });
  const first = postVoid().then(result => result); await began;
  try { expect((await postVoid()).status).toBe(409); expect(fetchMock).toHaveBeenCalledTimes(1); }
  finally { release(carrier(response())); }
  expect((await first).status).toBe(200);
});
test('tenant, shipment identity, environment and existing owner/admin permission are enforced', async () => {
  expect((await request(application(org, false)).post(endpoint())).status).toBe(403);
  expect((await request(application('other-tenant')).post(endpoint())).status).toBe(403);
  expect((await request(app).post(endpoint().replace(shipmentId, randomUUID()))).status).toBe(404);
  credentials.mockResolvedValue({ row: { mode: 'test' } }); expect((await postVoid()).body.code).toBe('UPS_VOID_ENVIRONMENT_MISMATCH');
  expect(fetchMock).not.toHaveBeenCalled(); expect((await purchase()).status).toBe('PURCHASED');
});
test('a late or partial response never unlocks the purchase; a crash-stuck attempt requires elapsed time and UPS confirmation', async () => {
  await db.update(upsLabelPurchases).set({ status: 'VOID_REQUESTING', voidRequestedAt: new Date() }).where(eq(upsLabelPurchases.id, purchaseId));
  const input = { reason: 'Verified all with UPS', reference: 'QA-confirmation', confirmedTrackingNumbers: tracks };
  expect((await request(app).post(externalEndpoint()).send(input)).body.code).toBe('UPS_VOID_IN_PROGRESS');
  await db.update(upsLabelPurchases).set({ voidRequestedAt: new Date(Date.now() - 180000) }).where(eq(upsLabelPurchases.id, purchaseId));
  expect((await request(app).post(externalEndpoint()).send(input)).status).toBe(200); expect(fetchMock).not.toHaveBeenCalled();
});
test('failed audit persistence cannot falsely commit accepted void', async () => {
  await db.execute(sql`create function qa_reject_ups_void_event() returns trigger language plpgsql as $$ begin raise exception 'Synthetic audit failure'; end; $$`);
  await db.execute(sql`create trigger qa_reject_ups_void_event before insert on fulfillment_events for each row when (new.payload_json->>'action'='ups_label_void_accepted') execute function qa_reject_ups_void_event()`);
  try { expect((await postVoid()).body.code).toBe('UPS_VOID_UNCERTAIN'); expect((await purchase()).status).toBe('VOID_UNCERTAIN'); expect((await purchase()).voidAcceptedAt).toBeNull();
    expect((await purchase()).providerEvidence).toMatchObject({ voidResult: { outcome: 'ACCEPTED' } }); }
  finally { await db.execute(sql`drop trigger qa_reject_ups_void_event on fulfillment_events`); await db.execute(sql`drop function qa_reject_ups_void_event()`); }
});
test('confirmed draft void permits canonical draft correction and a new purchase identity without changing historical labels', async () => {
  await db.update(shipments).set({ status: 'DRAFT' }).where(eq(shipments.id, shipmentId));
  const repo = new ShipmentRepo();
  await expect(db.transaction(tx => repo.lockDraftShipment(org, shipmentId, tx))).rejects.toMatchObject({ code: 'UPS_LABEL_LOCKED' });
  await postVoid(); await expect(db.transaction(tx => repo.lockDraftShipment(org, shipmentId, tx))).resolves.toMatchObject({ status: 'DRAFT' });
  const old = await purchase(); const labels = await labelRows();
  await db.insert(upsLabelPurchases).values({ ...old, id: randomUUID(), status: 'REQUESTING', providerTransactionId: randomUUID().replaceAll('-', ''),
    providerShipmentId: null, voidAcceptedAt: null, voidRequestedAt: null, providerEvidence: null });
  expect(await labelRows()).toEqual(labels); expect((await purchase()).status).toBe('VOID_ACCEPTED');
});


test('late carrier completion cannot overwrite a newer explicit UPS reconciliation', async () => {
  let release!: (value: Response) => void; let started!: () => void;
  const began = new Promise<void>(resolve => { started = resolve; });
  fetchMock.mockImplementationOnce(() => { started(); return new Promise(resolve => { release = resolve; }); });
  const first = postVoid().then(result => result); await began;
  try {
    const reversal = await new ShipmentRepo().reverseTerminalFulfillment(org, { sourceType: 'SHIPMENT', sourceId: shipmentId,
      reason: 'QA', items: [{ orderLineItemId: randomUUID(), quantity: 1 }], actorUserId: actor });
    expect(reversal).toMatchObject({ code: 'UPS_VOID_UNRESOLVED' });
    // Simulate elapsed process time without waiting or touching deployed records.
    await db.update(upsLabelPurchases).set({ voidRequestedAt: new Date(Date.now() - 180000) }).where(eq(upsLabelPurchases.id, purchaseId));
    expect((await request(app).post(externalEndpoint()).send({ reason: 'UPS confirmed all voided', reference: 'UPS-QA-verified', confirmedTrackingNumbers: tracks })).status).toBe(200);
  } finally { release(carrier(response())); }
  expect((await first).body.code).toBe('UPS_VOID_UNCERTAIN');
  expect((await purchase()).status).toBe('EXTERNAL_CANCEL_REPORTED'); expect((await purchase()).voidAcceptedAt).toBeNull();
});

test("ordinary staff chat diagnoses the active draft and rates only the saved half shipment", async () => {
  const { spawn } = await import("node:child_process");
  const { registerAssistantRoutes } = await import("../routes/assistant.routes");
  const { registerAssistantExecutionRoutes } = await import("../routes/assistantExecution.routes");
  const { AssistantService } = await import("../services/assistant/assistantService");
  const { DrizzleAssistantRepository } = await import("../storage/assistant.repo");
  const { shipmentRateBlockerText } = await import("@shared/shipmentRatePageContext");
  const repo = new DrizzleAssistantRepository();
  const otherId = randomUUID();
  const address = { name: "QA recipient", company: "QA", address1: "123 Fixture Street", address2: null,
    city: "Los Angeles", state: "CA", postalCode: "90001", country: "US", phone: null, email: null };
  const shippingContext = { version: 1 as const, source: "staff" as const, sourceOrderId: orderId, destination: address, blindShipping: false, blindSender: null };
  await db.delete(upsPackageLabels).where(eq(upsPackageLabels.purchaseId, purchaseId));
  await db.delete(upsLabelPurchases).where(eq(upsLabelPurchases.id, purchaseId));
  await db.delete(upsShipmentRateQuotes).where(eq(upsShipmentRateQuotes.shipmentId, shipmentId));
  await db.delete(shipmentPackages).where(eq(shipmentPackages.shipmentId, shipmentId));
  await db.insert(companySettings).values({ organizationId: org, companyName: "Synthetic shop",
    physicalAddress: { line1: "456 Fixture Street", city: "Los Angeles", state: "CA", postalCode: "90002", country: "US" } });
  await db.update(orders).set({ orderNumber: "20950", state: "production_complete", status: "ready_for_shipment" }).where(eq(orders.id, orderId));
  // Seed the displayed planned date so the normal first-open date default does not create an unrelated pending draft edit.
  const shipDate = new Date("2026-12-10T00:00:00Z");
  await db.update(shipments).set({ status: "DRAFT", trackingNumber: null, carrierShipmentId: null, shipmentReference: "SH-20950-01", shippingContext, shipDate }).where(eq(shipments.id, shipmentId));
  await db.insert(shipments).values({ id: otherId, organizationId: org, orderId, primaryOrderId: orderId, status: "DRAFT",
    scope: "SINGLE_ORDER", carrier: "UPS", shipmentReference: "SH-20950-02", createdByUserId: actor, shippingContext, shipDate });
  await db.insert(shipmentOrders).values({ organizationId: org, shipmentId: otherId, orderId });
  const [product] = await db.insert(products).values({organizationId: org, name: "Synthetic print", description: "QA", requiresProductionJob: true }).returning();
  const [line] = await db.insert(orderLineItems).values({ orderId, productId: product.id, quantity: 6000, description: "Synthetic print",
    unitPrice: "1", totalPrice: "6000", standaloneProductionCompletedQuantity: 3500, workflowState: "completed", status: "complete" }).returning();
  await db.insert(fulfillmentReadyQuantities).values({organizationId:org,orderId,orderLineItemId:line.id,readyWaitingQuantity:3500});
  const boxes = await db.insert(shipmentPackages).values([shipmentId, otherId].map((id, index) => ({ organizationId: org, shipmentId: id,
    ordinal: 1, packageReference: "QA-BOX-" + (index + 1), upsPackagingType: "02", weightLbs: "39", dimLengthIn: "13", dimWidthIn: "10", dimHeightIn: "11",
  }))).returning();
  await db.insert(shipmentItems).values(boxes.map((box, index) => ({ organizationId: org, orderId, orderLineItemId: line.id,
    packageId: box.id, shipmentId: box.shipmentId, quantity: index === 0 ? 3000 : 500 })));
  await db.insert(organizationAiSettings).values({ orgId: org, isEnabled: true, assistantEnabled: true });
  const calls: Array<Record<string, unknown>> = [];
  credentials.mockResolvedValue({ row: { mode: "test", verifiedAt: new Date() }, accountNumber: "TEST", token: "synthetic", baseUrl: "https://ups.invalid" });
  fetchMock.mockImplementation(async (url, init) => {
    const endpoint = new URL(String(url));
    expect(endpoint.hostname).toBe("ups.invalid");
    if (endpoint.pathname.includes("addressvalidation")) return carrier({ XAVResponse: { NoCandidatesIndicator: "" } });
    if (endpoint.pathname.includes("rating")) {
      calls.push(JSON.parse(String(init?.body)));
      return carrier({ RateResponse: { RatedShipment: { Service: { Code: "03" }, TotalCharges: { CurrencyCode: "USD", MonetaryValue: "18.75" } } } });
    }
    throw new Error("Unexpected UPS call");
  });
  const identity: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { user: { id: actor, accountType: "INTERNAL_USER" }, organizationId: org, actorOrgRole: "admin", orgRole: "admin" }); next();
  };
  const guards = { isAuthenticated: identity, tenantContext: identity };
  registerAssistantExecutionRoutes(app, guards);
  app.get("/api/auth/session", (_req, res) => res.json({ authenticated: true, user: { id: actor, role: "admin" } }));
  app.get("/api/orders/" + orderId, (_req, res) => res.json({ id: orderId, orderNumber: "20950", customer: { companyName: "QA" } }));
  app.get("/api/organization/preferences", (_req, res) => res.json({}));
  const dispatch = (operation: string, shipmentId: string) => ({ kind: "call_tools" as const,
    calls: [{ toolName: "application.dispatch", arguments: { operation, arguments: { shipmentId } } }] });
  registerAssistantRoutes(app, guards, { repository: repo, service: new AssistantService(repo,
    { getCapabilities: async () => ({ enabled: true, toolsEnabled: true, providerConfigured: true }) }, () => ({
      decide: async input => {
        const diagnostics = input.pageContext?.shipmentRateAction;
        const selected = input.pageContext?.entityId;
        if (input.step === 1) expect(input.operationCatalog?.some(row => row.id === "ups.requestRates")).toBe(true);
        if (!diagnostics) {
          if (!input.observations.length) return dispatch("fulfillment.shipment_detail", shipmentId);
          expect(input.observations.at(-1)?.result?.data).toMatchObject({
            dataSource: expect.stringContaining("cannot see pending browser edits"), items: [expect.objectContaining({ quantity: 3000 })],
          });
          return { kind: "complete", response: "I can see the saved shipment, including 3,000 allocated units. I can’t see pending browser edits." };
        }
        expect(diagnostics.shipmentId).toBe(selected);
        if (diagnostics.blockers.length) {
          expect(diagnostics).toMatchObject({ shipmentId, blockers: ["manual_tracking_number_missing"], savedUnitsInRatedBoxes: 3000, unsavedShipmentEdits: true });
          expect(shipmentRateBlockerText[diagnostics.blockers[0]]).toContain("Discard manual tracking edits");
          return { kind: "complete", response: "Discard manual tracking edits to get rates for the saved 3,000-unit box." };
        }
        if (selected === otherId) {
          expect(diagnostics).toMatchObject({ blockers: [], savedUnitsInRatedBoxes: 500, unsavedShipmentEdits: false });
          return { kind: "complete", response: "The active shipment has 500 allocated units and no rate blockers." };
        }
        expect(diagnostics).toMatchObject({ shipmentId, blockers: [], savedUnitsInRatedBoxes: 3000, unsavedShipmentEdits: false });
        if (calls.length === 1) {
          if (!input.observations.length) return dispatch("ups.savedRates", shipmentId);
          const quote = input.observations.at(-1)?.result?.data as { rates: Array<{ serviceName: string; currency: string; total: string }> };
          expect(quote.rates[0]).toMatchObject({ serviceName: "UPS Ground", currency: "USD", total: "18.75" });
          const { serviceName, currency, total } = quote.rates[0];
          return { kind: "complete", response: serviceName + " estimated " + currency + " " + total + " for the saved box." };
        }
        expect(calls).toHaveLength(0);
        return dispatch("ups.requestRates", shipmentId);
      },
    }), { resolveProvider: async () => ({ enabled: true, model: "scripted", provider: "openai" }) } as never, staffOperationsFor(app)) });

  const pageContext = { contextVersion: "v1", route: "/fulfillment/shipments/" + shipmentId, entityType: "shipment",
    entityId: shipmentId, pageTitle: "Shipment", capturedAt: new Date().toISOString(), unsavedChanges: false };
  const conversation = (await request(app).post("/api/assistant/conversations").send({}).expect(201)).body.data;
  const chat = "/api/assistant/conversations/" + conversation.id;
  const savedOnly = await request(app).post(chat + "/turns").send({
    context: pageContext, clientRequestId: randomUUID(), message: "Can you see what is blocking rates on this shipment?",
  }).expect(201);
  expect(savedOnly.body.data.message.content).toContain("can’t see pending browser edits.");
  expect(calls).toHaveLength(0);

  if (process.env.UPS_RATES_BROWSER === "true") {
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const endpoint = server.address();
      if (!endpoint || typeof endpoint === "string") throw new Error("Expected a loopback TCP address.");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["e2e/local-ups-rates/verify.mjs", String(endpoint.port), shipmentId, otherId],
          { stdio: "inherit", windowsHide: true, timeout: 125000 });
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(new Error("UPS Chrome verification exited " + code)));
      });
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  } else {
    const context = { ...pageContext, shipmentRateAction: { shipmentId, blockers: [], savedUnitsInRatedBoxes: 3000, ratedBoxCount: 1, unsavedShipmentEdits: false } };
    const turn = await request(app).post(chat + "/turns").send({ context, message: "Get a UPS estimate for the 3,000 units in this box.", clientRequestId: randomUUID() }).expect(201);
    const { plan, confirmationToken } = (await request(app).post(chat + "/plans").send({ context, turnId: turn.body.data.turnId }).expect(201)).body.data;
    expect(JSON.stringify(plan.preview)).toContain("3,000 allocated units");
    expect(calls).toHaveLength(0);
    await request(app).post("/api/assistant/plans/" + plan.id + "/confirmations")
      .send({ context, confirmationToken, expectedPlanVersion: plan.planVersion }).expect(200);
  }
  expect(JSON.stringify(calls)).toContain('"Weight":"39"');
  expect(JSON.stringify(calls)).toContain('"Length":"13"');
  expect(JSON.stringify(calls)).toContain('"Width":"10"');
  expect(JSON.stringify(calls)).toContain('"Height":"11"');
  expect(calls).toHaveLength(1);
  const rates = (await request(app).get("/api/fulfillment/shipments/" + shipmentId + "/ups-rates").expect(200)).body.data;
  expect(rates.rates[0]).toMatchObject({ serviceName: "UPS Ground", total: "18.75" });
  expect(await db.select().from(upsLabelPurchases).where(eq(upsLabelPurchases.shipmentId, shipmentId))).toHaveLength(0);
  expect(await shipment()).toMatchObject({ status: "DRAFT", trackingNumber: null });
  expect((await db.select().from(orders).where(eq(orders.id, orderId)))[0].shippingCents).toBe(1700);
  expect((await db.select().from(shipmentItems).where(eq(shipmentItems.shipmentId, shipmentId)))[0].quantity).toBe(3000);
}, 145000);
