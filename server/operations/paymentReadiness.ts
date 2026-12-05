import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Express, RequestHandler } from 'express';
import { db } from '../db';
import { defineStaffRead, staffActorFromRequest, staffOperationsFor, StaffOperationError, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { registerDurableProviderSubmission } from '../services/productPlanningProviderSubmissions';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

export function paymentReadinessCheck<T>(app:Express, guards:RequestHandler[], options:{
  id:string; path:string; summary:string;
  prepare:(org:string,tx?:StaffOperationTransaction)=>Promise<{target:unknown;local:object;needsProbe:boolean;finish:()=>Promise<T>}>;
  project:(native:T)=>object;
}) {
  const ops=staffOperationsFor(app), checkId=options.id+'.check', checkPath=options.path+'/checks';
  const browser=new WeakMap<object,()=>Promise<T>>();
  const requestId=z.string().uuid();
  ops.register(defineStaffRead({id:options.id, description:`Inspect local settings without contacting Stripe, or supply the requestId of your confirmed ${checkId} to read its result.`,
    transports:[{method:'GET',path:options.path}], input:z.object({requestId:requestId.optional()}).strict(), available:()=>true,authorize:()=>{},
    async read(a,input){
      if(input.requestId){
        const {rows:[row]}=await db.execute(sql`select state,result,finished_at from product_planning_provider_submissions where organization_id=${a.organizationId} and actor_user_id=${a.userId} and operation=${checkId} and input->>'requestId'=${input.requestId} order by created_at desc,id limit 1`);
        if(!row)throw new StaffOperationError(404,'Readiness check not found.');
        return {requestId:input.requestId,state:row.state,checkedAt:row.finished_at,result:row.state==='succeeded'?row.result:null};
      }
      const prepared=await options.prepare(a.organizationId);
      const projection={...prepared.local,source:'local configuration',requiresProviderLookup:prepared.needsProbe};
      browser.set(projection,prepared.finish);
      return projection;
    }}));
  registerDurableProviderSubmission(ops,{id:checkId,description:options.summary,transports:[{method:'POST',path:checkPath}],input:z.object({requestId}).strict(),
    available:hasCurrentStaffMembership,effects:[`Record a readiness check; after commit it may retrieve the linked Stripe account. Read ${options.id} with the same requestId for the result.`],
    async prepare(a,input,tx){
      const p=await options.prepare(a.organizationId,tx);
      return {revision:fingerprint([a.organizationId,a.userId,checkId,input.requestId,p.target,p.local,p.needsProbe]),
        request:{provider:p.needsProbe?'stripe':null,model:null,mode:'payment_readiness',promptVersion:'1',enabled:p.needsProbe},
        finish:async()=>{const safe=options.project(await p.finish());return async()=>safe;}};
    }});
  const failure=(res:import('express').Response,e:unknown)=>res.status(e instanceof StaffOperationError?e.status:503).json({success:false,error:e instanceof StaffOperationError?e.message:'Payment readiness unavailable.'});
  app.get(options.path,...guards,async(req,res)=>{
    try {
      const result=await ops.read(options.id,staffActorFromRequest(req),req.query);
      // The browser's existing GET is an explicit refresh. Never run its finish callback from registry reads or history.
      const finish=browser.get(result as object);
      return res.json({success:true,data:finish?await finish():result});
    } catch(e){return failure(res,e);}
  });
  app.post(checkPath,...guards,async(req,res)=>{
    try {const actor=staffActorFromRequest(req);
      await withOperationalEventScope(()=>db.transaction(tx=>ops.execute(checkId,actor,req.body,tx)));
      return res.status(202).json({success:true,data:{requestId:req.body.requestId}});
    } catch(e){return failure(res,e);}
  });
}
