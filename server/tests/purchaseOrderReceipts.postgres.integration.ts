import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {afterAll,expect,test} from '@jest/globals';
import {and,eq} from 'drizzle-orm';
import {db,pool} from '../db';
import {registerRoutes} from '../routes';
import {staffOperationsFor} from '../operations';
import {createCleanCapabilityGateway} from '../services/assistant/cleanCapabilityGateway';
import {dispatchNativeGoFixture} from './helpers/nativeGoFixture';
import {organizations,users,userOrganizations,vendors,organizationAiSettings,purchaseOrders,purchaseOrderLineItems,purchaseOrderRevisions,auditLogs} from '@shared/schema';

afterAll(()=>pool.end());
test('completed purchase actions recheck current access, not pre-write version or eligibility',async()=>{
  const org=randomUUID(),user=randomUUID(),vendor=randomUUID(),other=randomUUID();
  await db.insert(organizations).values([org,other].map(id=>({id,name:'Receipt fixture',slug:id})));
  await db.insert(users).values({id:user,email:`${user}@example.invalid`});
  await db.insert(userOrganizations).values([{userId:user,organizationId:org,role:'owner',isDefault:true},{userId:user,organizationId:other,role:'owner',isDefault:false}]);
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
  await db.insert(vendors).values({id:vendor,organizationId:org,name:'Fixture vendor'});
  const app=express();app.use(express.json());app.use((req,_res,next)=>{Object.assign(req,{user:{id:user,accountType:'INTERNAL_USER'},isAuthenticated:()=>true});next();});
  const stack=app._router.stack,offset=stack.length;await registerRoutes(app);stack.splice(offset,stack.length-offset,...stack.slice(offset).filter((l:any)=>l.route||l.handle?.stack));
  const api=request(app),registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const staff={userId:user,organizationId:org,organizationRole:'owner',permissions:['assistant.internal_staff']};
  const create=async()=>{const r=await api.post('/api/purchase-orders/workflow').send({vendorId:vendor,issueDate:'2025-03-07',notes:'private purchase note',lineItems:[{description:'Ordered item',quantityOrdered:'2',unitCost:'15'}]}).expect(200);return r.body.data;};
  const state=async(id:string)=>({po:await db.select().from(purchaseOrders).where(eq(purchaseOrders.id,id)),lines:await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId,id)),revisions:await db.select({revision:purchaseOrderRevisions.revision}).from(purchaseOrderRevisions).where(eq(purchaseOrderRevisions.purchaseOrderId,id)),audit:await db.select({id:auditLogs.id}).from(auditLogs).where(eq(auditLogs.entityId,id))});
  const plans:Awaited<ReturnType<typeof dispatchNativeGoFixture>>[]=[];
  async function perform(id:string,action:string,body?:object){
    const args={purchaseOrderId:id,...(body?{body}:{})},op='purchase_orders.'+action;
    const snapshot=await registry.preview(op,staff,args);
    const plan=await dispatchNativeGoFixture(app,gateway,staff,op,args);plans.push(plan);
    const first=await plan.go().expect(200);expect(first.body.data.result.status).toBe('succeeded');const after=await state(id);
    const base='/api/assistant/plans/'+plan.plan.id,list='/api/assistant/conversations/'+plan.plan.conversationId+'/plans';
    await expect(registry.authorizeReceipt(op,{...staff,organizationId:other},snapshot)).rejects.toMatchObject({status:404});
    if(action==='delete'){
      expect(after.po).toHaveLength(0);for(const resp of [await plan.go(),await api.get(base),await api.get(base+'/status')]){expect(resp.status).toBe(404);expect(resp.body).not.toHaveProperty('data');}
      expect((await api.get(list).expect(200)).body.data).toEqual([]);
    }else{
      expect((await plan.go().expect(200)).body.data.result).toEqual(first.body.data.result);
      for(const path of [base,base+'/status'])expect((await api.get(path).expect(200)).body.data).toMatchObject({id:plan.plan.id,status:'succeeded'});
      expect((await api.get(list).expect(200)).body.data).toEqual(expect.arrayContaining([expect.objectContaining({id:plan.plan.id,status:'succeeded'})]));
      if(body&&'expectedVersion' in body)await expect(registry.preview(op,staff,args)).rejects.toThrow();
    }
    expect(await state(id)).toEqual(after);return after;
  }
  const draft=await create();let after=await perform(draft.id,'edit',{expectedVersion:draft.version,notes:'reviewed edit'});expect(after.po[0].notes).toBe('reviewed edit');
  after=await perform(draft.id,'issue',{expectedVersion:after.po[0].version});expect(after.po[0].status).toBe('issued');expect(after.revisions).toHaveLength(1);
  after=await perform(draft.id,'receive',{expectedVersion:after.po[0].version,items:[{lineItemId:draft.lineItems[0].id,quantityToReceive:'2'}]});expect(after.po[0].status).toBe('received');expect(after.lines[0].quantityReceived).toBe('2.00');
  const legacy=await create();await db.update(purchaseOrders).set({status:'issued'}).where(eq(purchaseOrders.id,legacy.id));
  expect((await perform(legacy.id,'archive',{expectedVersion:legacy.version})).revisions.length).toBeGreaterThan(0);
  const doomed=await create();await perform(doomed.id,'delete');
  // Role change is persisted, not simulated by changing an actor literal.
  await db.update(userOrganizations).set({role:'member'}).where(and(eq(userOrganizations.organizationId,org),eq(userOrganizations.userId,user)));
  for(const p of plans){const base='/api/assistant/plans/'+p.plan.id;for(const response of [await p.go(),await api.get(base),await api.get(base+'/status')]){expect(response.status).toBe(404);expect(response.body).not.toHaveProperty('data');}
    expect((await api.get(`/api/assistant/conversations/${p.plan.conversationId}/plans`).expect(200)).body.data).toEqual([]);}
},90000);
