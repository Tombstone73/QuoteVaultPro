import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {assistantContextEnvelopeSchema} from '@shared/assistantContracts';
import {staffActorFromRequest, staffOperationsFor, type StaffOperationActor} from '../../operations';
import {createCleanCapabilityGateway} from '../../services/assistant/cleanCapabilityGateway';
import {dispatchNativeGoFixture} from './nativeGoFixture';

type Args = Record<string, unknown>;
type Call = {id:string; actor:ReturnType<typeof identity>; input:unknown; result?:unknown};
const json = (v:unknown) => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
const identity = (a:StaffOperationActor) => ({org:a.organizationId,user:a.userId,role:a.organizationRole,grants:[...a.permissions].sort()});

// Dedicated serial app per fixture. Observe only this registry, never substitute a result.
export function nativeSiteWitness() {
  const app=express(), registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const allocations=new WeakMap<object,string>(), bindings=new Map<string,string>();
   type Site={at:string|undefined;transport:string;selector:unknown;actor:ReturnType<typeof identity>|null};
  let calls:Call[]=[], previews:Call[]=[], routes:Site[]=[];
  const normalize=(value:unknown)=>JSON.parse(JSON.stringify(value,(_key,v)=>typeof v==='string'?(bindings.get(v)??v):v));
  app.use(express.json(),(req,res,next)=>{res.once('finish',()=>routes.push({at:allocations.get(req.route),transport:`${req.method} ${req.baseUrl}${req.route?.path}`,actor:req.organizationId&&req.orgRole?identity(staffActorFromRequest(req)):null,selector:normalize({params:req.params,query:req.query,body:req.body??{}})}));next();});
  function capture(id:string, actor:StaffOperationActor, input:unknown) {
    const call:Call={id,actor:identity(actor),input:json(input)}; calls.push(call); return call;
  }
  const read=registry.read.bind(registry), execute=registry.execute.bind(registry);
  registry.read=async (...args)=>{const call=capture(...args);const value=await read(...args);call.result=json(value);return value;};
  const readWithReceipt=registry.readWithReceipt.bind(registry);
  registry.readWithReceipt=async (...args)=>{const before=calls.length;const value=await readWithReceipt(...args);if(calls.length===before)capture(...args).result=json(value.data);return value;};
  registry.execute=async (...args)=>{const call=capture(args[0],args[1],args[2]);const value=await execute(...args);call.result=json(value);return value;};
  const preview=registry.preview.bind(registry);
  registry.preview=async(...args)=>{previews.push({id:args[0],actor:identity(args[1]),input:json(args[2])});return preview(...args);};
  const reset=()=>{calls=[];routes=[];previews=[];};
  function only<T>(values:T[],label:string) { assert.equal(values.length,1,`expected one ${label}`);return values[0]; }
  function match(native:Call, chat:Call, actor:StaffOperationActor, operation:string,args:Args) {
    assert.equal(native.id,operation,'native target'); assert.equal(chat.id,operation,'chat target');
    assert.deepEqual(native.actor,identity(actor),'native actor');assert.deepEqual(chat.actor,native.actor,'chat actor');
    assert.deepEqual(native.input,json(args),'native arguments');assert.deepEqual(chat.input,native.input,'chat arguments');
  }
  const dispatch=async(actor:StaffOperationActor,operation:string,args:Args)=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{
    scope:{organizationId:actor.organizationId,userId:actor.userId},actor:{...actor,permissions:[...actor.permissions],email:null,ipAddress:null,userAgent:null},permissions:[...actor.permissions],
    correlationId:randomUUID(),conversationId:randomUUID(),goal:'Inspect fixture',context:assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Fixture',capturedAt:new Date().toISOString(),unsavedChanges:false})}});
  function evidence(site:Site,native:Call,behavior:'read'|'persisted-write'|'denial') {
    assert.ok(site.at,'native Express allocation missing');assert.deepEqual(site.actor,native.actor,'HTTP tenant principal');
    return {at:site.at,transport:site.transport,operation:native.id,role:native.actor.role,behavior,selector:site.selector};
  }
  return {app,dispatch,bind(id:string,name:string){bindings.set(id,`$${name}`);},
    async mount(register:()=>Promise<void>){
      const router=express.Router as any, original=router.route;
      router.route=function(this:any,...args:unknown[]){const r=original.apply(this,args);
        const at=new Error().stack?.replaceAll('\\','/').match(/\/(server\/routes\/[^():\n]+\.ts:\d+):\d+/)?.[1];if(at)allocations.set(r,at);return r;};
      try {await register();}finally{router.route=original;}
    },
    async denied<T>(http:()=>request.Test,actor:StaffOperationActor,operation:string,args:Args,state:()=>Promise<T>){
      const before=await state();reset();await http().expect(403);const native=only(calls,'denied writer'),site=only(routes,'native denial');
      assert.deepEqual(await state(),before,'HTTP denial wrote rows');reset();const chat=await dispatch(actor,operation,args);
      assert.equal(chat.status,'permission_denied');match(native,only(previews,'denied chat preview'),actor,operation,args);
      assert.equal(calls.length,0);assert.deepEqual(await state(),before,'chat denial wrote rows');return evidence(site,native,'denial');
    },
    async inspect(http:()=>request.Test,actor:StaffOperationActor,operation:string,args:Args,oracle:(v:any)=>void,projection:'data'|'body'='data') {
      reset();const res=await http().expect(200), native=only(calls,'native read'), transport=only(routes,'native request');
      assert.equal(native.id,operation,'native target');assert.deepEqual(native.actor,identity(actor),'native actor');assert.deepEqual(native.input,json(args),'native arguments');
      const payload=projection==='body'?res.body:res.body.data;
      assert.ok(payload!=null,'missing response'); oracle(payload);assert.deepEqual(payload,native.result,'native response');
      reset();const chat=await dispatch(actor,operation,args); match(native,only(calls,'chat read'),actor,operation,args);
      assert.equal(chat.status,'succeeded'); assert.deepEqual(json(chat.result?.data),payload,'chat projection');
      return evidence(transport,native,'read');
    },
    async change<T>(http:()=>request.Test,actor:StaffOperationActor,operation:string,args:Args, state:()=>Promise<T>, restore:()=>Promise<void>, oracle:(v:T)=>void, response?:(browser:any,result:any)=>void) {
      const before=await state();reset();const httpResult=await http().expect(200);const native=only(calls,'native execute'),transport=only(routes,'native request');
      response?.(httpResult.body,native.result);
      const after=await state();oracle(after);assert.notDeepEqual(after,before,'native write missing');
      await restore();assert.deepEqual(await state(),before,'fixture restoration');reset();
      const plan=await dispatchNativeGoFixture(app,gateway,actor,operation,args);
      assert.deepEqual(await state(),before,'preview wrote rows');assert.equal(calls.length,0,'preview executed operation');
      const confirmed=await plan.go().expect(200);assert.equal(confirmed.body.data.result.status,'succeeded');match(native,only(calls,'confirmed execution'),actor,operation,args);
      assert.deepEqual(await state(),after,'persisted GO effect');const replay=await plan.go();assert.equal(replay.status,200,`${operation} replay: ${JSON.stringify(replay.body.error)}`);
      assert.deepEqual(replay.body.data.result,confirmed.body.data.result,'receipt replay changed result');assert.equal(calls.length,1,'receipt replay executed again');assert.deepEqual(await state(),after,'receipt replay wrote rows');
      return evidence(transport,native,'persisted-write');
    }};
}
