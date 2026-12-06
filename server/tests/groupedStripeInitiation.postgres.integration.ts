import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import {spawnSync} from 'node:child_process';
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { customerPaymentBatches, customers, invoices, orders, organizations, users, payments, stripePaymentAttempts, integrationConnections, paymentWebhookEvents } from '../../shared/schema';

const intents = new Map<string, any>();
const keys = new Map<string, any>();
const sessions = new Map<string, any>();
const listSessions = jest.fn<any>(async (input: any) => ({ data: [...sessions.values()].filter(session => session.payment_intent === input.payment_intent), has_more: false }));
const expireSession = jest.fn<any>(async (id: string) => { const session = sessions.get(id); session.status = 'expired'; intents.get(session.payment_intent).status = 'canceled'; return session; });
let loseResponse = false;
let verifyProviderLocks = false;
const create = jest.fn<any>(async (data: any, options: any) => {
  if (verifyProviderLocks) {
    // A separate DB connection must acquire the same invoice lock during Stripe I/O.
    let ids = data.metadata.invoiceId ? [data.metadata.invoiceId] : [];
    if (data.metadata.customerPaymentBatchId) {
      const [batch] = await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id, data.metadata.customerPaymentBatchId));
      ids = (batch.providerEvidence.allocations as Array<{ invoiceId: string }>).map(a => a.invoiceId);
    }
    await db.transaction(async tx => {
      for (const id of ids) {
        const result = await tx.execute(sql`select pg_try_advisory_xact_lock(hashtext(${'invoice-payment-context:' + data.metadata.organizationId + ':' + id})) as acquired`);
        expect(result.rows[0].acquired).toBe(true);
      }
    });
  }
  let intent = keys.get(options.idempotencyKey);
  if (!intent) {
    intent = { id: 'pi_test_' + randomUUID(), client_secret: 'test_secret', status: 'requires_payment_method', amount_received: 0, ...data };
    intents.set(intent.id, intent); keys.set(options.idempotencyKey, intent);
  }
  if (loseResponse) { loseResponse = false; throw new Error('Lost provider response'); }
  return intent;
});
const retrieve = jest.fn<any>(async (id: string) => { if (!intents.has(id)) throw new Error('Unknown intent'); return intents.get(id); });
const cancel = jest.fn<any>(async (id: string) => { const intent = intents.get(id); if (intent.status === 'succeeded') throw new Error('Already succeeded'); intent.status = 'canceled'; return intent; });
// Portal imports image services; native image processing is outside this payment test.
jest.unstable_mockModule('sharp', () => ({ default: () => { throw new Error('Unexpected image processing in payment test'); } }));
jest.unstable_mockModule('../lib/stripe', () => ({getStripeWebhookSecret:()=>{throw new Error('Unexpected webhook request');}, assertStripeServerConfig:()=>{throw new Error('Unexpected processor probe');},getStripeClient: () => ({ paymentIntents: { create, retrieve, cancel }, checkout: { sessions: { list: listSessions, expire: expireSession } } }) }));
let initiateGroupedStripePayment: typeof import('../services/groupedStripePaymentInitiation.service').initiateGroupedStripePayment;
beforeAll(async () => { ({ initiateGroupedStripePayment } = await import('../services/groupedStripePaymentInitiation.service')); });
let reserveStripePaymentAttempt: typeof import('../services/stripePaymentAttempt.service').reserveStripePaymentAttempt;
let recordStripePaymentAttemptIntent: typeof import('../services/stripePaymentAttempt.service').recordStripePaymentAttemptIntent;
beforeAll(async () => { ({ reserveStripePaymentAttempt, recordStripePaymentAttemptIntent } = await import('../services/stripePaymentAttempt.service')); });
let recoverStripeInvoiceClaims: typeof import('../services/stripeInvoicePaymentClaims.service').recoverStripeInvoiceClaims;
beforeAll(async () => { ({ recoverStripeInvoiceClaims } = await import('../services/stripeInvoicePaymentClaims.service')); });
let initiateFullBalanceStripePayment: typeof import('../services/billing/groupedStripePaymentOperations').initiateFullBalanceStripePayment;
let confirmGroupedStripePayment: typeof import('../services/billing/groupedStripePaymentOperations').confirmGroupedStripePayment;
let readGroupedStripePayment: typeof import('../services/billing/groupedStripePaymentOperations').readGroupedStripePayment;
beforeAll(async () => { ({ initiateFullBalanceStripePayment, confirmGroupedStripePayment, readGroupedStripePayment } = await import('../services/billing/groupedStripePaymentOperations')); });
let runtimeReady = true;
jest.unstable_mockModule('../services/stripeRuntimeConfig.service', () => ({
  prepareStripeRuntimeConfig: async () => { throw Error('Unexpected configuration lookup'); },
  resolveStripeRuntimeConfig: async () => runtimeReady
    ? { ok: true, data: { provider: 'stripe', mode: 'test', publishableKey: 'pk_test_fixture', connectedAccountId: 'acct_test', readyForPayments: true } }
    : { ok: false, code: 'STRIPE_UNAVAILABLE', error: 'Stripe unavailable' }
}));
let portal: typeof import('../services/portal.service');
let registerRoutes: typeof import('../routes/groupedStripePayments.routes').registerGroupedStripePaymentRoutes;
beforeAll(async () => {
  portal = await import('../services/portal.service');
  ({ registerGroupedStripePaymentRoutes: registerRoutes } = await import('../routes/groupedStripePayments.routes'));
});
let organizationId = '', userId = '', customerId = '';
beforeAll(async () => {
  const suffix = randomUUID();
  const [org] = await db.insert(organizations).values({ name: 'Payment initiation test', slug: 'payment-init-test-' + suffix }).returning(); organizationId = org.id;
  await db.insert(integrationConnections).values({ organizationId, provider: 'stripe', externalAccountId: 'acct_test', status: 'connected', mode: 'test' });
  const [user] = await db.insert(users).values({ email: 'payment-init-' + suffix + '@example.test', firstName: 'Test', lastName: 'User', role: 'admin' }).returning(); userId = user.id;
  const [customer] = await db.insert(customers).values({ organizationId, companyName: 'Synthetic Customer', email: 'synthetic-' + suffix + '@example.test' }).returning(); customerId = customer.id;
});
afterAll(async () => {
  if (organizationId) {
    await db.delete(paymentWebhookEvents).where(eq(paymentWebhookEvents.organizationId, organizationId));
    await db.delete(integrationConnections).where(eq(integrationConnections.organizationId, organizationId));
    await db.delete(payments).where(eq(payments.organizationId, organizationId));
    await db.delete(stripePaymentAttempts).where(eq(stripePaymentAttempts.organizationId, organizationId));
    await db.delete(customerPaymentBatches).where(eq(customerPaymentBatches.organizationId, organizationId));
    await db.delete(invoices).where(eq(invoices.organizationId, organizationId));
    await db.delete(orders).where(eq(orders.organizationId, organizationId));
    await db.delete(customers).where(eq(customers.organizationId, organizationId));
    await db.delete(organizations).where(eq(organizations.id, organizationId));
  }
  if (userId) await db.delete(users).where(eq(users.id, userId));
});
async function fixture() {
  const selected = await db.insert(invoices).values([1, 2].map(() => ({ organizationId, customerId, createdByUserId: userId, invoiceNumber: Math.floor(Math.random() * 1000000000), status: 'billed', customerReleasedAt: new Date(), subtotal: '100.00', tax: '0.00', total: '100.00', subtotalCents: 10000, taxCents: 0, totalCents: 10000, amountPaid: '0.00', balanceDue: '100.00' }))).returning();
  const invoiceIds = selected.map(row => row.id), allocations = invoiceIds.map(invoiceId => ({ invoiceId, amountCents: 10000 }));
  return { organizationId, customerId, actorUserId: userId, requestKey: randomUUID(), stripeAccountId: 'acct_test', invoiceIds, allocations, amountCents: 20000, currency: 'USD', providerEvidence: { portal: true, invoiceIds, allocations, expectedRemainingCents: Object.fromEntries(invoiceIds.map(id => [id, 10000])) } };
}
function single(input: Awaited<ReturnType<typeof fixture>>) {
  return { organizationId, invoiceId: input.invoiceIds[0], channel: 'staff' as const, amountCents: 10000, currency: 'USD', stripeAccountId: 'acct_test', createdByUserId: userId, expectedCustomerId: customerId, metadata: { invoiceNumber: 'fixture', importedQuickBooksInvoice: false, qbInvoiceId: null } };
}

