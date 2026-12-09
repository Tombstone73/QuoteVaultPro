import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {jest, expect, test} from '@jest/globals';
import {eq} from 'drizzle-orm';
import {customers, invoices, organizations, users, userOrganizations, organizationPaymentSettings, integrationConnections} from '@shared/schema';
import {db} from '../db';
import {staffOperationsFor} from '../operations';
import {createCleanCapabilityGateway} from '../services/assistant/cleanCapabilityGateway';

const stripe = await import('../lib/stripe');
const retrieve = jest.fn(async (_id:string)=>({details_submitted:true, charges_enabled:true, capabilities:{card_payments:'active'}}));
jest.unstable_mockModule('../lib/stripe',()=>({...stripe,getStripeClient:()=>({accounts:{retrieve}})}));
jest.unstable_mockModule('sharp',()=>({default:()=>{throw Error('Unexpected image processing');}}));
const {registerMvpInvoicingRoutes} = await import('../routes/mvpInvoicing.routes');

test('original invoice and grouped runtime config verify only in browser, using current scoped membership and selection',async()=>{
  Object.assign(process.env,{STRIPE_SECRET_KEY:'sk_test_configuration_fixture',STRIPE_WEBHOOK_SECRET:'whsec_configuration_fixture',STRIPE_PUBLISHABLE_KEY:'pk_test_configuration_fixture'});
  const org=randomUUID(), user=randomUUID(), account='acct_'+randomUUID();
  await db.insert(organizations).values({id:org,name:'Stripe configuration fixture',slug:org});
  await db.insert(users).values({id:user,role:'admin'});
  await db.insert(userOrganizations).values({organizationId:org,userId:user,role:'admin'});
  await db.insert(organizationPaymentSettings).values({organizationId:org,provider:'stripe',stripeEnabled:true});
  await db.insert(integrationConnections).values({organizationId:org,provider:'stripe',status:'connected',mode:'test',externalAccountId:account});
  const newInvoice=async(n:number)=>{const [customer]=await db.insert(customers).values({organizationId:org,companyName:`Payer ${n}`}).returning();
    const [inv]=await db.insert(invoices).values({organizationId:org,customerId:customer.id,invoiceNumber:n,status:'billed',totalCents:1000,subtotalCents:1000,taxCents:0,total:'10.00',subtotal:'10.00',balanceDue:'10.00',createdByUserId:user}).returning();return inv.id;};
  const id=await newInvoice(1), other=await newInvoice(2);
  const app=express();app.use(express.json());const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:user}});next();};
  await registerMvpInvoicingRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  const scope={organizationId:org,userId:user}, permissions=['assistant.internal_staff'];
  const invoke=(operation:string,input:object,inspect=false)=>gateway.execute({toolName:inspect?'application.inspect':'application.dispatch',arguments:inspect?{operation}:{operation,arguments:input},context:{scope,actor:{...scope,organizationRole:'admin',permissions},permissions} as any});
  const single='payments.stripe.runtime_config', grouped='payments.grouped_stripe.configuration';
  const get=(invoiceId:string)=>request(app).get(`/api/invoices/${invoiceId}/payments/stripe/runtime-config`);
  const post=(invoiceIds:string[])=>request(app).post('/api/invoices/customer-payment/stripe/runtime-config').send({invoiceIds});
  for(const [operation,args] of [[single,{invoiceId:id}],[grouped,{invoiceIds:[id]}]] as const){
    expect((await invoke(operation,args,true)).status).toBe('succeeded');
    const result=await invoke(operation,args);expect(result.result?.data).toEqual({platformConfigured:true,stripeEnabled:true,stripeSelected:true,accountLinked:true,accountLookupPossible:true,providerVerification:'not_checked'});
    expect(JSON.stringify(result)).not.toMatch(/pk_test_|sk_test_|acct_|whsec_/);
  }
  expect((await invoke(grouped,{invoiceIds:[id,other]})).status).not.toBe('succeeded');expect((await post([id,other])).status).not.toBe(200);
  const missing=randomUUID();await get(missing).expect(404);expect((await invoke(single,{invoiceId:missing})).status).not.toBe('succeeded');
  expect(retrieve).not.toHaveBeenCalled();
  for(const native of [get(id),post([id])]) expect((await native.expect(200)).body.data).toMatchObject({connectedAccountId:account,publishableKey:'pk_test_configuration_fixture',readyForPayments:true});
  expect(retrieve.mock.calls).toEqual([[account],[account]]);
  await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,user));
  for(const [operation,args] of [[single,{invoiceId:id}],[grouped,{invoiceIds:[id]}]] as const) expect((await invoke(operation,args)).status).not.toBe('succeeded');
  expect((await get(id)).status).not.toBe(200);expect((await post([id])).status).not.toBe(200);expect(retrieve).toHaveBeenCalledTimes(2);
});
