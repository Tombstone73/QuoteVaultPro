import express from 'express';
import request from 'supertest';
import { beforeAll, expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';

const stored = {id:'formula',name:'Flat goods',expression:'unitCost * sheets',config:{unitCost:12.345},isActive:true};
const product = {id:'linked',name:'Poster',costPerUnit:'12.345'};
const template = {id:'template',name:'Shop template',formula:stored.expression,isActive:true};
const secondTemplate = {id:'second-template',name:'Z fold template',formula:'1'.repeat(8001),isActive:true};
const audit:unknown[]=[];
const writes:unknown[]=[];
const tx = {insert:()=>({values:async(v:unknown)=>{audit.push(v);}})};
jest.unstable_mockModule('../db',()=>({db:{transaction:(run:(t:typeof tx)=>unknown)=>run(tx)}}));
jest.unstable_mockModule('../storage/shared.repo',()=>({SharedRepository:class {
  async getPricingFormulaById(org:string,id:string){return org==='shop'&&id===stored.id?stored:undefined;}
  async getPricingFormulaWithProducts(org:string,id:string){return await this.getPricingFormulaById(org,id)?{formula:stored,products:[product]}:null;}
  async getFormulaTemplateById(org:string,id:string){return org==='shop'?[template,secondTemplate].find(row=>row.id===id):undefined;}
  async getAllFormulaTemplates(org:string){return org==='shop'?[template,secondTemplate]:[];}
  async getProductsByFormulaTemplate(){return [product];}
  async getPricingFormulas(){return [stored];}
  async updatePricingFormula(org:string,id:string,patch:unknown){writes.push({org,id,patch});return {...stored,...(patch as object)};}
  async deleteFormulaTemplate(org:string,id:string){writes.push({org,id});}
}}));
jest.unstable_mockModule('../services/assistant/assistantToolAdapters',()=>({createStage2AssistantToolAdapters:()=>({})}));
const app=express(); app.use(express.json());
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:'staff'},orgRole:req.get('role')??'admin',organizationId:req.get('org')??'shop'});next();};
const admin:express.RequestHandler=(req,res,next)=>{if(req.orgRole==='admin')next();else res.sendStatus(403);};
beforeAll(async()=>{
  const {registerPricingRoutes}=await import('../routes/pricing.routes');
  registerPricingRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:admin});
});

test('staff pricing endpoints preserve stored costs and editor expression, tenant scope, and transactional actor audit',async()=>{
  const path='/api/pricing-formulas/formula';
  expect((await request(app).get(`${path}/products`).set('role','employee').expect(200)).body).toEqual({formula:stored,products:[product]});
  await request(app).get(path).set('org','other').expect(404);
  await request(app).delete('/api/formula-templates/template').set('role','employee').expect(403);
  const patch={expression:'existing staff editor',organizationId:'forged'};
  await request(app).patch(path).send(patch).expect(400);
  await request(app).patch(path).send({name:'Changed'}).expect(200);
  expect(writes).toContainEqual({org:'shop',id:'formula',patch:{name:'Changed'}});
  expect(audit).toContainEqual(expect.objectContaining({userId:'staff',organizationId:'shop',oldValues:stored,newValues:{...stored,name:'Changed'}}));
  await request(app).delete('/api/formula-templates/template').expect(200);
  expect(audit).toContainEqual(expect.objectContaining({actionType:'DELETE',oldValues:template,newValues:null}));
});

test('gateway dispatch reads and prepares concrete reviews but cannot write, evaluate, supply a tenant, or assume admin',async()=>{
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  const call=(operation:string,args:object,role='admin',org='shop',toolName='application.dispatch')=>gateway.execute({toolName,arguments:toolName==='application.inspect'?{operation}:{operation,arguments:args},context:{scope:{organizationId:org,userId:'staff'},actor:{userId:'staff',organizationRole:role},permissions:['assistant.internal_staff']} as never});
  const start=[audit.length,writes.length];
  expect(await call('pricing.formula_products',{id:'formula'},'employee')).toMatchObject({status:'succeeded',result:{data:{formula:stored,products:[product]}}});
  expect(await call('pricing.edit_formula',{},'admin','shop','application.inspect')).toMatchObject({result:{data:{choices:{activeRecords:[{id:'formula',name:stored.name}]}}}});
  for(const [operation,args,after] of [
    ['pricing.delete_formula',{id:'formula'},{...stored,isActive:false}],
    ['pricing.delete_template',{id:'template'},null],
    ['pricing.edit_formula',{id:'formula',patch:{name:'Updated'}},{...stored,name:'Updated'}],
  ] as const){
    expect(await call(operation,args)).toMatchObject({status:'succeeded',presentation:{cards:[{kind:'action_proposal',plan:{snapshot:{preview:{details:{after,products:[{id:product.id,name:product.name}]}}}}}]}});
  }
  for(const patch of [{expression:'custom'},{config:{unitCost:1}},{organizationId:'elsewhere'}])expect((await call('pricing.edit_formula',{id:'formula',patch})).status).toBe('rejected');
  expect((await call('pricing.delete_formula',{id:'formula'},'employee')).status).toBe('rejected');
  expect((await call('pricing.inspect_template',{id:'template'},'employee')).status).toBe('rejected');
  expect((await call('pricing.delete_formula',{id:'formula'},'admin','other')).status).toBe('rejected');
  expect([audit.length,writes.length]).toEqual(start);
});

test('V3 pages authorized template metadata and returns a bounded expression only on detail',async()=>{
  const operations = staffOperationsFor(app);
  const owner = {userId:'staff',organizationId:'shop',organizationRole:'owner',permissions:['assistant.internal_staff']};
  const first = await operations.readForMcp('pricing.list_templates',owner,{limit:1});
  expect(first.data).toEqual({items:[{id:template.id,name:template.name,isActive:true}],total:2,nextOffset:1});
  expect((await operations.readForMcp('pricing.list_templates',owner,{offset:1,limit:1})).data)
    .toEqual({items:[{id:secondTemplate.id,name:secondTemplate.name,isActive:true}],total:2,nextOffset:null});
  expect((await operations.readForMcp('pricing.inspect_template',owner,{id:template.id})).data)
    .toMatchObject({formula:template.formula,formulaOmittedForLength:false});
  expect((await operations.readForMcp('pricing.inspect_template',owner,{id:secondTemplate.id})).data)
    .toMatchObject({formula:null,formulaOmittedForLength:true});
  await expect(operations.readForMcp('pricing.list_templates',owner,{limit:26})).rejects.toThrow();
  await expect(operations.readForMcp('pricing.inspect_template',{...owner,organizationRole:'employee'},{id:template.id})).rejects.toThrow();
  await expect(operations.readForMcp('pricing.inspect_template',{...owner,organizationId:'other'},{id:template.id})).rejects.toThrow();
  expect(await operations.read('pricing.list_templates',owner,{})).toEqual([template,secondTemplate]);
});