test('portal residuals: native and GO persist the same session audit and validation activity',async()=>{
  const {sessions:browserSessions,auditLogs,userOrganizations,organizationAiSettings}=await import('@shared/schema');
  const {registerPortalRoutes}=await import('../routes/portal.routes');
  const {registerStaffPortalPreviewRoutes}=await import('../routes/staffPortalPreview.routes');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {bindPreviewLifecycle}=await import('../services/previewLifecycleAuthority');
  const {bindPreviewReads}=await import('../services/staffPreviewReadAuthority');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'}).onConflictDoNothing();
  const sid=randomUUID(), login={passport:{user:userId},untouched:'preserved'};
  await db.insert(browserSessions).values({sid,sess:login,expire:new Date(Date.now()+3600000)});
  const stored=async()=> (await db.select().from(browserSessions).where(eq(browserSessions.sid,sid)))[0].sess as any;
  const [customer]=await db.select().from(customers).where(eq(customers.id,customerId));
  const fields=async()=>{const session=await stored();return {organizationId,user:{id:userId,role:'admin'},orgRole:'admin',sessionID:sid,session,isAuthenticated:()=>true,sessionStore:{get:(_sid:string,cb:Function)=>stored().then(row=>cb(null,row),err=>cb(err))},staffPortalPreview:session.staffPortalPreview,portalCustomerId:customerId,portalCustomer:customer};};
  const auth:express.RequestHandler=async(req,_res,next)=>{Object.assign(req,await fields());next();};
  const app=express();app.use(express.json());registerPortalRoutes(app,{isAuthenticated:auth,tenantContext:auth,portalContext:auth});registerStaffPortalPreviewRoutes(app,{isAuthenticated:auth,tenantContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
  const bound=async()=>{const req=await fields() as any;return {organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff'],previewLifecycle:bindPreviewLifecycle(req),previewReads:bindPreviewReads(req)};};
  const plan=async(name:string,args:Record<string,unknown>)=>dispatchNativeGoFixture(app,gateway,await bound(),'portal.preview.'+name,args);
  for(const go of [false,true]){
    if(go){const p=await plan('start',{customerId});expect((await stored()).staffPortalPreview).toBeUndefined();await p.go().expect(200);await p.go().expect(200);}
    else await request(app).post('/api/portal/preview/start').send({customerId}).expect(200);
    expect((await stored()).staffPortalPreview).toMatchObject({customerId,organizationId,actorUserId:userId});
    expect((await request(app).get('/api/portal/preview/session').expect(200)).body.data.customerId).toBe(customerId);
    if(go){const p=await plan('end',{});await p.go().expect(200);await p.go().expect(200);}else await request(app).post('/api/portal/preview/end').expect(200);
    expect(await stored()).toEqual(login);
  }
  const audits=await db.select().from(auditLogs).where(eq(auditLogs.userId,userId));
  for(const action of ['STARTED','ENDED'])expect(audits.filter(r=>r.actionType===`STAFF_PORTAL_PREVIEW_${action}`)).toHaveLength(2);
  await request(app).post('/api/portal/preview/start').send({customerId:randomUUID()}).expect(403);
  await request(app).post('/api/portal/preview/start').send({customerId}).expect(200);
  for(const go of [false,true])for(const mode of ['attempt','legacy','batch']){
    const grouped=mode==='batch';
    await db.update(users).set({isPlatformDeveloper:true}).where(eq(users.id,userId));
    const f=await fixture(),invoiceId=f.invoiceIds[0];let recordId:string,intentId:string;
    if(grouped){const batch=await initiateGroupedStripePayment(f);recordId=batch.paymentBatchId;intentId=Array.from(intents.values()).find(pi=>pi.metadata.customerPaymentBatchId===recordId).id;}
    else if(mode==='legacy'){intentId='pi_test_'+randomUUID();const [legacy]=await db.insert(payments).values({organizationId,invoiceId,provider:'stripe',method:'credit_card',status:'pending',amount:'100.00',amountCents:10000,currency:'USD',stripePaymentIntentId:intentId,metadata:{customerId,stripeAccountId:'acct_test'}}).returning();recordId=legacy.id;}
    else {const {attempt}=await reserveStripePaymentAttempt({...single(f),channel:'portal',metadata:{customerId}});recordId=attempt.id;intentId='pi_test_'+randomUUID();await recordStripePaymentAttemptIntent({organizationId,attemptId:recordId,stripePaymentIntentId:intentId});}
    const activity=async()=>grouped?(await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id,recordId)))[0].providerEvidence.checkoutLastActivityAt:mode==='legacy'?(await db.select().from(payments).where(eq(payments.id,recordId)))[0].metadata?.checkoutLastActivityAt:(await db.select().from(stripePaymentAttempts).where(eq(stripePaymentAttempts.id,recordId)))[0].metadata.checkoutLastActivityAt;
    const before=await activity(), op=grouped?'grouped_validate':'payment_validate',path=grouped?'/api/portal/payments/stripe/validate':`/api/portal/invoices/${invoiceId}/payments/stripe/validate`;
    if(go){const p=await plan(op,{requestId:randomUUID(),recordId,customerId,currency:'USD',allocations:grouped?f.allocations:f.allocations.slice(0,1)});expect(await activity()).toBe(before);await p.go().expect(200);const saved=await activity();await p.go().expect(200);expect(await activity()).toBe(saved);}
    else await request(app).post(path).send({paymentIntentId:intentId}).expect(200);
    expect(await activity()).not.toBe(before);expect(await activity()).toEqual(expect.any(String));
    await db.update(users).set({isPlatformDeveloper:false}).where(eq(users.id,userId));
    const saved=await activity();await request(app).post(path).send({paymentIntentId:intentId}).expect(403);expect(await activity()).toBe(saved);
    const ledger=await db.select().from(payments).where(eq(payments.invoiceId,invoiceId));
    if(mode==='legacy')expect(ledger).toMatchObject([{id:recordId,status:'pending'}]);else expect(ledger).toHaveLength(0);
  }
  await db.delete(browserSessions).where(eq(browserSessions.sid,sid));
},120000);

test('reviewed grouped checkout gates processor work on persisted GO and reconciles one exact batch',async()=>{
  const {userOrganizations,organizationAiSettings}=await import('@shared/schema');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {staffOperationsFor}=await import('../operations');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'});
  const app=express();app.use(express.json());const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin'}});next();};
  registerRoutes(app,{isAuthenticated:auth,tenantContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
  const b=await fixture(),root='/api/invoices/customer-payment/stripe/';
  const {body:{data:p}}=await request(app).post(root+'prepare').send({invoiceIds:b.invoiceIds}).expect(200);
  const args={requestId:randomUUID(),customerId,amountCents:20000,currency:'USD',allocations:p.allocations};
  const calls=create.mock.calls.length;
  await request(app).post(root+'start-reviewed').send({...args,amountCents:1}).expect(409);
  await request(app).post(root+'start-reviewed').send(args).expect(200);
  const plan=await dispatchNativeGoFixture(app,gateway,actor,'payments.startGroupedCard',args);
  expect(create.mock.calls).toHaveLength(calls);await plan.go().expect(200);await plan.go().expect(200);expect(create.mock.calls).toHaveLength(calls+1);
  const {body:{data:[saved]}}=await request(app).post(root+'request-status').send({requestId:args.requestId}).expect(200);
  expect(saved.state).toBe('succeeded');const paymentBatchId=saved.paymentBatchId;
  const status=await request(app).post(root+'batch-status').send({paymentBatchId}).expect(200);
  expect(status.body.data).toMatchObject({paymentBatchId,customerId,amountCents:20000,finalized:false});expect(JSON.stringify(status.body)).not.toMatch(/secret|acct_test|pi_test_/);
  const intent=Array.from(intents.values()).find(x=>x.metadata.customerPaymentBatchId===paymentBatchId);intent.status='succeeded';intent.amount_received=20000;
  const reconcile=await dispatchNativeGoFixture(app,gateway,actor,'payments.reconcileGroupedCard',{...args,requestId:randomUUID(),paymentBatchId});
  await reconcile.go().expect(200);await reconcile.go().expect(200);
  expect((await request(app).post(root+'batch-status').send({paymentBatchId})).body.data.finalized).toBe(true);
  const c=await fixture();const reserved=await initiateGroupedStripePayment(c);
  const release=await dispatchNativeGoFixture(app,gateway,actor,'payments.releaseUnpaidGroupedCard',{...args,requestId:randomUUID(),allocations:c.allocations,paymentBatchId:reserved.paymentBatchId});
  const count=cancel.mock.calls.length;await release.go().expect(200);await release.go().expect(200);expect(cancel.mock.calls.length).toBe(count+1);
  expect((await request(app).post(root+'batch-status').send({paymentBatchId:reserved.paymentBatchId})).body.data.status).toBe('canceled');

  const {registerInvoiceCardOperations}=await import('../operations/singleCardCheckout');registerInvoiceCardOperations(ops);
  const [invoiceId,epsInvoiceId]=c.invoiceIds;
  const one={requestId:randomUUID(),invoiceId,customerId,currency:'USD',amountCents:10000};
  await expect(ops.read('payments.invoiceCardStatus',{...actor,organizationRole:'member'},{invoiceId})).rejects.toMatchObject({status:404});
  const singlePlan=await dispatchNativeGoFixture(app,gateway,actor,'payments.startInvoiceCard',one);
  await singlePlan.go().expect(200);const oneStatus=await ops.read('payments.invoiceCardStatus',actor,{invoiceId}) as any;
  expect(oneStatus.requests[0].state).toBe('succeeded');const attemptId=oneStatus.attempts[0].attemptId;
  const pi=Array.from(intents.values()).find(x=>x.metadata.stripePaymentAttemptId===attemptId);pi.status='succeeded';pi.amount_received=10000;
  const settle=await dispatchNativeGoFixture(app,gateway,actor,'payments.reconcileInvoiceCard',{...one,requestId:randomUUID(),attemptId});await settle.go().expect(200);
  expect((await ops.read('payments.invoiceCardStatus',actor,{invoiceId}) as any).amountCents).toBe(0);
  await settle.go().expect(200);
  await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,userId));
  expect((await settle.go()).status).not.toBe(200);
  await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,userId));

  const {registerPaymentProviderRoutes}=await import('../routes/paymentProvider.routes');registerPaymentProviderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth});
  const {EpsGatewayClient,normalizeEpsResponse}=await import('../services/payments/epsGatewayClient');
  const fake=jest.spyOn(EpsGatewayClient.prototype,'getHostedPtk').mockResolvedValue({...normalizeEpsResponse({}),ptk:'fake-browser-only',pending:true});
  const {encryptAiSecret}=await import('../services/ai/aiSecretsEncryption');process.env.AI_SETTINGS_ENCRYPTION_KEY='synthetic-eps-test-only';
  const {organizationPaymentSettings}=await import('@shared/schema');await db.insert(organizationPaymentSettings).values({organizationId,provider:'eps',epsEnabled:true,epsMode:'test',epsTestAccountNumber:'synthetic',epsTestEncryptedApiKey:encryptAiSecret('fake-eps-key').encrypted,epsSupportedModes:['hosted_cnp']});
  const eps={requestId:randomUUID(),invoiceId:epsInvoiceId,customerId,contactId:null,currency:'USD',remainingCents:10000,amountCents:10000};
  const settingsPath='/api/payment-settings/eps-merchant-currency';const initial=await request(app).get(settingsPath).expect(200);
  expect(initial.body.test.currency).toBeNull();const mapping={mode:'test',source:'processor_statement',currency:'USD',snapshot:initial.body.test.snapshot,confirmed:true};
  await expect(ops.preview('payments.applyMerchantCurrencyEvidence',actor,mapping)).rejects.toThrow();
  const stagedMapping=await request(app).post(settingsPath+'/stage').send(mapping).expect(200);const reviewedMapping=await ops.preview('payments.applyMerchantCurrencyEvidence',actor,stagedMapping.body);expect(reviewedMapping.preview.details).toMatchObject({currency:'USD',mode:'test'});
  const privUser=randomUUID(),ordinaryId=randomUUID();
  for(const [id,role] of [[privUser,'admin'],[ordinaryId,'user']] as const){await db.insert(users).values({id,role});await db.insert(userOrganizations).values({organizationId,userId:id,role:role==='admin'?'admin':'member'});}
  const other={...actor,userId:privUser}, ordinary={...actor,userId:ordinaryId,organizationRole:'member'};
  const ids=(await ops.discover(actor)).map(o=>o.id),hidden=(await ops.discover(ordinary)).map(o=>o.id);
  for(const id of ['payments.merchantCurrencyCapture','payments.hostedResultCapture']){expect(ids).toContain(id);expect(hidden).not.toContain(id);}
  expect((await request(app).post(settingsPath+'/stage').send(mapping).expect(200)).body).toEqual(stagedMapping.body);
  expect((await request(app).get(settingsPath).expect(200)).body.test.revision).toBe(0);
  const merchantHandoff=await ops.read('payments.merchantCurrencyCapture',actor,{mode:'test'});
  expect(merchantHandoff).toMatchObject({attestations:[stagedMapping.body],nextOperation:'payments.applyMerchantCurrencyEvidence'});
  expect((await request(app).get(settingsPath+'/capture?mode=test').expect(200)).body).toEqual(merchantHandoff);
  expect(await ops.read('payments.merchantCurrencyCapture',other,{mode:'test'})).toMatchObject({attestations:[]});
  await expect(ops.preview('payments.applyMerchantCurrencyEvidence',other,stagedMapping.body)).rejects.toMatchObject({status:404});
  await expect(ops.read('payments.merchantCurrencyCapture',actor,mapping)).rejects.toMatchObject({status:400});
  const verified=await request(app).post(settingsPath).send(stagedMapping.body).expect(200);expect(verified.body.test).toMatchObject({currency:'USD',revision:1});
  const again=await request(app).post(settingsPath+'/stage').send({...mapping,snapshot:verified.body.test.snapshot}).expect(200);
  const goMapping=await dispatchNativeGoFixture(app,gateway,actor,'payments.applyMerchantCurrencyEvidence',again.body);await goMapping.go().expect(200);expect((await request(app).get(settingsPath)).body.test.revision).toBe(2);
  await request(app).post(settingsPath).send(stagedMapping.body).expect(404);await request(app).post(settingsPath+'/stage').send(mapping).expect(409);
  await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,userId));expect((await request(app).get(settingsPath)).status).not.toBe(200);expect((await request(app).post(settingsPath).send(stagedMapping.body)).status).not.toBe(200);
  await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,userId));
  const ep=await dispatchNativeGoFixture(app,gateway,actor,'payments.startHostedEps',eps);expect(fake).not.toHaveBeenCalled();await ep.go().expect(200);await ep.go().expect(200);expect(fake).toHaveBeenCalledTimes(1);
  const state=await ops.read('payments.hostedEpsStatus',actor,{requestId:eps.requestId}) as any;
  expect(state[0].state).toBe('succeeded');const paymentId=state[0].paymentId;
  const evidence={paymentId,result:'approved',approvedAmountCents:9900,amountOverride:true,epsTransactionId:'fake-attest-id',authCode:'fake-auth-code',tokenLast4:'0192'};
  const stageResult=()=>request(app).post('/api/payments/eps/stage-attestation').send(evidence);
  const staged=await stageResult().expect(200);
  const att={attestationId:staged.body.data.attestationId};const attPlan=await dispatchNativeGoFixture(app,gateway,actor,'payments.applyHostedAttestation',att);
  expect((await stageResult().expect(200)).body).toEqual(staged.body);
  await expect(ops.read('payments.hostedResultCapture',actor,evidence)).rejects.toMatchObject({status:400});
  const hosted=await ops.read('payments.hostedResultCapture',actor,{paymentId});
  expect(hosted).toMatchObject({attestations:[att],browserPath:`/invoices/${epsInvoiceId}`});
  expect((await request(app).get('/api/payments/eps/result-capture').query({paymentId}).expect(200)).body).toEqual(hosted);
  expect(await ops.read('payments.hostedResultCapture',other,{paymentId})).toMatchObject({attestations:[]});
  await expect(ops.preview('payments.applyHostedAttestation',other,att)).rejects.toMatchObject({status:404});
  expect(await db.select({id:payments.id,status:payments.status,amount:payments.amountCents}).from(payments).where(eq(payments.invoiceId,epsInvoiceId))).toEqual([{id:paymentId,status:'pending',amount:10000}]);
  expect(JSON.stringify([staged.body,attPlan.plan,state])).not.toMatch(/fake-browser-only|fake-attest-id|fake-auth-code|0192/);
  await attPlan.go().expect(200);await attPlan.go().expect(200);const [paid]=await db.select().from(payments).where(eq(payments.id,paymentId));expect(paid).toMatchObject({amountCents:9900,status:'captured'});
  await stageResult().expect(409);await expect(ops.read('payments.hostedResultCapture',actor,{paymentId})).rejects.toMatchObject({status:409});
  fake.mockRestore();
});

