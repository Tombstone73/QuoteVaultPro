import {afterAll,expect,jest,test} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {createRequire} from 'node:module';
import {drizzle} from 'drizzle-orm/pg-proxy';
import {auditLogs} from '@shared/schema';
import type {AssistantOperatorTrustedContext} from '../services/assistant/operatorRuntime';

const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite');
const fixture=new DatabaseSync(':memory:');
afterAll(()=>fixture.close());
const selects=drizzle(async(sql,params)=>{
  if(!sql.startsWith('select ')) throw Error('Unexpected write');
  const values:unknown[]=[];
  const q=fixture.prepare(sql.replace(/\$(\d+)/g,(_m,i)=>{const p=params[+i-1];values.push(typeof p==='boolean'?Number(p):p);return '?';}));
  q.setReturnArrays(true);return {rows:q.all(...values)};
});
const audit=jest.fn(async (_row:unknown)=>{});
jest.unstable_mockModule('../db',()=>({db:{select:selects.select.bind(selects),insert:(table:unknown)=>{
  if(table!==auditLogs)throw Error('Unexpected insert');return {values:audit};
}},pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));

test('only an existing staff member reporting an owned order creates dialog history; dispatch has no telemetry writer',async()=>{
  fixture.exec(`create table users(id text,last_active_org_id text); create table organizations(id text,slug text,delete_state text,is_archived integer);
    create table user_organizations(user_id text,organization_id text,role text,is_active integer,is_default integer);
    create table orders(id text, organization_id text, order_number text);
    insert into users values('staff',null),('unassigned',null); insert into organizations values('org','org','active',0);
    insert into user_organizations values('staff','org','employee',1,0); insert into orders values('mine','org','31'),('foreign','other','72');`);
  const {registerOrderRoutes}=await import('../routes/orders.routes');
  const {staffOperationsFor}=await import('../operations');
  const app=express();app.use(express.json());
  const auth:express.RequestHandler=(req,res,next)=>{const id=req.header('x-fixture-user');if(!id){res.sendStatus(401);return;}Object.assign(req,{user:{id,firstName:'Staff',accountType:'INTERNAL_USER'}});next();};
  await registerOrderRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,isAdminOrOwner:auth});
  const post=(id:string)=>request(app).post(`/api/orders/${id}/traveler-print`);
  await post('mine').expect(401);
  await post('mine').set('x-fixture-user','unassigned').expect(409);
  await post('foreign').set('x-fixture-user','staff').expect(404);
  expect(audit).not.toHaveBeenCalled();
  await post('mine').set('x-fixture-user','staff').send({userId:'forged',actionType:'PRINTED'}).expect(200,{success:true,data:{success:true}});
  expect(audit.mock.calls).toEqual([[{organizationId:'org',userId:'staff',userName:'Staff',actionType:'PRINT',entityType:'order',entityId:'mine',entityName:'31',description:'Browser reported opening the print dialog for order traveler 31'}]]);
  expect(fixture.prepare('select count(*) n from user_organizations').get().n).toBe(1);
  expect(fixture.prepare("select last_active_org_id from users where id='staff'").get().last_active_org_id).toBeNull();
  const registry=staffOperationsFor(app), coverage=registry.coverage();
  expect(coverage.flatMap(op=>op.transports).some(t=>t.path.endsWith('/traveler-print'))).toBe(false);
  expect(coverage.find(op=>op.id==='orders.traveler')?.transports).toEqual([{method:'GET',path:'/api/orders/:orderId/traveler'}]);
  const actor={organizationId:'org',userId:'staff',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  for(const operation of ['orders.travelerPrint','/api/orders/mine/traveler-print']) {
    const result=await gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:{orderId:'mine'}},context:{scope:actor,actor,permissions:actor.permissions,context:{entityType:'order',entityId:'mine'}} as unknown as AssistantOperatorTrustedContext});
    expect(result.status).toBe('rejected');
  }
  expect(audit).toHaveBeenCalledTimes(1);
});
