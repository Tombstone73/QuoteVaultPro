import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { organizations, users, userOrganizations, organizationAiSettings, productPlanningAiSuggestions, productPlanningWorkItems, bugReports } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, staffOperationsFor } from '../operations';
import { z } from 'zod';
import { registerProductPlanningRoutes } from '../routes/productPlanning.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import type { AiProviderRequest } from '../services/ai/providers/AiProviderAdapter';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { planningSubmissionResult } from '../services/productPlanningProviderSubmissions';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

const url=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!url || url!==process.env.DATABASE_URL || !['127.0.0.1','localhost','[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback database required');

async function fixture() {
  const organizationId=randomUUID(),userId=randomUUID();
  await db.insert(organizations).values({id:organizationId,name:'Synthetic planning',slug:organizationId});
  await db.insert(users).values({id:userId,role:'admin'});
  await db.insert(userOrganizations).values({organizationId,userId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,isEnabled:true,assistantEnabled:true,mode:'printershero_managed'});
  const actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,user:{id:userId},orgRole:'admin'});next();};
  const app=express();app.use(express.json());
  const calls: AiProviderRequest[]=[];
  const control={fail:false,enabled:true,wait:async()=>{}};
  const send=async (req:AiProviderRequest)=>{calls.push(req);await control.wait();if(control.fail)throw Error('Synthetic lost acknowledgement');return {provider:'openai',model:'mock',rawText:JSON.stringify({suggestedApproach:'Review the fixture',risks:[],dependencies:[],validationChecklist:['Test'],deploymentConsiderations:[]}),requestMetadata:{}};};
  registerProductPlanningRoutes(app,{isAuthenticated:identity,tenantContext:identity,assertInternalUser:()=>true,planningProvider:{provider:{generateJson:send,generateTriageBrief:send,generateBugReview:send},resolve:async()=>({enabled:control.enabled,provider:'openai',model:'mock',endpoint:'https://unused.invalid',apiKey:'fixture-only-not-for-storage',mode:'printershero_managed',source:'settings',settings:null,feature:'feature_review'})}});
  registerAssistantExecutionRoutes(app,{isAuthenticated:identity,tenantContext:identity});
  const registry=staffOperationsFor(app), gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const http=request(app), base='/api/product-planning/work-items';
  const {body}=await http.post(base).send({title:'Synthetic item'}).expect(201);
  const id=body.data.id as string,op='productPlanning.generateImplementationNotes';
  const go=(name=op,args:Record<string,unknown>={id})=>dispatchNativeGoFixture(app,gateway,actor,name,args);
  const jobs=async()=>(await db.execute(sql`select * from product_planning_provider_submissions where organization_id=${organizationId}`)).rows;
  return {calls,control,actor,registry,http,id,op,go,jobs,native:()=>http.post(`${base}/${id}/generate-implementation-notes`).send({})};
}

test('one committed provider claim across HTTP and GO; scoped immutable request and no speculative send',async()=>{
  const f=await fixture();
  const review=await f.go();
  expect(f.calls).toHaveLength(0);expect(await f.jobs()).toHaveLength(0);
  await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await f.registry.execute(f.op,f.actor,{id:f.id},tx);throw Error('rollback');}))).rejects.toThrow('rollback');
  expect(await f.jobs()).toHaveLength(0);expect(f.calls).toHaveLength(0);
  let started!:()=>void,release!:()=>void;
  const sending=new Promise<void>(r=>started=r),gate=new Promise<void>(r=>release=r);
  f.control.wait=async()=>{started();await gate;};
  const first=review.go().then(r=>r);
  try { await sending;expect((await f.jobs())[0].state).toBe('claimed');await f.native().expect(409); } finally { release(); }
  expect((await first).status).toBe(200);await review.go().expect(200);
  const duplicate=await f.native().expect(201);expect(duplicate.body.data.source).toBe('live_ai');
  expect(f.calls).toHaveLength(1);
  const [job]=await f.jobs();expect(job).toMatchObject({organization_id:f.actor.organizationId,actor_user_id:f.actor.userId,operation:f.op,state:'succeeded',input:{id:f.id},provider_request:{system:f.calls[0].system,user:f.calls[0].user,model:'mock',promptVersion:f.calls[0].promptVersion}});
  expect(JSON.stringify(job)).not.toContain('fixture-only-not-for-storage');
  expect(await db.select().from(productPlanningAiSuggestions).where(eq(productPlanningAiSuggestions.workItemId,f.id))).toHaveLength(1);
  for(const actor of [{...f.actor,userId:randomUUID()},{...f.actor,organizationId:randomUUID()}]) await expect(planningSubmissionResult(actor,String(job.id))).rejects.toMatchObject({status:404});
});