test('EPS concurrent native and reviewed-service starts reserve once; changed merchant and void do not expose PTK or misallocate a receipt',async()=>{
  const {createHostedSession,prepareEpsCheckout,recordHostedResult}=await import('../services/payments/paymentProvider.service');
  const {EpsGatewayClient,normalizeEpsResponse}=await import('../services/payments/epsGatewayClient');
  const {encryptAiSecret}=await import('../services/ai/aiSecretsEncryption');const {organizationPaymentSettings}=await import('@shared/schema');
  process.env.AI_SETTINGS_ENCRYPTION_KEY='synthetic-eps-test-only';const config={provider:'eps' as const,epsEnabled:true,epsMode:'test' as const,epsTestAccountNumber:'mock-account',epsTestEncryptedApiKey:encryptAiSecret('fake').encrypted,epsSupportedModes:['hosted_cnp']};await db.insert(organizationPaymentSettings).values({organizationId,...config}).onConflictDoUpdate({target:organizationPaymentSettings.organizationId,set:config});
  const {invoiceIds:[invoiceId]}=await fixture(),input={organizationId,invoiceId,amountCents:10000,idempotencyKey:randomUUID()};
  const target=new URL(process.env.TEST_DATABASE_URL!);expect(target.hostname).toBe('127.0.0.1');const preflight=()=>spawnSync(process.execPath,['scripts/eps-cutover-preflight.mjs'],{encoding:'utf8',env:{...process.env,EPS_PREFLIGHT_DATABASE_URL:target.href}}).status;
  expect(preflight()).toBe(2);
  const {merchantCurrencySettings,verifiedHostedMerchantCurrency}=await import('../services/payments/epsMerchantCurrency');const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  await expect(createHostedSession(input)).rejects.toMatchObject({code:'EPS_MERCHANT_CURRENCY_UNVERIFIED'});
  const before=await merchantCurrencySettings(actor);const eur=await merchantCurrencySettings(actor,{mode:'test',source:'processor_confirmation',currency:'EUR',confirmed:true,snapshot:before.test!.snapshot});
  await expect(createHostedSession(input)).rejects.toMatchObject({code:'EPS_MERCHANT_CURRENCY_UNVERIFIED'});
  expect(await verifiedHostedMerchantCurrency(randomUUID(),'mock-account','test')).toBeNull();expect(await verifiedHostedMerchantCurrency(organizationId,'mock-account','live')).toBeNull();
  await merchantCurrencySettings(actor,{mode:'test',source:'merchant_portal',currency:'USD',confirmed:true,snapshot:eur.test!.snapshot});
  expect(preflight()).toBe(0);
  const expected=await prepareEpsCheckout(organizationId,invoiceId,10000);
  let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(r=>enter=r),gate=new Promise<void>(r=>release=r);
  const fake=jest.spyOn(EpsGatewayClient.prototype,'getHostedPtk').mockImplementation(async()=>{enter();await gate;return {...normalizeEpsResponse({}),ptk:'synthetic-ptk',pending:true};});
  try{const first=createHostedSession({...input,expected});await entered;
    await expect(createHostedSession({...input,idempotencyKey:randomUUID()})).rejects.toMatchObject({code:'EPS_SESSION_REVIEW'});release();const started=await first;
    expect((await createHostedSession(input)).reused).toBe(true);expect(fake).toHaveBeenCalledTimes(1);
    await db.update(organizationPaymentSettings).set({epsTestAccountNumber:'different-merchant'}).where(eq(organizationPaymentSettings.organizationId,organizationId));
    await expect(createHostedSession(input)).rejects.toMatchObject({code:'EPS_MERCHANT_CURRENCY_UNVERIFIED'});
    const {rows:[coverage]}=await db.execute(sql`select * from eps_currency_rollout_coverage`);expect(Number(coverage.active_missing)).toBeGreaterThanOrEqual(1);
    await db.update(invoices).set({status:'void'}).where(eq(invoices.id,invoiceId));
    const evidence={organizationId,paymentId:String(started.payment!.id),result:'approved' as const,approvedAmountCents:10000,authCode:'fake-auth',epsTransactionId:'synthetic-receipt',tokenLast4:'0123'};
    await expect(db.transaction(async tx=>{await recordHostedResult(evidence,tx);throw new Error('forced rollback');})).rejects.toThrow('forced rollback');
    expect((await db.select().from(payments).where(eq(payments.id,evidence.paymentId)))[0].providerTransactionId).toBeNull();
    expect((await recordHostedResult(evidence)).payment).toMatchObject({status:'pending',epsHostedPaymentUrl:null,epsApprovedAmountCents:10000,metadata:{reconciliationRequired:true}});
    await expect(recordHostedResult(evidence)).rejects.toMatchObject({code:'EPS_RECEIPT_HELD'});
    expect((await db.select().from(invoices).where(eq(invoices.id,invoiceId)))[0].status).toBe('void');
  }finally{release();fake.mockRestore();}
});
test('staff-preview POST and persisted GO share single/grouped accounting decisions, not just route declarations',async()=>{
  const {registerPortalRoutes}=await import('../routes/portal.routes');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {buildStaffPortalPreviewSession}=await import('../services/staffPortalPreviewService');
  const {bindPreviewReads}=await import('../services/staffPreviewReadAuthority');
  const {staffOperationsFor}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  const {userOrganizations,organizationAiSettings}=await import('@shared/schema');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'}).onConflictDoNothing();
  await db.update(users).set({isPlatformDeveloper:true}).where(eq(users.id,userId));
  const [customer]=await db.select().from(customers).where(eq(customers.id,customerId));
  const session={staffPortalPreview:buildStaffPortalPreviewSession({actorUserId:userId,organizationId,customerId,customerName:'Fixture'}),passport:{user:userId}};
  const fields={organizationId,orgRole:'admin',actorOrgRole:'admin',user:{id:userId,role:'admin'},sessionID:randomUUID(),session,sessionStore:{get:(_id:string,cb:Function)=>cb(null,session)},portalCustomer:customer,portalCustomerId:customerId};
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff'],previewReads:bindPreviewReads(fields as any)};
  const app=express();app.use(express.json());const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,fields,{staffPortalPreview:session.staffPortalPreview});next();};
  registerPortalRoutes(app,{isAuthenticated:auth,tenantContext:auth,portalContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  for(const viaGo of [false,true]) for(const mode of ['single','grouped','release'] as const){
    const f=await fixture(), invoiceId=f.invoiceIds[0];
    let recordId:string,pi:any;
    if(mode==='single'){
      const {attempt}=await reserveStripePaymentAttempt({...single(f),channel:'portal',metadata:{customerId}});recordId=attempt.id;
      pi=await create({amount:10000,currency:'eur',metadata:{organizationId,customerId,invoiceId,stripePaymentAttemptId:recordId,stripeAccountId:'acct_test'}},{idempotencyKey:attempt.idempotencyKey});
      await recordStripePaymentAttemptIntent({organizationId,attemptId:recordId,stripePaymentIntentId:pi.id});
    }else {const b=await initiateGroupedStripePayment(f);recordId=b.paymentBatchId;pi=Array.from(intents.values()).find(p=>p.metadata.customerPaymentBatchId===recordId);}
    if(mode!=='release'){pi.status='succeeded';pi.amount_received=9765;}
    const op=mode==='single'?'payment_confirm':mode==='release'?'grouped_recover':'grouped_confirm';
    if(viaGo){
      const args={requestId:randomUUID(),recordId,customerId,currency:'USD',allocations:mode==='single'?f.allocations.slice(0,1):f.allocations};
      const plan=await dispatchNativeGoFixture(app,gateway,actor,'portal.preview.'+op,args);await plan.go().expect(200);
      const {rows:[saved]}=await db.execute(sql`select state,result from product_planning_provider_submissions where organization_id=${organizationId} and actor_user_id=${userId} and input->>'requestId'=${args.requestId}`);
      expect(saved).toMatchObject({state:'succeeded',result:{recordId,...(mode!=='release'&&{allocation:'held'})}});
    }else {
      const url=mode==='single'?`/api/portal/invoices/${invoiceId}/payments/stripe/confirm`:`/api/portal/payments/stripe/${mode==='release'?'recover':'confirm'}`;
      const body=mode==='release'?{invoiceIds:f.invoiceIds}:{paymentIntentId:pi.id};
      const response=await request(app).post(url).send(body).expect(200);
      expect(response.body.data).toMatchObject(mode==='single'?{allocation:'held'}:mode==='release'?{recovered:1}:{finalized:false,reconciliationRequired:true});
    }
    const [inv]=await db.select().from(invoices).where(eq(invoices.id,invoiceId));expect(inv.balanceDue).toBe('100.00');
    if(mode==='single'){
      const [held]=await db.select().from(payments).where(eq(payments.stripePaymentIntentId,pi.id));expect(held).toMatchObject({status:'pending',metadata:{receivedAmountCents:9765,receivedCurrency:'EUR',reconciliationRequired:true}});
    }else {
      const [batch]=await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id,recordId));
      expect(batch).toMatchObject(mode==='release'?{status:'canceled'}:{status:'pending',providerEvidence:{stripeSuccessMismatch:{amountCents:9765},reconciliationRequired:true}});
      expect(await db.select().from(payments).where(eq(payments.customerPaymentBatchId,recordId))).toHaveLength(0);
    }
  }
  for(const viaGo of [false,true]) for(const status of ['posted','requires_action','unknown'] as const){
    const f=await fixture(),b=await initiateGroupedStripePayment(f),pi=Array.from(intents.values()).find(p=>p.metadata.customerPaymentBatchId===b.paymentBatchId);
    if(status==='unknown') intents.delete(pi.id); else {pi.status=status==='posted'?'succeeded':status;pi.amount_received=status==='posted'?f.amountCents:0;}
    if(viaGo){
      const args={requestId:randomUUID(),recordId:b.paymentBatchId,customerId,currency:'USD',allocations:f.allocations};
      const plan=await dispatchNativeGoFixture(app,gateway,actor,'portal.preview.grouped_confirm',args);await plan.go().expect(200);
      const {rows:[saved]}=await db.execute(sql`select state,result from product_planning_provider_submissions where actor_user_id=${userId} and organization_id=${organizationId} and input->>'requestId'=${args.requestId}`);
      expect(saved).toMatchObject(status==='unknown'?{state:'uncertain',result:null}:{state:'succeeded',result:{allocation:status==='posted'?'posted':'not_posted'}});
    }else {
      const response=await request(app).post('/api/portal/payments/stripe/confirm').send({paymentIntentId:pi.id});
      if(status==='posted')expect(response.body.data).toMatchObject({finalized:true});else expect(response.body.success).toBe(false);
    }
    const children=await db.select().from(payments).where(eq(payments.customerPaymentBatchId,b.paymentBatchId));expect(children.length).toBe(status==='posted'?2:0);
  }
  for(const viaGo of [false,true]) for(const status of ['requires_payment_method','unknown'] as const){
    const f=await fixture(),invoiceId=f.invoiceIds[0];
    const {attempt}=await reserveStripePaymentAttempt({...single(f),channel:'portal',metadata:{customerId}});
    const pi=await create({amount:10000,currency:'usd',metadata:{organizationId,customerId,invoiceId,stripePaymentAttemptId:attempt.id,stripeAccountId:'acct_test'}},{idempotencyKey:attempt.idempotencyKey});
    await recordStripePaymentAttemptIntent({organizationId,attemptId:attempt.id,stripePaymentIntentId:pi.id});if(status==='unknown')intents.delete(pi.id);
    if(viaGo){
      const args={requestId:randomUUID(),recordId:attempt.id,customerId,currency:'USD',allocations:f.allocations.slice(0,1)};
      const plan=await dispatchNativeGoFixture(app,gateway,actor,'portal.preview.payment_confirm',args);await plan.go().expect(200);
      const {rows:[saved]}=await db.execute(sql`select state,result from product_planning_provider_submissions where organization_id=${organizationId} and actor_user_id=${userId} and input->>'requestId'=${args.requestId}`);
      expect(saved).toMatchObject(status==='unknown'?{state:'uncertain',result:null}:{state:'succeeded',result:{allocation:'not_posted',paymentStatus:status}});
    }else {
      const res=await request(app).post(`/api/portal/invoices/${invoiceId}/payments/stripe/confirm`).send({paymentIntentId:pi.id});
      if(status==='unknown')expect(res.body.success).toBe(false);else expect(res.body.data).toMatchObject({allocation:'not_posted',paymentStatus:status});
    }
    expect(await db.select().from(payments).where(eq(payments.stripePaymentIntentId,pi.id))).toHaveLength(0);
  }
  await db.update(users).set({isPlatformDeveloper:false}).where(eq(users.id,userId));
  const calls=retrieve.mock.calls.length;
  await request(app).post('/api/portal/payments/stripe/confirm').send({paymentIntentId:'untrusted'}).expect(403);
  expect(retrieve.mock.calls.length).toBe(calls);
},120000);

