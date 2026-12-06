import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {tenantContext,existingTenantContext} from '../../server/tenantContext';
import {observedAttachmentStack} from './attachment-stack.mjs';
import {compare} from './check-staff-surface.mjs';

for(const [name,guard,other] of [['tenantContext',tenantContext,existingTenantContext],['existingTenantContext',existingTenantContext,tenantContext]] as const)test(`${name} requires its own exported closure at the exact slot`,()=>{
  const app=express(),auth=()=>{},admin=()=>{};
  app.get('/case',auth,guard,admin,(_req,res)=>res.end());
  const {stack}=app._router.stack.find((l:any)=>l.route?.path==='/case').route;
  const row={method:'GET',path:'/case',at:'fixture.ts:1',allocation:'fixture.ts:1',guards:['auth',name,'admin'],expectedStack:['auth',name,'admin','<anonymous>']};
  const check=(layers:any[],at=row.at)=>compare({routes:[row],issues:[]},{contracts:[],paths:['GET /case'],unresolved:[],runtimeSites:[{transport:'GET /case',at,stack:observedAttachmentStack(layers,tenantContext,existingTenantContext)}]}).integrityErrors;
  assert.deepEqual(check(stack),[]);
  assert.match(check([stack[0],{name:stack[1].name,handle:other},...stack.slice(2)]).join(),/differs/);
  assert.throws(()=>observedAttachmentStack(stack,guard,guard),/Distinct/);
  for(const label of ['<anonymous>',name,'binding:server/tenantContext.ts#'+name]){
    assert.match(check([stack[0],{name:label,handle:()=>{}},...stack.slice(2)]).join(),/differs/);
  }
  assert.match(check([stack[0],stack[2],stack[1],stack[3]]).join(),/differs/);
  assert.match(check(stack,'fixture.ts:2').join(),/differs/);
});
