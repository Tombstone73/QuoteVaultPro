import express from 'express';
import request from 'supertest';
import { randomUUID } from 'node:crypto';
import { jest,expect,test,beforeAll } from '@jest/globals';
import { eq,sql } from 'drizzle-orm';
import { db } from '../db';
import { organizations,users,userOrganizations,organizationAiSettings,integrationConnections } from '@shared/schema';
import { staffOperationsFor } from '../operations';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';

const path='/api/integrations/stripe/connect', operation='payments.startStripeConnect', privateLink='https://connect.stripe.invalid/private';
let lose=false, mode='test';
const create=jest.fn(async (params:any,opts:any)=>{
  // A separate connection can observe the committed, authorized send fence.
  const claim=await db.execute(sql`select id from product_planning_provider_submissions where organization_id=${params.metadata.organizationId} and operation=${operation} and state='claimed'`);
  expect(claim.rows).toHaveLength(1);expect(opts.idempotencyKey).toBe(claim.rows[0].id+':account');
  if(lose)throw Error('ambiguous provider delivery');
  return {id:'acct_private_'+randomUUID()};
});
const link=jest.fn(async (_params:any,_opts:any)=>({url:privateLink,expires_at:Math.ceil(Date.now()/1000)+300}));
jest.unstable_mockModule('../lib/stripe',()=>({assertStripeServerConfig:()=>({ok:true,mode}),getStripeClient:()=>({accounts:{create},accountLinks:{create:link}})}));
jest.unstable_mockModule('sharp',()=>({default:()=>{throw Error('No image operations');}}));
beforeAll(()=>{process.env.APP_PUBLIC_WEB_ORIGIN='https://shop.invalid';process.env.AI_SETTINGS_ENCRYPTION_KEY='fixture-only';});

async function fixture(role:'owner'|'admin'|'member'='admin') {
  const [{id:organizationId}]=await db.insert(organizations).values({name:'Connect fixture',slug:randomUUID()}).returning();
  const [{id:userId}]=await db.insert(users).values({email:randomUUID()+'@test.invalid',role:'admin'}).returning();
  await db.insert(userOrganizations).values({organizationId,userId,role});
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'});
  const actor={organizationId,userId,organizationRole:role,permissions:['assistant.internal_staff']};
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,orgRole:role,user:{id:userId,role:'admin'}});next();};
  const app=express();app.use(express.json());
  const {registerStripeRoutes}=await import('../routes/stripe.routes');
  const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  registerStripeRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdminOrOwner:auth});
  registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
  return {app,ops,actor,plan:()=>dispatchNativeGoFixture(app,gateway,actor,operation,{}),click:()=>request(app).post(path).set('Origin','https://untrusted.invalid')};
}

test.each(['http','go'])('%s and the native browser share one committed account and one private handoff',async transport=>{
  create.mockClear();link.mockClear();const f=await fixture(transport==='go'?'owner':'admin');
  const preview=await f.ops.preview(operation,f.actor,{});
  expect(preview.preview.details).toMatchObject({mode:'test',action:'create',requestedCapabilities:['card_payments','transfers']});
  if(transport==='go'){
    const p=await f.plan();expect(create).not.toHaveBeenCalled();
    const r=await p.go().expect(200);await p.go().expect(200);
    expect(JSON.stringify([p.plan,p.turn,r.body])).not.toMatch(/acct_private_|connect\.stripe\.invalid/);
  }
  await f.click().expect(200);const b=await f.click().expect(200);
  expect(b.headers['cache-control']).toBe('no-store');expect(b.body.data.onboardingUrl).toBe(privateLink);
  expect(create).toHaveBeenCalledTimes(1);expect(link).toHaveBeenCalledTimes(1);
  expect(link.mock.calls[0][0]).toMatchObject({account:b.body.data.stripeAccountId,return_url:'https://shop.invalid/settings/integrations?stripe_connected=true',refresh_url:'https://shop.invalid/settings/integrations?stripe_refresh=true'});
  mode='live';try{await f.click().expect(409);}finally{mode='test';}
  expect(create).toHaveBeenCalledTimes(1);
});

test('uncertain delivery blocks both paths; membership and strict scope are enforced before provider access',async()=>{
  create.mockClear();link.mockClear();const f=await fixture();await f.click().send({organizationId:randomUUID()}).expect(400);
  lose=true;try{await f.click().expect(409);}finally{lose=false;}
  await f.click().expect(409);await expect(f.ops.preview(operation,f.actor,{})).rejects.toMatchObject({status:409});
  expect(create).toHaveBeenCalledTimes(1);expect(link).not.toHaveBeenCalled();
  const denied=await fixture('member');await denied.click().expect(404);
  const [fence]=await db.select().from(integrationConnections).where(eq(integrationConnections.organizationId,f.actor.organizationId));
  expect(fence).toMatchObject({status:'onboarding_claimed',externalAccountId:null});
});

test('in-flight creation fences another browser click and rechecks authority before issuing the link',async()=>{
  const f=await fixture();link.mockClear();
  let release!:()=>void, entered!:()=>void;
  const pending=new Promise<void>(r=>{release=r;}), sending=new Promise<void>(r=>{entered=r;});
  create.mockImplementationOnce(async()=>{entered();await pending;return {id:'acct_private_lost'};});
  const first=f.click().then(r=>r.status);
  await sending;
  try {
    await f.click().expect(409);
    await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,f.actor.userId));
  } finally { release(); }
  expect(await first).toBe(403);expect(link).not.toHaveBeenCalled();
});