test('concurrent same grouped operation creates one intent and replays the durable batch', async () => {
  const input = await fixture(), before = keys.size;
  const results = await Promise.allSettled([initiateGroupedStripePayment(input), initiateGroupedStripePayment(input)]);
  expect(results.filter(r => r.status === 'fulfilled').length).toBeGreaterThanOrEqual(1);
  const first = (results.find(r => r.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
  const replay = await initiateGroupedStripePayment(input);
  expect(replay.paymentBatchId).toBe(first.paymentBatchId); expect(keys.size - before).toBe(1);
  expect((await initiateGroupedStripePayment({ ...input, requestKey: randomUUID() })).paymentBatchId).toBe(first.paymentBatchId);
});

test.each(['void','transferred','reduced','other tender','currency','legacy without payer'])('confirmed single Stripe receipt is held without posting after %s and replay does not allocate',async(reason)=>{
  const f=await fixture(),invoiceId=f.invoiceIds[0],pi='pi_fixture_'+randomUUID();
  if(reason==='legacy without payer')await db.insert(payments).values({organizationId,invoiceId,amount:'100.00',amountCents:10000,currency:'USD',method:'credit_card',provider:'stripe',status:'pending',stripePaymentIntentId:pi,metadata:{stripeAccountId:'acct_test'}});
  else {const {attempt}=await reserveStripePaymentAttempt({...single(f),expectedCustomerId:customerId,metadata:{customerId}});await recordStripePaymentAttemptIntent({organizationId,attemptId:attempt.id,stripePaymentIntentId:pi});}
  if(reason==='void')await db.update(invoices).set({status:'void'}).where(eq(invoices.id,invoiceId));
  if(reason==='transferred'){const [other]=await db.insert(customers).values({organizationId,companyName:'Other fixture payer'}).returning();await db.update(invoices).set({customerId:other.id}).where(eq(invoices.id,invoiceId));}
  if(reason==='currency')await db.update(invoices).set({currency:'EUR'}).where(eq(invoices.id,invoiceId));
  if(reason==='reduced')await db.update(invoices).set({totalCents:5000}).where(eq(invoices.id,invoiceId));
  if(reason==='other tender')await db.insert(payments).values({organizationId,invoiceId,amount:'10.00',amountCents:1000,currency:'USD',method:'cash',provider:'manual',status:'succeeded'});
  const {captureAndApply}=await import('../services/stripePaymentReconciliationService');
  const event={organizationId,invoiceId,eventId:randomUUID(),paymentIntentId:pi,type:'payment_intent.succeeded',stripeAccountId:'acct_test',amountCents:10000,currency:'USD'};
  for(const result of await Promise.all([captureAndApply(event),captureAndApply({...event,eventId:randomUUID()})]))expect(result.reconciliationRequired).toBe(true);
  expect((await captureAndApply(event))).toMatchObject({processed:true,alreadyProcessed:true,reconciliationRequired:true});
  const rows=await db.select().from(payments).where(eq(payments.stripePaymentIntentId,pi));expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({status:'pending',syncStatus:'skipped',paidAt:null,succeededAt:null,metadata:{reconciliationRequired:true,receivedAmountCents:10000}});
  const {invoiceCardSource}=await import('../operations/singleCardCheckout');expect((await invoiceCardSource({organizationId},invoiceId)).details.amountCents).toBe(reason==='other tender'?9000:reason==='reduced'?5000:10000);
});
test('single first blocks grouped; grouped first blocks single; compatible single replay is stable', async () => {
  const a = await fixture();
  const first = await reserveStripePaymentAttempt(single(a));
  expect((await reserveStripePaymentAttempt(single(a))).attempt.id).toBe(first.attempt.id);
  await expect(reserveStripePaymentAttempt({ ...single(a), channel: 'portal' })).rejects.toThrow('different Stripe checkout');
  await expect(initiateGroupedStripePayment(a)).rejects.toThrow('Another Stripe payment is unresolved');
  const b = await fixture(); await initiateGroupedStripePayment(b);
  await expect(reserveStripePaymentAttempt(single(b))).rejects.toThrow('Another Stripe payment is unresolved');
});

test('two distinct successful tenders concurrently received on one legacy invoice allocate only once',async()=>{
  const {invoiceIds:[invoiceId]}=await fixture();const {captureAndApply}=await import('../services/stripePaymentReconciliationService');
  const ids=[randomUUID(),randomUUID()];for(const pi of ids)await db.insert(payments).values({organizationId,invoiceId,amount:'100.00',amountCents:10000,currency:'USD',method:'credit_card',provider:'stripe',status:'pending',stripePaymentIntentId:pi,metadata:{customerId,stripeAccountId:'acct_test'}});
  const events=ids.map(paymentIntentId=>({organizationId,invoiceId,paymentIntentId,eventId:randomUUID(),type:'payment_intent.succeeded',amountCents:10000,currency:'USD',stripeAccountId:'acct_test'}));
  const results=await Promise.all(events.map(e=>captureAndApply(e)));expect(results.filter(r=>r.reconciliationRequired)).toHaveLength(1);
  const rows=await db.select().from(payments).where(eq(payments.invoiceId,invoiceId));expect(rows.map(p=>p.status).sort()).toEqual(['pending','succeeded']);expect(rows.filter(p=>p.metadata?.reconciliationRequired)).toHaveLength(1);
});

test('original single HTTP branch resumes a legacy decline privately, blocks demotion and reports a held receipt',async()=>{
  const {StaffOperationRegistry,attendedPaymentDecision}=await import('../operations');const {registerInvoiceCardOperations,invoiceBrowserStart}=await import('../operations/singleCardCheckout');const {z}=await import('zod');
  const isolated=new StaffOperationRegistry();registerInvoiceCardOperations(isolated);
  const bypass=attendedPaymentDecision(invoiceBrowserStart.path,z.object({}).passthrough(),async(_a,_input,_req,res)=>res.json({clientSecret:'bypass-without-row-policy'}));
  expect(()=>isolated.bindAttendedPost(bypass)).toThrow();expect(isolated.coverage().flatMap(x=>x.transports).some(t=>t.path===invoiceBrowserStart.path)).toBe(false);
  const f=await fixture(),invoiceId=f.invoiceIds[0],path=`/api/invoices/${invoiceId}/payments/stripe/`;
  const {userOrganizations}=await import('@shared/schema');await db.insert(userOrganizations).values({organizationId,userId,role:'admin'}).onConflictDoNothing();
  const {registerMvpInvoicingRoutes}=await import('../routes/mvpInvoicing.routes');const app=express();app.use(express.json());
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin'}});next();};await registerMvpInvoicingRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const pi=await create({amount:10000,currency:'usd',metadata:{organizationId,invoiceId,customerId}},{idempotencyKey:randomUUID()});pi.client_secret='legacy_secret_fixture';pi.last_payment_error={code:'card_declined'};
  await db.insert(payments).values({organizationId,invoiceId,amount:'100.00',amountCents:10000,currency:'USD',method:'credit_card',provider:'stripe',status:'pending',stripePaymentIntentId:pi.id,metadata:{customerId,stripeAccountId:'acct_test',checkoutLastActivityAt:new Date().toISOString()}});
  const input={review:{customerId,currency:'USD',amountCents:10000},checkoutKey:randomUUID()};const count=create.mock.calls.length;
  const resumed=await request(app).post(path+'create-intent').send(input).expect(200);expect(resumed.body.data.clientSecret).toBe(pi.client_secret);expect(create.mock.calls.length).toBe(count);
  await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,userId));expect((await request(app).post(path+'create-intent').send(input)).status).not.toBe(200);
  await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,userId));await db.update(invoices).set({totalCents:9000}).where(eq(invoices.id,invoiceId));pi.status='succeeded';pi.amount_received=10000;
  const held=await request(app).post(path+'confirm').send({paymentIntentId:pi.id}).expect(409);expect(held.body.code).toBe('PAYMENT_RECEIVED_NOT_ALLOCATED');expect(JSON.stringify(held.body)).not.toContain(pi.client_secret);
  expect((await db.select().from(payments).where(eq(payments.stripePaymentIntentId,pi.id)))[0].metadata?.reconciliationRequired).toBe(true);
});

