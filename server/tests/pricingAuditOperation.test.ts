import {expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {staffOperationsFor} from '../operations';

const rows = jest.fn(async () => []);
jest.unstable_mockModule('../db',()=>({db:{select:()=>({from:()=>({where:()=>({orderBy:rows})})})}}));

test('the staff pricing audit and its operation share the tenant projection and admin gate',async()=>{
  const {registerPricingAuditRoutes}=await import('../routes/pricingAudit.routes');
  const app=express();
  const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:'user'},organizationId:'shop',orgRole:'admin'});next();};
  registerPricingAuditRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth});
  const actor={userId:'user',organizationId:'shop',organizationRole:'admin',permissions:[]};
  const registry=staffOperationsFor(app);
  const native=await request(app).get('/api/admin/pricing-audit').expect(200);
  const result=await registry.read('pricing.audit',actor,{});
  expect(result).toEqual({...native.body,generatedAt:expect.any(String)});
  expect(native.body.organizationId).toBe('shop');
  await expect(registry.read('pricing.audit',{...actor,organizationRole:'employee'},{})).rejects.toMatchObject({status:404});
  await expect(registry.read('pricing.audit',actor,{organizationId:'foreign'})).rejects.toMatchObject({status:400});
  expect(rows).toHaveBeenCalledTimes(2);
});
