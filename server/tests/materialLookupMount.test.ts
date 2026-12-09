import {expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {staffOperationsFor} from '../operations';

jest.unstable_mockModule('../db',()=>({db:{},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));
const {materialMutationService} = await import('../services/materialMutation.service');
const {materialFamilyCreationService} = await import('../services/materialFamilyCreation.service');
const {registerOrderRoutes} = await import('../routes/orders.routes');
const {createCleanCapabilityGateway} = await import('../services/assistant/cleanCapabilityGateway');

test('exact lookup uses the same tenant and bounded family/material projection on HTTP and chat',async()=>{
  const id='14879940-214f-4270-b9bc-c9a2355aec41';
  const row={id,name:'Paper',materialFamilyId:null,vendorCost:120};
  const find=jest.spyOn(materialMutationService,'findByExactName').mockImplementation(async(org,name)=>org==='one' && name==='Paper'?row as never:null as never);
  const family=jest.spyOn(materialFamilyCreationService,'findFamilyByExactName').mockResolvedValue(null as never);
  try {
    const app=express(),auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:'one',orgRole:'employee',user:{id:'staff'}});next();};
    await registerOrderRoutes(app,{isAuthenticated:auth,isAdmin:auth,isAdminOrOwner:auth,tenantContext:auth});
    const args={materialName:'Paper',familyName:'Missing'};
    const http=await request(app).get('/api/materials').query(args).expect(200);
    expect(http.body.data).toEqual({material:{id,name:'Paper',materialFamilyId:null},family:null});
    const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
    const read=(organizationId:string)=>gateway.execute({toolName:'application.dispatch',arguments:{operation:'materials.lookup',arguments:args},context:{scope:{organizationId,userId:'staff'},actor:{userId:'staff',organizationRole:'employee'},permissions:['assistant.internal_staff']} as any});
    expect((await read('one')).result?.data).toEqual(http.body.data);
    expect((await read('two')).result?.data).toEqual({material:null,family:null});
    await request(app).get('/api/materials').query({...args,organizationId:'two'}).expect(400);
  } finally {find.mockRestore();family.mockRestore();}
});