test('staff validation: original HTTP and persisted GO renew only the exact authorized claim',async()=>{
  const {userOrganizations,organizationAiSettings}=await import('@shared/schema');
  const {registerMvpInvoicingRoutes}=await import('../routes/mvpInvoicing.routes');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const {staffOperationsFor}=await import('../operations');
  const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'}).onConflictDoNothing();
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'}).onConflictDoNothing();
  const app=express();app.use(express.json());
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin'}});next();};
  await registerMvpInvoicingRoutes(app,{isAuthenticated:auth,tenantContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
  for(const kind of ['batch','attempt','payment'] as const){
    const f=await fixture(),invoiceId=f.invoiceIds[0];let claimId:string,paymentIntentId='pi_test_'+randomUUID();
    if(kind==='batch'){
      const created=await initiateFullBalanceStripePayment({...f,expectedRemainingCents:f.providerEvidence.expectedRemainingCents});claimId=created.paymentBatchId;
      paymentIntentId=Array.from(intents.values()).find(x=>x.metadata.customerPaymentBatchId===claimId).id;
    }else if(kind==='attempt'){
      const {attempt}=await reserveStripePaymentAttempt({...single(f),expectedInvoiceVersion:1});claimId=attempt.id;
      await recordStripePaymentAttemptIntent({organizationId,attemptId:claimId,stripePaymentIntentId:paymentIntentId});
    }else{
      const [row]=await db.insert(payments).values({organizationId,invoiceId,amount:'100.00',amountCents:10000,currency:'USD',method:'credit_card',provider:'stripe',status:'pending',stripePaymentIntentId:paymentIntentId,metadata:{customerId,stripeAccountId:'acct_test',invoiceVersion:1}}).returning();claimId=row.id;
    }
    const activity=async()=>kind==='batch'?(await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id,claimId)))[0].providerEvidence.checkoutLastActivityAt:kind==='attempt'?(await db.select().from(stripePaymentAttempts).where(eq(stripePaymentAttempts.id,claimId)))[0].metadata.checkoutLastActivityAt:(await db.select().from(payments).where(eq(payments.id,claimId)))[0].metadata?.checkoutLastActivityAt;
    const path=kind==='batch'?'/api/invoices/customer-payment/stripe/validate':`/api/invoices/${invoiceId}/payments/stripe/validate`;
    const op=kind==='batch'?'payments.validateGroupedCard':'payments.validateInvoiceCard',input=kind==='batch'?{paymentBatchId:claimId}:{invoiceId,claimKind:kind,claimId};
    const before=await activity();const post=()=>request(app).post(path).send({paymentIntentId});
    expect((await post().expect(200)).body.data).toEqual({eligible:true});const native=await activity();expect(native).not.toEqual(before);
    const plan=await dispatchNativeGoFixture(app,gateway,actor,op,input);expect(await activity()).toEqual(native);expect(JSON.stringify(plan.plan)).not.toMatch(/acct_test|pi_test_|test_secret/);
    await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,userId));
    expect((await post()).status).not.toBe(200);expect((await plan.go()).status).not.toBe(200);expect(await activity()).toEqual(native);
    await db.update(userOrganizations).set({isActive:true}).where(eq(userOrganizations.userId,userId));
    await plan.go().expect(200);const saved=await activity();expect(saved).not.toEqual(native);await plan.go().expect(200);expect(await activity()).toEqual(saved);
    const stale=await dispatchNativeGoFixture(app,gateway,actor,op,input);
    await db.update(invoices).set({invoiceVersion:2}).where(eq(invoices.id,invoiceId));
    await stale.go().expect(409);await post().expect(409);await plan.go().expect(409);expect(await activity()).toEqual(saved);
    await db.update(invoices).set({invoiceVersion:1}).where(eq(invoices.id,invoiceId));
    const replaced=await dispatchNativeGoFixture(app,gateway,actor,op,input);
    const table=kind==='batch'?customerPaymentBatches:kind==='attempt'?stripePaymentAttempts:payments;
    await db.update(table).set({stripePaymentIntentId:'pi_test_'+randomUUID()}).where(eq(table.id,claimId));
    await replaced.go().expect(409);await plan.go().expect(409);await post().expect(kind==='batch'?404:409);expect(await activity()).toEqual(saved);
  }
},120000);

