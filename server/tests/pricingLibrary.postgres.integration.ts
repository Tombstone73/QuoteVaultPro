import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {beforeAll,afterAll,expect,test} from '@jest/globals';
import {and,eq} from 'drizzle-orm';
import {organizations,users,userOrganizations,organizationAiSettings,pricingFormulas,formulaTemplates,products,auditLogs,quotes,quoteLineItems} from '@shared/schema';
import {resolveOrganizationRoleAuthority} from '@shared/organizationRoleAuthority';
import {db,pool} from '../db';
import {tenantContext} from '../tenantContext';
import {staffOperationsFor} from '../operations';
import {registerPricingRoutes} from '../routes/pricing.routes';
import {registerAssistantExecutionRoutes} from '../routes/assistantExecution.routes';
import {createCleanCapabilityGateway} from '../services/assistant/cleanCapabilityGateway';
import {dispatchNativeGoFixture} from './helpers/nativeGoFixture';

const org=randomUUID(), owner=randomUUID(), peer=randomUUID(), member=randomUUID();
const actor={organizationId:org,userId:owner,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
const app=express(); app.use(express.json());
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('x-actor')??owner}});next();};
const admin:express.RequestHandler=(req,res,next)=>{if(req.orgRole==='admin')next();else res.sendStatus(403);};
const middleware={isAuthenticated:auth,tenantContext,isAdmin:admin};
registerPricingRoutes(app,middleware); registerAssistantExecutionRoutes(app,middleware);
const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
beforeAll(async()=>{
  await db.insert(organizations).values({id:org,name:'Synthetic pricing',slug:org});
  for(const id of [owner,peer,member]) {
    await db.insert(users).values({id,email:`${id}@test.invalid`});
    await db.insert(userOrganizations).values({organizationId:org,userId:id,isDefault:true,role:id===member?'member':'admin'});
  }
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
});
afterAll(async()=>pool.end());

test.each(['formula','template'] as const)('%s: native and reviewed creation, strict owner scope, stale edits, stable historical links',async kind=>{
  const isFormula=kind==='formula',path=isFormula?'/api/pricing-formulas':'/api/formula-templates';
  const authored=isFormula?{expression:'sqft * 3',pricingProfileKey:'flat_goods',config:{rate:3.005}}:{formula:'sqft * 3'};
  const fields={name:'Native',...authored};
  await request(app).post(path).send({...fields,organizationId:'forged'}).expect(400);
  await request(app).post(path).set('x-actor',member).send(fields).expect(403);
  const native=(await request(app).post(path).send(fields).expect(200)).body;
  expect(native).toMatchObject({...fields,organizationId:org});
  async function capture(req:request.Test) {
    const {operation,captureId}=(await req.set('X-Native-Input-Mode','capture').expect(200)).body;
    const args={captureId};
    for(const other of [{...actor,userId:peer},{...actor,organizationId:randomUUID()},{...actor,organizationRole:'member'}]) {
      await expect(registry.preview(operation,other,args)).rejects.toMatchObject({status:404});
    }
    await expect(registry.preview(operation,actor,{...args,...authored})).rejects.toMatchObject({status:400});
    return {operation,args,review:await registry.preview(operation,actor,args),go:await dispatchNativeGoFixture(app,gateway,actor,operation,args)};
  }
  const created=await capture(request(app).post(path).send({...fields,name:'Reviewed'}));
  expect(created.review.preview.details.after).toMatchObject({name:'Reviewed',[isFormula?'expression':'formula']:{source:'Native pricing editor'}});
  expect(JSON.stringify(created.go.plan)).not.toContain('sqft * 3');
  await created.go.go().expect(200);await created.go.go().expect(200);
  const list=await request(app).get(path).expect(200);
  const matches=list.body.filter((r:{name:string})=>r.name==='Reviewed');expect(matches).toHaveLength(1);
  const id=matches[0].id, target=`${path}/${id}`;
  const [linked]=await db.insert(products).values({organizationId:org,name:'Linked poster',description:'Synthetic',pricingFormulaId:isFormula?id:null,pricingFormula:'sqft * 3',isActive:true}).returning();
  const [quote]=await db.insert(quotes).values({organizationId:org,userId:owner,customerName:'Synthetic'}).returning();
  const [historical]=await db.insert(quoteLineItems).values({quoteId:quote.id,productId:linked.id,productName:linked.name,width:'12',height:'12',quantity:1,pbv2SnapshotJson:{libraryId:id},linePrice:'3',priceBreakdown:{basePrice:3,optionsPrice:0,total:3,formula:'sqft * 3'}}).returning();
  const patch=isFormula?{expression:'q * 4',config:{rate:4.125}}:{formula:'q * 4'};
  const stale=await capture(request(app).patch(target).send(patch));
  await request(app).patch(target).send({description:'Native intervening edit'}).expect(200);
  await stale.go.go().expect(409);
  const applied=await capture(request(app).patch(target).send(patch));
  expect(applied.review.preview.details.productsBefore).toContainEqual({id:linked.id,name:linked.name});
  expect(applied.review.preview.details.productsAfter).toEqual(isFormula?[{id:linked.id,name:linked.name}]:[]);
  await applied.go.go().expect(200);
  await expect(registry.preview(applied.operation,actor,applied.args)).rejects.toMatchObject({status:404});
  const persisted=await request(app).get(target).expect(200);expect(persisted.body).toMatchObject(patch);
  const entries=await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId,org),eq(auditLogs.entityId,id)));
  expect(entries.filter(x=>x.actionType==='CREATE')).toHaveLength(1);
  expect(entries).toContainEqual(expect.objectContaining({userId:owner,actionType:'UPDATE',newValues:expect.objectContaining(patch)}));
  await request(app).delete(target).expect(200);
  expect((await db.select().from(products).where(eq(products.id,linked.id)))[0]).toEqual(linked);
  expect((await db.select().from(quoteLineItems).where(eq(quoteLineItems.id,historical.id)))[0]).toEqual(historical);
  if(isFormula)expect((await db.select().from(pricingFormulas).where(eq(pricingFormulas.id,id)))[0].isActive).toBe(false);
  else expect(await db.select().from(formulaTemplates).where(eq(formulaTemplates.id,id))).toHaveLength(0);
});
