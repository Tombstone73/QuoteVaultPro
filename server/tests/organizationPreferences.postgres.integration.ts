import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { organizations, organizationAiSettings, users, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { tenantContext } from '../tenantContext';
import { staffOperationsFor } from '../operations';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { subscribeToOperationalEvents, withOperationalEventScope } from '../services/operationalDependencyEvents';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const local=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if(!local || local!==process.env.DATABASE_URL || new URL(local).hostname!=='127.0.0.1') throw Error('Disposable loopback DB required');

test('Order Intake preferences preserve routing and belong to the selected tenant', async () => {
  const first = randomUUID(), second = randomUUID(), admin = randomUUID(), member = randomUUID();
  const orderSettings = { saveRoutingMode: 'route_eligible', billingReadyPolicy: 'manual' } as const;
  await db.insert(organizations).values([
    { id: first, slug: first, name: 'First intake fixture', settings: { preferences: { orders: orderSettings } } },
    { id: second, slug: second, name: 'Second intake fixture' },
  ]);
  await db.insert(users).values([admin, member].map(id => ({ id, email: `${id}@example.invalid` })));
  await db.insert(userOrganizations).values([
    { organizationId: first, userId: admin, role: 'admin', isDefault: true },
    { organizationId: second, userId: admin, role: 'admin' },
    { organizationId: first, userId: member, role: 'member', isDefault: true },
  ]);
  const app = express();
  app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => { Object.assign(req, { user: { id: req.get('X-Actor') ?? admin } }); next(); };
  const guard: express.RequestHandler = (req, res, next) => ['owner', 'admin'].includes(req.orgRole ?? '') ? next() : void res.sendStatus(403);
  registerOrganizationRoutes(app, { isAuthenticated: auth, tenantContext, requireOrgOwnerAdmin: guard });
  const path = '/api/organization/preferences';
  await request(app).patch(path + '/order-intake').set('X-Actor', member).send({ identifierPolicy: 'po_required' }).expect(403);
  await request(app).patch(path + '/order-intake').send({}).expect(400);
  if (process.env.PH_ORDER_INTAKE_BROWSER === '1') {
    const server = app.listen(0, '127.0.0.1');
    try {
      await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
      const { port } = server.address() as import('node:net').AddressInfo;
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const { stdout } = await promisify(execFile)(process.execPath, [
        'e2e/local-workspace-page-width/verify-order-intake-settings.mjs', String(port), admin, first, second,
      ], { timeout: 150000 });
      console.log(stdout.trim());
    } finally { server.close(); }
  } else {
    await request(app).patch(path + '/order-intake').send({ identifierPolicy: 'po_required' }).expect(200);
  }
  const saved = await request(app).get(path).set('x-organization-id', first).expect(200);
  const other = await request(app).get(path).set('x-organization-id', second).expect(200);
  expect(saved.body.orders).toEqual({ ...orderSettings, identifierPolicy: 'po_required' });
  expect(other.body.orders?.identifierPolicy).toBeUndefined();

  const zone = { timezone: 'America/Indiana/Indianapolis' };
  await request(app).patch(path + '/timezone').set('X-Actor', member).send(zone).expect(403);
  await request(app).patch(path + '/timezone').send({ timezone: 'Invalid/Zone' }).expect(400);
  await request(app).patch(path + '/timezone').send(zone).expect(200);
  const carrierPath = path + '/shipment-carrier';
  await request(app).patch(carrierPath).set('X-Actor', member).send({ defaultShipmentCarrier: 'UPS' }).expect(403);
  await request(app).patch(carrierPath).send({ defaultShipmentCarrier: ' Other ' }).expect(400);
  await request(app).patch(carrierPath).send({ defaultShipmentCarrier: ' ups ' }).expect(200, {
    success: true, data: { defaultShipmentCarrier: 'UPS' },
  });
  await request(app).put(path).send({ prepressDefaultEnabled: false }).expect(200);
  expect((await request(app).get(path).set('x-organization-id', first).expect(200)).body.timezone).toBe(zone.timezone);
  expect((await request(app).get(path).set('x-organization-id', second).expect(200)).body.timezone).not.toBe(zone.timezone);
  expect((await request(app).get(path).set('x-organization-id', first).expect(200)).body.defaultShipmentCarrier).toBe('UPS');
  expect((await request(app).get(path).set('x-organization-id', second).expect(200)).body.defaultShipmentCarrier).toBeUndefined();
}, 175000);

test('owner/admin preference DTO, private capture, stale, rollback and one committed refresh',async()=>{
  const org=randomUUID(), admin=randomUUID(), owner=randomUUID(), member=randomUUID(), secret='private fixture marker';
  await db.insert(organizations).values({id:org,slug:org,name:'Fixture',settings:{unrelated:secret,preferences:{enableFilePrefixTools:true,legacy:secret}} as any});
  for(const [id,role] of [[admin,'admin'],[owner,'owner'],[member,'member']] as const) {
    await db.insert(users).values({id,email:`${id}@example.invalid`});
    await db.insert(userOrganizations).values({organizationId:org,userId:id,isDefault:true,role});
  }
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
  const app=express();app.use(express.json());
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('X-Actor')??admin}});next();};
  const guard:express.RequestHandler=(req,res,next)=>['owner','admin'].includes(req.orgRole??'')?next():void res.sendStatus(403);
  const mw={isAuthenticated:auth,tenantContext,requireOrgOwnerAdmin:guard,assertInternalUser:()=>true};
  registerOrganizationRoutes(app,mw);registerAssistantExecutionRoutes(app,mw);
  const path='/api/organization/preferences', op='organization.preferences.update', read='organization.preferences.read';
  const actor={organizationId:org,userId:admin,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const reg=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:reg});
  const go=(args:Record<string,unknown>)=>dispatchNativeGoFixture(app,gateway,actor,op,args);
  const row=async()=>(await db.select().from(organizations).where(eq(organizations.id,org)))[0];
  await request(app).get(path).set('X-Actor',member).expect(403);
  await request(app).put(path).set('X-Actor',member).send({prepressDefaultEnabled:true}).expect(403);
  expect((await reg.discover({...actor,organizationRole:'member'})).map(x=>x.id)).not.toContain(op);
  expect(JSON.stringify(await reg.inspect(op,actor))).toContain('ask_each_time');
  const templates={invoiceEmailBody:secret};
  await request(app).put(path).set('X-Actor',owner).send({emailTemplates:templates,prepressDefaultEnabled:false}).expect(200,{success:true,preferences:{enableFilePrefixTools:true,legacy:secret},prepressDefaultEnabled:false,emailTemplates:templates});
  const native=(await request(app).get(path).expect(200)).body;expect(native).toMatchObject({emailTemplates:templates,legacy:secret,basic:{attachQuotePdfByDefault:true},enableFilePrefixTools:true});
  const projection=await reg.readWithReceipt(read,actor,{});expect(JSON.stringify(projection)).not.toContain(secret);expect(projection.data).toMatchObject({basic:native.basic});
  const changes={orders:{saveRoutingMode:'route_eligible'}};
  const stale=await go({changes});
  await request(app).put(path).send({proofing:{defaultProofDisclaimerText:secret},enableFilePrefixTools:false}).expect(200);
  await stale.go().expect(409);
  await (await go({changes})).go().expect(200);
  const current=(await request(app).get(path)).body;expect(current).toMatchObject({enableFilePrefixTools:true,orders:changes.orders,proofing:{defaultProofDisclaimerText:secret},emailTemplates:templates});expect(current).not.toHaveProperty('legacy');
  const form={...current,fulfillment:{pickupRetentionDaysAfterPickedUp:17},customPrivate:secret};
  const cap=(await request(app).put(path).set('X-Native-Input-Mode','capture').send(form).expect(200)).body;
  expect(Object.keys(cap.data)).toEqual(['handle']);expect(cap.operation).toBe(op);
  for(const other of [{...actor,userId:owner},{...actor,organizationId:randomUUID()},{...actor,organizationRole:'member'}]) await expect(reg.preview(op,other,cap.data)).rejects.toMatchObject({status:404});
  const review=await go(cap.data);expect(JSON.stringify(review.plan)).not.toContain(secret);
  const events:string[]=[];const unsubscribe=subscribeToOperationalEvents(e=>{if(e.organizationId===org) events.push(...e.dependencies);});
  try {
    const before=await row();
    await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await reg.execute(op,actor,cap.data,tx);throw Error('injected rollback');}))).rejects.toThrow('injected rollback');
    expect(await row()).toEqual(before);expect(events).toEqual([]);
    const receipt=await review.go().expect(200);expect(JSON.stringify(receipt.body)).not.toContain(secret);
    const saved=await row();expect(saved.settings).toMatchObject({unrelated:secret,emailTemplates:templates,preferences:{customPrivate:secret,fulfillment:form.fulfillment}});
    await review.go().expect(200);expect(await row()).toEqual(saved);expect(events).toEqual(['fulfillment.queue']);
  } finally { unsubscribe(); }

  await expect(reg.preview(op,actor,{changes:{defaultShipmentCarrier:' Other '}})).rejects.toMatchObject({status:400});
  const carrierChanges={changes:{defaultShipmentCarrier:' usps '}};
  expect(await reg.preview(op,actor,carrierChanges)).toMatchObject({preview:{details:{after:{defaultShipmentCarrier:'USPS'}}}});
  const carrierReview=await go(carrierChanges);
  await carrierReview.go().expect(200);
  expect((await row()).settings).toMatchObject({preferences:{defaultShipmentCarrier:'USPS'}});
  const clearCarrier=await go({changes:{defaultShipmentCarrier:null}});
  await clearCarrier.go().expect(200);
  expect((await row()).settings).toMatchObject({preferences:{defaultShipmentCarrier:null}});
},120000);