test('selection recovery: native and persisted GO bind mixed exact claims, reject stale scope, journal partial outcomes without resend',async()=>{
  const {userOrganizations,organizationAiSettings}=await import('@shared/schema');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');const {staffOperationsFor}=await import('../operations');const {dispatchNativeGoFixture}=await import('./helpers/nativeGoFixture');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'}).onConflictDoNothing();await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'}).onConflictDoNothing();
  const app=express();app.use(express.json());const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:'admin',user:{id:userId,role:'admin'}});next();};
  registerRoutes(app,{isAuthenticated:auth,tenantContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});const op='payments.recoverStripeSelection',url='/api/invoices/customer-payment/stripe/recover';
  async function mixed(){const f=await fixture();const group=await initiateGroupedStripePayment(f),g=await fixture(),invoiceId=g.invoiceIds[0];
    const p=await create({amount:10000,currency:'usd',metadata:{organizationId,invoiceId,customerId}},{idempotencyKey:randomUUID()});await db.insert(payments).values({organizationId,invoiceId,amount:'100.00',amountCents:10000,currency:'USD',method:'credit_card',provider:'stripe',status:'pending',stripePaymentIntentId:p.id,metadata:{customerId,stripeAccountId:'acct_test'}});
    return {f,group,p,input:{invoiceIds:[...f.invoiceIds,invoiceId]}};}
  for(const channel of ['native','go']){const x=await mixed();x.p.status='succeeded';x.p.amount_received=10000;const before=cancel.mock.calls.length;
    const preview=await ops.preview(op,actor,x.input);expect(preview.preview.details.claims).toHaveLength(2);expect(JSON.stringify(preview)).not.toMatch(/acct_test|pi_test_|client_secret/);
    if(channel==='native'){const r=await request(app).post(url).send(x.input).expect(200);expect(r.body.data.recovered).toBe(2);expect(r.body.data.outcomes.map((v:{effect:string})=>v.effect).sort()).toEqual(['canceled','posted']);}else{const plan=await dispatchNativeGoFixture(app,gateway,actor,op,x.input);await plan.go().expect(200);await plan.go().expect(200);}
    expect(cancel.mock.calls.length).toBe(before+1);expect((await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id,x.group.paymentBatchId)))[0].status).toBe('canceled');expect((await db.select().from(payments).where(eq(payments.stripePaymentIntentId,x.p.id)))[0].status).toBe('succeeded');}
  const x=await mixed();const before=retrieve.mock.calls.length;const plan=await dispatchNativeGoFixture(app,gateway,actor,op,x.input);
  await db.update(userOrganizations).set({role:'member'}).where(eq(userOrganizations.userId,userId));expect((await plan.go()).status).not.toBe(200);await db.update(userOrganizations).set({role:'admin'}).where(eq(userOrganizations.userId,userId));
  const [b]=await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id,x.group.paymentBatchId));const allocations=x.f.allocations.map((a,j)=>({...a,amountCents:a.amountCents+(j===0?-1:1)}));await db.update(customerPaymentBatches).set({providerEvidence:{...b.providerEvidence,allocations}}).where(eq(customerPaymentBatches.id,b.id));expect((await plan.go()).status).not.toBe(200);
  await db.update(payments).set({metadata:{customerId:randomUUID(),stripeAccountId:'acct_test'}}).where(eq(payments.stripePaymentIntentId,x.p.id));await expect(ops.preview(op,actor,x.input)).rejects.toThrow();expect(retrieve.mock.calls.length).toBe(before);
  const part=await mixed(),p=await ops.preview(op,actor,part.input);const items=p.preview.details.claims as {id:string;kind:string}[];
  const second=items[1].kind==='batch'?Array.from(intents.values()).find(v=>v.metadata.customerPaymentBatchId===part.group.paymentBatchId):part.p;second.status='processing';const go=await dispatchNativeGoFixture(app,gateway,actor,op,part.input);await go.go().expect(200);
  const {rows:[journal]}=await db.execute(sql`select id,state,result from product_planning_provider_submissions where operation=${op} and organization_id=${organizationId} and input->'invoiceIds' @> ${JSON.stringify(part.input.invoiceIds)}::jsonb`);expect(journal.state).toBe('uncertain');expect(journal.result).toMatchObject({recovered:1,outcomes:[{state:'recovered'},{state:'uncertain'}]});const calls=retrieve.mock.calls.length;await go.go().expect(200);await request(app).post(url).send(part.input).expect(409);expect(retrieve.mock.calls.length).toBe(calls);
});
test('simultaneous single versus grouped has exactly one durable winner', async () => {
  const a = await fixture();
  const results = await Promise.allSettled([reserveStripePaymentAttempt(single(a)), initiateGroupedStripePayment(a)]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
});
test('staff and portal concurrent overlapping groups have one winner through the shared initiation', async () => {
  const a = await fixture(), before = keys.size;
  const results = await Promise.allSettled([initiateGroupedStripePayment(a), initiateFullBalanceStripePayment({ ...a, requestKey: randomUUID(), expectedRemainingCents: a.providerEvidence.expectedRemainingCents })]);
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(keys.size - before).toBe(1);
});
test('declined intent resumes the same checkout; explicit abandonment cancels before replacement', async () => {
  const a = await fixture(), first = await initiateGroupedStripePayment(a);
  const intent = Array.from(intents.values()).find(i => i.metadata.customerPaymentBatchId === first.paymentBatchId);
  intent.last_payment_error = { code: 'card_declined' };
  expect((await initiateGroupedStripePayment(a)).paymentBatchId).toBe(first.paymentBatchId);
  await recoverStripeInvoiceClaims({ organizationId, invoiceIds: a.invoiceIds, customerId, cancelUnfunded: true });
  expect(intent.status).toBe('canceled');
  const replacement = await initiateGroupedStripePayment({ ...a, requestKey: randomUUID() });
  expect(replacement.paymentBatchId).not.toBe(first.paymentBatchId);
});
test('provider canceled single is retired and releases grouped claim', async () => {
  const a = await fixture(), { attempt } = await reserveStripePaymentAttempt(single(a));
  const intent = await create({ amount: 10000, currency: 'usd', metadata: { organizationId, invoiceId: a.invoiceIds[0], stripePaymentAttemptId: attempt.id, stripeAccountId: 'acct_test' } }, { idempotencyKey: attempt.idempotencyKey });
  await recordStripePaymentAttemptIntent({ organizationId, attemptId: attempt.id, stripePaymentIntentId: intent.id });
  intent.status = 'canceled';
  await expect(initiateGroupedStripePayment(a)).resolves.toHaveProperty('clientSecret');
});
test('lost Stripe create response retries original batch and provider key', async () => {
  const a = await fixture(), before = keys.size; loseResponse = true;
  await expect(initiateGroupedStripePayment(a)).rejects.toThrow('Lost provider response');
  await initiateGroupedStripePayment(a); expect(keys.size - before).toBe(1);
});
test('staff completion uses shared finalizer and returns persisted invoice balances; repeat confirmation never charges', async () => {
  const a = await fixture(), before = keys.size;
  const result = await initiateFullBalanceStripePayment({ ...a, expectedRemainingCents: a.providerEvidence.expectedRemainingCents });
  const intent = Array.from(intents.values()).find(i => i.metadata.customerPaymentBatchId === result.paymentBatchId);
  intent.status = 'succeeded'; intent.amount_received = intent.amount;
  const access = { organizationId, paymentIntentId: intent.id, actorUserId: userId };
  const saved = await confirmGroupedStripePayment(access);
  expect(saved.finalized).toBe(true); expect(saved.allocations).toHaveLength(2);
  expect(saved.invoices.every(i => i.amountDueCents === 0)).toBe(true);
  expect((await confirmGroupedStripePayment(access)).allocations).toEqual(saved.allocations);
  await recoverStripeInvoiceClaims({ organizationId, invoiceIds: a.invoiceIds, cancelUnfunded: true });
  expect(intent.status).toBe('succeeded'); expect(keys.size - before).toBe(1);
  await expect(readGroupedStripePayment({ ...access, organizationId: randomUUID() })).rejects.toThrow('Payment not found');
});
test('staff rejects stale displayed balances and another customer without creating an intent', async () => {
  const a = await fixture(), before = keys.size;
  await expect(initiateFullBalanceStripePayment({ ...a, expectedRemainingCents: {} })).rejects.toThrow('balances changed');
  await expect(initiateGroupedStripePayment({ ...a, customerId: randomUUID() })).rejects.toThrow('billing context changed');
  expect(keys.size).toBe(before);
});
test('processing intent cannot be canceled to unlock another charge', async () => {
  const a = await fixture(), result = await initiateGroupedStripePayment(a);
  const intent = Array.from(intents.values()).find(i => i.metadata.customerPaymentBatchId === result.paymentBatchId); intent.status = 'processing';
  await expect(recoverStripeInvoiceClaims({ organizationId, invoiceIds: a.invoiceIds, cancelUnfunded: true })).rejects.toMatchObject({ code: 'STRIPE_PAYMENT_SUBMITTED' });
  await expect(reserveStripePaymentAttempt(single(a))).rejects.toThrow('Another Stripe payment is unresolved');
});

function portalRequest(a: Awaited<ReturnType<typeof fixture>>, body?: any) {
  return { organizationId, portalCustomerId: customerId, portalCustomer: { id: customerId, organizationId }, user: { id: userId },
    portalAccess: { organizationId, customerId, userId, status: 'ACTIVE', accessRole: 'BILLING' },
    body: body || { invoiceIds: a.invoiceIds, idempotencyKey: a.requestKey, expectedRemainingCents: a.providerEvidence.expectedRemainingCents } } as any;
}
function staffApp(role = 'admin', org = organizationId, authenticated = true) {
  const app = express(); app.use(express.json());
  registerRoutes(app, {
    isAuthenticated: (req: any, res, next) => { if (!authenticated) { res.sendStatus(401); return; } req.user = { id: userId, role: 'admin' }; next(); },
    tenantContext: (req: any, _res, next) => { req.organizationId = org; req.orgRole = role; next(); }
  });
  return app;
}
test('actual portal adapter and authorized staff HTTP entry use one canonical batch engine', async () => {
  const a = await fixture(), before = keys.size;
  const initiated = await portal.createPortalGroupedStripePaymentIntent(portalRequest(a));
  expect(initiated).toHaveProperty('paymentBatchId');
  const denied = await request(staffApp()).post('/api/invoices/customer-payment/stripe/create-intent').send({
    expectedCustomerId:customerId,expectedCurrency:'USD',invoiceIds: a.invoiceIds, idempotencyKey: randomUUID(), expectedRemainingCents: a.providerEvidence.expectedRemainingCents });
  expect(denied.status).toBe(409); expect(keys.size - before).toBe(1);
  const b = await fixture();
  const response = await request(staffApp()).post('/api/invoices/customer-payment/stripe/create-intent').send({
    organizationId: 'forged', actorUserId: 'forged',expectedCustomerId:customerId,expectedCurrency:'USD', invoiceIds: b.invoiceIds, idempotencyKey: b.requestKey, expectedRemainingCents: b.providerEvidence.expectedRemainingCents });
  expect(response.status).toBe(200);
  const intent = Array.from(intents.values()).find(i => i.metadata.customerPaymentBatchId === response.body.data.paymentBatchId);
  expect(intent.metadata.organizationId).toBe(organizationId);
  await expect(portal.createPortalGroupedStripePaymentIntent(portalRequest(b))).rejects.toThrow('Another Stripe payment is unresolved');
  intent.status = 'succeeded'; intent.amount_received = intent.amount;
  const confirmed = await request(staffApp()).post('/api/invoices/customer-payment/stripe/confirm').send({ paymentIntentId: intent.id });
  expect(confirmed.status).toBe(200); expect(confirmed.body.data.finalized).toBe(true);
  expect(confirmed.body.data.invoices.every((i: any) => i.amountDueCents === 0)).toBe(true);
});
test('staff HTTP enforces authentication, tenant role, configuration and invoice tenant scope', async () => {
  const a = await fixture(), body = { expectedCustomerId:customerId,expectedCurrency:'USD',invoiceIds: a.invoiceIds, idempotencyKey: a.requestKey, expectedRemainingCents: a.providerEvidence.expectedRemainingCents }, before = keys.size;
  for (const action of ['runtime-config', 'create-intent', 'validate', 'confirm', 'status', 'recover']) {
    expect((await request(staffApp('employee')).post('/api/invoices/customer-payment/stripe/' + action).send(body)).status).toBe(403);
    expect((await request(staffApp('admin', organizationId, false)).post('/api/invoices/customer-payment/stripe/' + action).send(body)).status).toBe(401);
  }
  const foreign = await request(staffApp('admin', randomUUID())).post('/api/invoices/customer-payment/stripe/create-intent').send(body);
  expect(foreign.status).not.toBe(200);
  runtimeReady = false;
  try { expect((await request(staffApp()).post('/api/invoices/customer-payment/stripe/create-intent').send(body)).status).toBe(409); }
  finally { runtimeReady = true; }
  expect(keys.size).toBe(before);
});

test('explicit recovery finds a lost grouped response by original key and cancels only that identity', async () => {
  const a = await fixture(), before = keys.size; loseResponse = true;
  await expect(initiateGroupedStripePayment(a)).rejects.toThrow('Lost provider response');
  const original = Array.from(keys.values()).at(-1);
  await recoverStripeInvoiceClaims({ organizationId, invoiceIds: a.invoiceIds, customerId, cancelUnfunded: true });
  expect(keys.size - before).toBe(1); expect(original.status).toBe('canceled');
  await expect(initiateGroupedStripePayment({ ...a, requestKey: randomUUID() })).resolves.toHaveProperty('clientSecret');
});
test('explicit recovery releases an abandoned single reservation using its original request', async () => {
  const a = await fixture(), before = keys.size;
  await reserveStripePaymentAttempt(single(a));
  await recoverStripeInvoiceClaims({ organizationId, invoiceIds: a.invoiceIds, cancelUnfunded: true });
  expect(keys.size - before).toBe(1); expect(Array.from(keys.values()).at(-1).status).toBe('canceled');
  await expect(initiateGroupedStripePayment(a)).resolves.toHaveProperty('clientSecret');
});

test('browser eligibility parity on PostgreSQL: void and zero balance refuse; paid label with an open balance reserves', async () => {
  const {userOrganizations}=await import('@shared/schema');
  const {existingTenantContext}=await import('../tenantContext');
  const {registerMvpInvoicingRoutes}=await import('../routes/mvpInvoicing.routes');
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin',isActive:true}).onConflictDoNothing();
  const app=express(); app.use(express.json());
  await registerMvpInvoicingRoutes(app,{isAuthenticated:(req:any,_res:any,next:any)=>{req.user={id:userId};next();},tenantContext:existingTenantContext});
  for (const [status,totalCents,reason] of [['void',10000,'Void invoices cannot accept payment.'],['billed',0,'Invoice is already paid.'],['paid',10000,null]] as const) {
    const f=await fixture();
    for(const [index,channel] of (['staff','portal'] as const).entries()) {
      const invoiceId=f.invoiceIds[index];
      await db.update(invoices).set({status,totalCents,balanceDue:(totalCents/100).toFixed(2)}).where(eq(invoices.id,invoiceId));
      const body={checkoutKey:randomUUID(),restartCheckout:false,review:{customerId,currency:'USD',amountCents:totalCents}};
      const count=create.mock.calls.length;
      if(channel==='staff') {
        const response=await request(app).post(`/api/invoices/${invoiceId}/payments/stripe/create-intent`).set('x-organization-id',organizationId).send(body).expect(reason?409:200);
        if(reason)expect(response.body.error).toBe('Review the current payer, amount and currency before opening checkout.');
        else expect(response.body.data.clientSecret).toBe('test_secret');
      } else {
        const result=portal.createPortalStripePaymentIntent(portalRequest(f,body),invoiceId);
        if(reason)await expect(result).rejects.toThrow(reason);
        else await expect(result).resolves.toMatchObject({clientSecret:'test_secret'});
      }
      const attempts=await db.select().from(stripePaymentAttempts).where(eq(stripePaymentAttempts.invoiceId,invoiceId));
      expect(attempts).toEqual(reason?[]:[expect.objectContaining({channel,status:'pending',amountCents:totalCents})]);
      expect(create.mock.calls.length-count).toBe(reason?0:1);
      expect(await db.select().from(payments).where(eq(payments.invoiceId,invoiceId))).toEqual([]);
    }
  }
});

test('portal single checkout replays one intent and blocks grouped entry', async () => {
  const a = await fixture(), before = keys.size, req = portalRequest(a);
  const first = await portal.createPortalStripePaymentIntent(req, a.invoiceIds[0]);
  expect(first).toHaveProperty('clientSecret');
  const second = await portal.createPortalStripePaymentIntent(req, a.invoiceIds[0]);
  expect(second?.paymentAttemptId).toBe(first?.paymentAttemptId);
  expect(keys.size - before).toBe(1);
  await expect(portal.createPortalGroupedStripePaymentIntent(req)).rejects.toThrow('Another Stripe payment is unresolved');
});
test('staff single preserves approved imported A/R while grouped checkout remains excluded', async () => {
  const a = await fixture(), invoiceId = a.invoiceIds[0];
  await db.update(invoices).set({ importSource: 'quickbooks', qbInvoiceId: 'qb_fixture', historicalArState: 'historical_open_ar_reconciled',
    historicalArSourceBalanceCents: 6000, historicalArApprovedAt: new Date(), historicalArApprovedByUserId: userId,
    historicalArApprovalEvidence: { sourceInvoiceId: 'qb_fixture', customerId, sourceStatus: 'open', sourceDate: '2026-10-01',
      paymentEvidence: 'synthetic approval', originalCents: 10000, remainingCents: 6000 },
  }).where(eq(invoices.id, invoiceId));
  await expect(reserveStripePaymentAttempt({ ...single(a), amountCents: 6000 })).resolves.toHaveProperty('attempt');
  await expect(initiateFullBalanceStripePayment({ ...a, expectedRemainingCents: a.providerEvidence.expectedRemainingCents })).rejects.toThrow('separately approved reconciliation');
});

test('provider initiation runs after invoice claim locks have been released', async () => {
  const a = await fixture(); verifyProviderLocks = true;
  try { await initiateGroupedStripePayment(a); } finally { verifyProviderLocks = false; }
});

test('duplicate webhook observations and browser confirmation allocate the same grouped payment once', async () => {
  const a = await fixture(), result = await initiateGroupedStripePayment(a);
  const intent = Array.from(intents.values()).find(i => i.metadata.customerPaymentBatchId === result.paymentBatchId);
  intent.status = 'succeeded'; intent.amount_received = intent.amount;
  const { captureAndApply } = await import('../services/stripePaymentReconciliationService');
  const observation = { eventId: 'evt_test_' + randomUUID(), type: 'payment_intent.succeeded', organizationId,
    paymentIntentId: intent.id, stripeAccountId: 'acct_test', amountCents: intent.amount, currency: 'USD', occurredAt: new Date() };
  const results = await Promise.all([captureAndApply(observation), captureAndApply(observation),
    confirmGroupedStripePayment({ organizationId, paymentIntentId: intent.id, actorUserId: userId })]);
  expect(results[0].processed).toBe(true); expect(results[1].processed).toBe(true);
  const saved = await readGroupedStripePayment({ organizationId, paymentIntentId: intent.id });
  expect(saved.finalized).toBe(true); expect(saved.allocations).toHaveLength(2);
  expect(saved.invoices.every(i => i.amountDueCents === 0)).toBe(true);
});

test('ordinary native Orders with null Redo provenance use existing grouped initiation and finalization exactly once',async()=>{
 const a=await fixture(),before=keys.size;
 for(const invoiceId of a.invoiceIds){const [order]=await db.insert(orders).values({organizationId,customerId,createdByUserId:userId,orderNumber:'SYNTHETIC-'+randomUUID()}).returning();expect(order.redoRootOrderId).toBeNull();await db.update(invoices).set({orderId:order.id}).where(eq(invoices.id,invoiceId));}
 const result=await initiateFullBalanceStripePayment({...a,expectedRemainingCents:a.providerEvidence.expectedRemainingCents});const intent=Array.from(intents.values()).find(i=>i.metadata.customerPaymentBatchId===result.paymentBatchId);expect(intent.amount).toBe(20000);expect(keys.size-before).toBe(1);
 intent.status='succeeded';intent.amount_received=intent.amount;
 const access={organizationId,paymentIntentId:intent.id,actorUserId:userId};const saved=await confirmGroupedStripePayment(access);expect(saved.finalized).toBe(true);expect(saved.allocations).toHaveLength(2);expect(saved.invoices.every(i=>i.amountDueCents===0)).toBe(true);expect((await confirmGroupedStripePayment(access)).allocations).toEqual(saved.allocations);expect(keys.size-before).toBe(1);
 const savedPayments=await db.select().from(payments).where(eq(payments.customerPaymentBatchId,result.paymentBatchId));expect(savedPayments).toHaveLength(2);expect(savedPayments.every(p=>p.status==='succeeded'&&p.amountCents===10000)).toBe(true);
});

async function startSingle(input: ReturnType<typeof single> & { checkoutRequestKey?: string; restartUnsubmitted?: boolean }) {
  const { resumeStripePaymentAttemptIntent } = await import('../services/stripePaymentAttempt.service');
  const { attempt } = await reserveStripePaymentAttempt(input);
  return { attempt, intent: await resumeStripePaymentAttemptIntent(attempt) };
}
async function idleAttempt(attempt: any) {
  await db.update(stripePaymentAttempts).set({ metadata: { ...attempt.metadata, checkoutLastActivityAt: new Date(Date.now() - 120001).toISOString() } }).where(eq(stripePaymentAttempts.id, attempt.id));
}
test('an abandoned single checkout is reused before two minutes and safely replaced after inactivity', async () => {
  const a = await fixture(), input = { ...single(a), checkoutRequestKey: randomUUID() };
  const first = await startSingle(input);
  expect((await startSingle({ ...input, checkoutRequestKey: randomUUID() })).intent.id).toBe(first.intent.id);
  await idleAttempt(first.attempt);
  const second = await startSingle({ ...input, channel: 'portal', metadata: { ...input.metadata, customerId }, checkoutRequestKey: randomUUID() });
  expect(second.intent.id).not.toBe(first.intent.id);
  expect(intents.get(first.intent.id).status).toBe('canceled');
  const [saved] = await db.select().from(stripePaymentAttempts).where(eq(stripePaymentAttempts.id, first.attempt.id));
  expect(saved.status).toBe('canceled');
  expect(await db.select().from(payments).where(eq(payments.invoiceId, input.invoiceId))).toHaveLength(0);
});
test('repeated restart retries use one replacement and simultaneous attempts leave one collectible identity', async () => {
  const a = await fixture(), input = { ...single(a), checkoutRequestKey: randomUUID() };
  const first = await startSingle(input); await idleAttempt(first.attempt);
  const retry = { ...input, restartUnsubmitted: true, checkoutRequestKey: randomUUID() };
  const concurrent = await Promise.allSettled([startSingle(retry), startSingle(retry)]);
  expect(concurrent.some(result => result.status === 'fulfilled')).toBe(true);
  const next = await startSingle(retry);
  for (let index = 0; index < 4; index++) expect((await startSingle(retry)).intent.id).toBe(next.intent.id);
  expect(next.intent.id).not.toBe(first.intent.id);
  expect([...intents.values()].filter(intent => intent.metadata.invoiceId === input.invoiceId && intent.status !== 'canceled')).toHaveLength(1);
});
test.each(['requires_action', 'processing', 'requires_capture'])('inactivity and explicit restart preserve a submitted %s payment', async status => {
  const a = await fixture(), input = { ...single(a), checkoutRequestKey: randomUUID() };
  const first = await startSingle(input); intents.get(first.intent.id).status = status; await idleAttempt(first.attempt);
  await expect(startSingle({ ...input, checkoutRequestKey: randomUUID(), restartUnsubmitted: true })).rejects.toMatchObject({ code: 'STRIPE_PAYMENT_SUBMITTED' });
  expect(intents.get(first.intent.id).status).toBe(status);
  expect([...intents.values()].filter(intent => intent.metadata.invoiceId === input.invoiceId)).toHaveLength(1);
});
test('a success with a delayed webhook updates balance before another checkout can be created', async () => {
  const a = await fixture(), input = single(a), first = await startSingle(input);
  const pi = intents.get(first.intent.id); pi.status = 'succeeded'; pi.amount_received = pi.amount;
  await expect(startSingle({ ...input, checkoutRequestKey: randomUUID() })).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_STALE' });
  const { captureAndApply } = await import('../services/stripePaymentReconciliationService');
  const observation = { eventId: 'evt_late_' + randomUUID(), type: 'payment_intent.succeeded', organizationId, invoiceId: input.invoiceId,
    paymentIntentId: pi.id, paymentAttemptId: first.attempt.id, stripeAccountId: 'acct_test', amountCents: pi.amount, currency: pi.currency };
  await captureAndApply(observation); await captureAndApply(observation);
  await captureAndApply({ ...observation, eventId: 'evt_old_failure_' + randomUUID(), type: 'payment_intent.payment_failed', amountCents: 0 });
  const rows = await db.select().from(payments).where(eq(payments.invoiceId, input.invoiceId));
  expect(rows).toHaveLength(1); expect(rows[0].status).toBe('succeeded'); expect(rows[0].amountCents).toBe(10000);
  const [invoice] = await db.select().from(invoices).where(eq(invoices.id, input.invoiceId));
  expect(Number(invoice.balanceDue)).toBe(0);
  expect([...intents.values()].filter(intent => intent.metadata.invoiceId === input.invoiceId)).toHaveLength(1);
});
test('a superseded hosted Session is expired at Stripe before replacing its intent', async () => {
  const a = await fixture(), input = single(a), first = await startSingle(input); await idleAttempt(first.attempt);
  const session = { id: 'cs_fixture_' + randomUUID(), payment_intent: first.intent.id, status: 'open', payment_status: 'unpaid' }; sessions.set(session.id, session);
  const before = expireSession.mock.calls.length;
  const next = await startSingle(input);
  expect(next.intent.id).not.toBe(first.intent.id); expect(session.status).toBe('expired');
  expect(expireSession.mock.calls[before][0]).toBe(session.id);
  expect(expireSession.mock.invocationCallOrder[before]).toBeLessThan(create.mock.invocationCallOrder[create.mock.calls.length - 1]);
});
test('recovery failure retains the claim; another tenant cannot release it', async () => {
  const a = await fixture(), input = single(a), first = await startSingle(input); await idleAttempt(first.attempt);
  listSessions.mockRejectedValueOnce(new Error('Synthetic Stripe unavailable'));
  await expect(startSingle(input)).rejects.toThrow('Synthetic Stripe unavailable');
  expect(intents.get(first.intent.id).status).toBe('requires_payment_method');
  await recoverStripeInvoiceClaims({ organizationId: randomUUID(), invoiceIds: [input.invoiceId], retireInactive: true, restartUnsubmitted: true });
  expect(intents.get(first.intent.id).status).toBe('requires_payment_method');
  expect((await startSingle(input)).intent.id).not.toBe(first.intent.id);
});
test('a stale grouped checkout can be reopened with a new browser key and then replaced after inactivity', async () => {
  const a = await fixture(), first = await initiateGroupedStripePayment(a);
  expect((await initiateGroupedStripePayment({ ...a, requestKey: randomUUID() })).paymentBatchId).toBe(first.paymentBatchId);
  const [batch] = await db.select().from(customerPaymentBatches).where(eq(customerPaymentBatches.id, first.paymentBatchId));
  await db.update(customerPaymentBatches).set({ providerEvidence: { ...batch.providerEvidence, checkoutLastActivityAt: new Date(Date.now() - 120001).toISOString() } }).where(eq(customerPaymentBatches.id, batch.id));
  const next = await initiateGroupedStripePayment({ ...a, requestKey: randomUUID() });
  expect(next.paymentBatchId).not.toBe(first.paymentBatchId);
  expect([...intents.values()].find(intent => intent.metadata.customerPaymentBatchId === first.paymentBatchId).status).toBe('canceled');
});

test('customer email links and the BILLING portal share stale recovery, without weakening token access', async () => {
  const a = await fixture(), req = portalRequest(a, { checkoutKey: randomUUID() });
  const first = await portal.createPortalStripePaymentIntent(req, a.invoiceIds[0]);
  const [attempt] = await db.select().from(stripePaymentAttempts).where(eq(stripePaymentAttempts.id, first!.paymentAttemptId!));
  await idleAttempt(attempt);
  const guest = await import('../services/guestInvoicePayment.service');
  const token = await guest.issueGuestInvoicePaymentToken({ organizationId, invoiceId: a.invoiceIds[0] });
  const next = await guest.createGuestStripePaymentIntent(token, { checkoutKey: randomUUID() });
  expect(next!.paymentAttemptId).not.toBe(first!.paymentAttemptId);
  expect(intents.get(attempt.stripePaymentIntentId!).status).toBe('canceled');
  expect((await guest.createGuestStripePaymentIntent(token, { checkoutKey: randomUUID() }))!.paymentAttemptId).toBe(next!.paymentAttemptId);
  const before = keys.size;
  expect(await guest.createGuestStripePaymentIntent('invalid-token', { restartCheckout: true, checkoutKey: randomUUID() })).toBeNull();
  expect(keys.size).toBe(before);
});
test('a recovery lease blocks reuse and activity renewal until Stripe retirement has finished', async () => {
  const a = await fixture(), input = single(a), first = await startSingle(input); await idleAttempt(first.attempt);
  let release!: () => void, entered!: () => void;
  const providerEntered = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  listSessions.mockImplementationOnce(async () => { entered(); await blocked; return { data: [], has_more: false }; });
  const recovery = startSingle({ ...input, checkoutRequestKey: randomUUID(), restartUnsubmitted: true });
  await providerEntered;
  try {
    await expect(startSingle(input)).rejects.toMatchObject({ code: 'STRIPE_PAYMENT_INITIALIZING' });
    const { touchStripeCheckoutActivity } = await import('../services/stripeInvoicePaymentClaims.service');
    await expect(touchStripeCheckoutActivity(organizationId, input.invoiceId, first.intent.id)).rejects.toMatchObject({ code: 'STRIPE_PAYMENT_INITIALIZING' });
  } finally { release(); }
  expect((await recovery).intent.id).not.toBe(first.intent.id);
});
test('payment submission winning a cancellation race is reconciled without a replacement', async () => {
  const a = await fixture(), input = single(a), first = await startSingle(input); await idleAttempt(first.attempt);
  cancel.mockImplementationOnce(async (id: string) => {
    const intent = intents.get(id); intent.status = 'succeeded'; intent.amount_received = intent.amount;
    throw new Error('Payment completed before cancellation');
  });
  await expect(startSingle(input)).rejects.toMatchObject({ code: 'PAYMENT_ALLOCATION_STALE' });
  expect([...intents.values()].filter(intent => intent.metadata.invoiceId === input.invoiceId)).toHaveLength(1);
  const rows = await db.select().from(payments).where(eq(payments.invoiceId, input.invoiceId));
  expect(rows).toHaveLength(1); expect(rows[0].status).toBe('succeeded');
});