test('deactivation after staging prevents the provider claim even when the membership role is unchanged',async()=>{
  const f=await fixture();
  await expect(withOperationalEventScope(async()=>{
    await db.transaction(tx=>f.registry.execute(f.op,f.actor,{id:f.id},tx));
    await db.update(userOrganizations).set({isActive:false}).where(eq(userOrganizations.userId,f.actor.userId));
  })).rejects.toMatchObject({status:403});
  expect(f.calls).toHaveLength(0);
  expect(await f.jobs()).toMatchObject([{state:'queued',claimed_at:null}]);
});

test('stale review cannot send; ambiguous provider result is durable and never automatically retried',async()=>{
  const f=await fixture(),stale=await f.go();
  await f.http.patch(`/api/product-planning/work-items/${f.id}`).send({title:'Changed since review'}).expect(200);
  expect((await stale.go()).status).not.toBe(200);expect(f.calls).toHaveLength(0);
  f.control.fail=true;await f.native().expect(409);await f.native().expect(409);
  expect(await f.jobs()).toMatchObject([{state:'uncertain',result:null}]);expect(f.calls).toHaveLength(1);
  expect(await db.select().from(productPlanningAiSuggestions).where(eq(productPlanningAiSuggestions.workItemId,f.id))).toHaveLength(0);
});

test('typed reset challenge belongs to human GO, not proposal input; reset stays tenant scoped',async()=>{
  const f=await fixture(),other=await fixture(),phrase='RESET PRODUCT PLANNING';
  await expect(f.registry.preview('productPlanning.reset',f.actor,{confirmation:phrase})).rejects.toMatchObject({status:400});
  await expect(db.transaction(tx=>f.registry.execute('productPlanning.reset',f.actor,{},tx))).rejects.toMatchObject({status:403});
  const review=await f.go('productPlanning.reset',{});
  await review.go().expect(400);await review.go({humanChallenge:'reset'}).expect(400);
  const rows=(id:string)=>db.select().from(productPlanningWorkItems).where(eq(productPlanningWorkItems.id,id));
  expect(await rows(f.id)).toHaveLength(1);await review.go({humanChallenge:phrase}).expect(200);
  expect(await rows(f.id)).toHaveLength(0);expect(await rows(other.id)).toHaveLength(1);
});

test('an independently registered operation binds its own challenge to saved review and GO',async()=>{
  const f=await fixture(), op='fixture.close', phrase='CLOSE FIXTURE';
  let writes=0;
  f.registry.register(defineStaffProtected({id:op,version:'1',description:'Close a fixture',effects:['Close fixture'],transports:[{method:'POST',path:'/api/test/fixture/close'}],
    input:z.object({}).strict(),available:()=>true,authorize:()=>{},humanChallenge:{kind:'type_phrase',phrase},
    preview:()=>({revision:'1',summary:'Close fixture',details:{}}),execute:()=>++writes}));
  await expect(f.registry.preview(op,f.actor,{humanChallenge:phrase})).rejects.toMatchObject({status:400});
  const review=await f.go(op,{});
  expect(review.plan.preview.nativeReview.humanChallenge).toEqual({kind:'type_phrase',phrase});
  await review.go().expect(400);await review.go({humanChallenge:'RESET PRODUCT PLANNING'}).expect(400);expect(writes).toBe(0);
  await review.go({humanChallenge:phrase}).expect(200);expect(writes).toBe(1);
});

test('all provider transports and aliases retain native results with provider disabled',async()=>{
  const f=await fixture(); f.control.enabled=false;
  const p='/api/product-planning', item=`${p}/work-items/${f.id}`, csv='Title,Module\nSynthetic,Core';
  const batch=(await f.http.post(`${p}/import/csv/commit`).send({csv}).expect(201)).body.data.batch.id;
  const [bug]=await db.insert(bugReports).values({orgId:f.actor.organizationId,createdByUserId:f.actor.userId,createdByEmail:'fixture@example.test',referenceNumber:`B-${Date.now()}`,title:'Synthetic bug',description:'Test',type:'bug',severity:'high',status:'open',url:'/test',userAgent:'jest'}).returning();
  for(const path of [`${item}/ai/analyze`,`${item}/ai-review`,`${item}/generate-implementation-notes`,`${item}/suggest-epic`,`${p}/ai/analyze-backlog`,`${p}/ai/suggest-epics`,`${p}/ai/go-live-readiness`,`${p}/ai/backlog-health`,`${p}/roadmap/analyze`,`${p}/import/csv/ai-review`,`${p}/imports/${batch}/analyze`,`/api/bug-reports/${bug.id}/product-planning-summary`]) {
    const response=await f.http.post(path).send(path.includes('/csv/')?{csv}:{});
    expect({path,status:response.status,source:response.body.data?.source}).toEqual({path,status:201,source:'rule_based_fallback'});
  }
  const jobs=await f.jobs();expect(jobs).toHaveLength(11);expect(f.calls).toHaveLength(0);
  const status=await f.http.get(`${p}/provider-submissions`).expect(200);expect(status.body.data).toHaveLength(11);
  expect(status.body.data.every((r:{state:string})=>r.state==='succeeded')).toBe(true);
});
