import { beforeAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { staffOperationsFor } from '../operations';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';

const id = 'payments.disconnectStripe', url = '/api/integrations/stripe/disconnect';
const actor = { organizationId:'shop', userId:'person', organizationRole:'owner', permissions:[] };
const writes: Array<{sql:string; params:unknown[]}> = [];
const reads: string[] = [];
let account = 'acct_private_1001', provider = 'stripe';
const fixture = drizzle(async (sql, params) => {
  if (sql.startsWith('select')) {
    reads.push(sql);
    expect(params).toContain('shop');
    if (sql.includes('from "organizations"')) return {rows:[['shop']]};
    if (sql.includes('from "integration_connections"')) {
      expect(params).toContain('stripe');
      return { rows:[[account, 'connected', 'test', '2026-12-05T00:00:00Z']] };
    }
    if (sql.includes('from "organization_payment_settings"')) return {rows:[sql.startsWith('select "updated_at"') ? ['2026-12-05T00:00:00Z',provider,true] : [provider,true]]};
    throw new Error('Unexpected test query');
  }
  writes.push({sql,params}); return {rows:[]};
});
const db = Object.assign(fixture,{ transaction:(fn:Function)=>fn(fixture) });
jest.unstable_mockModule('../db',()=>({db}));
jest.unstable_mockModule('../tenantContext',()=>({existingTenantContext:(_req:unknown,_res:unknown,next:()=>void)=>next(),getRequestOrganizationId:(req:{organizationId:string})=>req.organizationId}));
const confidential='private-fixture-DO-NOT-RELEASE';
jest.unstable_mockModule('../services/payments/devHostedCheckout', () => ({createHostedSession:jest.fn(),recordHostedResult:jest.fn()}));
const statusLookup=jest.fn(async (_org:string,_store:unknown)=>({connected:true,serverMode:'test',readyForPayments:true,status:'ready_test',
  lastError:confidential,stripeAccountId:confidential}));
const settingsLookup=jest.fn(async (_org:string,_store:unknown)=>({provider:'eps',stripeEnabled:false,epsEnabled:true,epsMode:'test',epsReady:true,
  epsSupportedModes:['hosted_cnp'],epsAccountNumber:confidential,epsTestBaseUrl:confidential,epsTestApiKeyMasked:confidential}));
jest.unstable_mockModule('../services/stripeRuntimeConfig.service',()=>({getStripePlatformBrowserConfig:()=>({ok:true,data:{mode:'test',publishableKey:confidential}})}));
jest.unstable_mockModule('../operations/currentStaffMembership',()=>({hasCurrentStaffMembership:jest.fn()}));
jest.unstable_mockModule('../services/stripeReadiness.service',()=>({prepareStripeReadiness:(org:string)=>({local:{mode:'test'},target:[],needsProbe:true,finish:()=>statusLookup(org,undefined)})}));
jest.unstable_mockModule('../services/payments/paymentProvider.service',()=>({preparePaymentSettings:(org:string)=>({local:{configuredProvider:'eps'},target:[],needsProbe:false,finish:()=>settingsLookup(org,undefined)}),getLocalPaymentConfiguration:jest.fn(),
  createHostedSession:jest.fn(),prepareEpsCheckout:jest.fn(),recordHostedResult:jest.fn(),updatePaymentSettings:jest.fn(),PaymentProviderError:class extends Error {}}));
const stripeClient = jest.fn(() => { throw new Error('No external access'); });
jest.unstable_mockModule('../lib/stripe',()=>({getStripeClient:stripeClient,assertStripeServerConfig:()=>({mode:'test'})}));
const app = express(); app.use(express.json());
const registry = staffOperationsFor(app);
beforeAll(async()=>{
  const {registerStripeRoutes} = await import('../routes/stripe.routes');
  const middleware={
    isAuthenticated:(req:express.Request,_res:express.Response,next:express.NextFunction)=>{
      Object.assign(req,{organizationId:'shop',orgRole:req.get('role'),user:{id:'person'}});next();
    }, tenantContext:(_req:unknown,_res:unknown,next:Function)=>next(),
    isAdminOrOwner:(req:express.Request,res:express.Response,next:express.NextFunction)=>hasAdminOrOwnerOperationalRole(req.get('role'))?next():res.sendStatus(403),
  };
  registerStripeRoutes(app,middleware);
  const {registerPaymentProviderRoutes}=await import('../routes/paymentProvider.routes');
  registerPaymentProviderRoutes(app,middleware);
});

test.each([
  ['payments.stripe.connection_status','/api/integrations/stripe/status','stripeAccountId'],
  ['payments.provider.settings','/api/payment-settings','epsAccountNumber'],
])('mounted %s releases browser-only fields only over HTTP; local inspection never probes',async (op,path,field)=>{
  const lookup=op.includes('stripe')?statusLookup:settingsLookup;
  lookup.mockClear();
  const staff={...actor,organizationRole:'employee'};
  const local=await registry.read(op,staff,{});
  await expect(registry.read(op,staff,{organizationId:'other'})).rejects.toMatchObject({status:400});
  expect(lookup).not.toHaveBeenCalled();
  const raw=await request(app).get(path).set('role','employee').expect(200);
  expect(raw.body.data[field]).toBe(confidential);
  expect(JSON.stringify(local)).not.toContain(confidential);
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(lookup).toHaveBeenCalledWith('shop',undefined);
  lookup.mockRejectedValueOnce(new Error(confidential));
  const failed=await request(app).get(path).set('role','employee').expect(503);
  expect(JSON.stringify(failed.body)).not.toContain(confidential);
  expect(stripeClient).not.toHaveBeenCalled();
});

test('review binds the actual account and payment routing without revealing the account id or doing any writes',async()=>{
  writes.length=0;
  const review=await registry.preview(id,actor,{});
  expect(review.preview.details).toMatchObject({accountSuffix:'1001',stripeEnabled:true,clearsDefaultProvider:true});
  expect(JSON.stringify(review)).not.toContain(account);
  reads.length=0;
  expect(await registry.preview(id,actor,{},fixture as never)).toEqual(review);
  expect(reads).toHaveLength(3);
  expect(reads.every(sql=>sql.includes('for update'))).toBe(true);
  account='acct_replacement_1001';
  expect((await registry.preview(id,actor,{})).revision).not.toBe(review.revision);
  provider='eps';
  expect((await registry.preview(id,actor,{})).preview.details.clearsDefaultProvider).toBe(false);
  expect(writes).toHaveLength(0);
});

test('native and registry share owner/admin eligibility, reject supplied scope, and disconnect only local Stripe routing',async()=>{
  writes.length=0;
  for (const role of ['employee','manager','member']) {
    await request(app).post(url).set('role',role).expect(403);
    await expect(registry.execute(id,{...actor,organizationRole:role},{},fixture as never)).rejects.toThrow();
  }
  await request(app).post(url).set('role','admin').send({organizationId:'other'}).expect(400);
  expect(writes).toHaveLength(0);
  const result=await request(app).post(url).set('role','admin').expect(200);
  expect(result.body).toEqual({success:true});
  expect(writes).toHaveLength(3);
  expect(writes[0].sql).toContain('on conflict ("organization_id","provider") do update');
  expect(writes[0].params).toEqual(expect.arrayContaining(['shop','stripe','disconnected']));
  expect(writes[1].sql).toContain('CASE WHEN "organization_payment_settings"."provider" = \'stripe\'');
  expect(writes[1].params).toEqual(expect.arrayContaining([false,'shop']));
  expect(writes[2].params).toEqual(expect.arrayContaining(['shop','person','stripe.disconnect']));
  expect(stripeClient).not.toHaveBeenCalled();
});
