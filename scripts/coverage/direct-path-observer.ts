import express from 'express';
import {AsyncLocalStorage} from 'node:async_hooks';
import {appendFileSync} from 'node:fs';
import {afterAll,expect} from '@jest/globals';
import {StaffOperationRegistry} from '../../server/operations';

// Installed only in the disposable cohort suite. Observe, do not replace returns.
const router:any=express.Router,route=router.route,als=new AsyncLocalStorage<any>(),undo:Function[]=[],sites=new WeakMap<object,string>();
router.route=function(...args:any[]){const r=route.apply(this,args),at=new Error().stack?.replaceAll('\\','/').match(/\/(server\/routes\/[^():]+\.ts:\d+):\d+/)?.[1];if(at)sites.set(r,at);return r;};
const application:any=express.application,handle=application.handle;
application.handle=function(req:any,res:any,next:any){const trace:any={test:expect.getState().currentTestName,calls:[]};res.once('finish',()=>{const path=req.route?.path,at=sites.get(req.route);if(!at||!(/^\/api\/(inbound-orders|prepress)\//.test(path)||path==='/api/assistant/plans/:id/confirmations'||path?.endsWith('/confirmations')))return;
  appendFileSync(process.env.PH_DIRECT_PATH_OUTPUT!,JSON.stringify({...trace,at,transport:`${req.method} ${path}`,status:res.statusCode,selectors:Object.fromEntries(['limit','sourceKind','tag','artworkSide'].filter(k=>req.body?.[k]!==undefined).map(k=>[k,req.body[k]]))})+'\n');});return als.run({req,trace},()=>handle.call(this,req,res,next));};
for(const method of ['read','preview','execute'] as const){const proto:any=StaffOperationRegistry.prototype,original=proto[method];proto[method]=async function(...args:any[]){const s=als.getStore();if(!s)return original.apply(this,args);
  const [id,actor,input,tx]=args,call={method,id,principal:!!actor.userId&&!!actor.organizationId&&actor.userId===s.req.user?.id&&actor.organizationId===s.req.organizationId,role:actor.organizationRole,keys:Object.keys(input??{}).sort(),selector:Object.fromEntries(['sourceKind','tag','artworkSide','limit'].filter(k=>input?.[k]!==undefined).map(k=>[k,input[k]])),inTransaction:!!tx,completed:false,matched:Object.fromEntries(Object.entries({...s.req.params,...s.req.body}).map(([k,v])=>[k,input?.[k]===v]))};
  s.trace.calls.push(call);const out=await original.apply(this,args);call.completed=true;return out;};undo.push(()=>{proto[method]=original;});}
afterAll(()=>{router.route=route;application.handle=handle;for(const reset of undo)reset();});
