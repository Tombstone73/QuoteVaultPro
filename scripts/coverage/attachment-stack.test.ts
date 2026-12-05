import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {tenantContext} from '../../server/tenantContext';
import {observedAttachmentStack} from './attachment-stack.mjs';
import {compare} from './check-staff-surface.mjs';

test('tenant guard attachment requires the exported closure at the exact slot, not a matching layer name',()=>{
  const app=express(),auth=()=>{},admin=()=>{};
  app.get('/case',auth,tenantContext,admin,(_req,res)=>res.end());
  const {stack}=app._router.stack.find((l:any)=>l.route?.path==='/case').route;
  const row={method:'GET',path:'/case',at:'fixture.ts:1',allocation:'fixture.ts:1',guards:['auth','tenantContext','admin'],expectedStack:['auth','tenantContext','admin','<anonymous>']};
  const check=(layers:any[],at=row.at)=>compare({routes:[row],issues:[]},{contracts:[],paths:['GET /case'],unresolved:[],runtimeSites:[{transport:'GET /case',at,stack:observedAttachmentStack(layers,tenantContext)}]}).integrityErrors;
  assert.deepEqual(check(stack),[]);
  for(const name of ['<anonymous>','tenantContext','binding:server/tenantContext.ts#tenantContext']){
    assert.match(check([stack[0],{name,handle:()=>{}},...stack.slice(2)]).join(),/differs/);
  }
  assert.match(check([stack[0],stack[2],stack[1],stack[3]]).join(),/differs/);
  assert.match(check(stack,'fixture.ts:2').join(),/differs/);
});
