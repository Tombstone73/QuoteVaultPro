import {describe, expect, it, jest} from '@jest/globals';
import express from 'express';
import request from 'supertest';
import {staffOperationsFor} from '../operations';

const search=jest.fn<(...args:any[])=>Promise<any>>().mockResolvedValue([{documentId:'visible'}]);
const recordFeedback=jest.fn<(...args:any[])=>Promise<void>>();
let role='admin';
const select=()=>({from:()=>({where:()=>({limit:async()=>[{role}]})})});
// Isolate unrelated legacy adapters; native dispatch uses the mounted Express registry.
jest.unstable_mockModule('../services/assistant/assistantToolAdapters',()=>({createStage2AssistantToolAdapters:()=>({})}));
jest.unstable_mockModule('../services/assistant/operatorCapabilityBindings',()=>({createOperatorCapabilityBindings:()=>[]}));
jest.unstable_mockModule('../db',()=>({db:{select,transaction:async(fn:any)=>fn({select})}}));
jest.unstable_mockModule('../storage/assistantKnowledge.repo',()=>({DrizzleAssistantKnowledgeRepository:class {
  search=search;recordFeedback=recordFeedback;
  async getDocument(org:string,id:string){return org==='org' && id==='visible'?{id}:null;}
}}));
const {registerAiKnowledgeRoutes}=await import('../routes/aiKnowledge.routes');
const app=express();
app.use(express.json());
registerAiKnowledgeRoutes(app,{isAuthenticated:(req:any,_res,next)=>{req.user={id:'staff'};next();},tenantContext:(req:any,_res,next)=>{req.organizationId='org';req.orgRole='admin';next();},requireOrgOwnerAdmin:(_req,_res,next)=>next()});
const ops=staffOperationsFor(app), actor={organizationRole:'admin',userId:'staff',organizationId:'org',permissions:[]};

describe('knowledge staff routes',()=>{
  it('dispatches through the gateway and only prepares writes for review',async()=>{
    const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
    const gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops});
    const context={scope:{userId:'staff',organizationId:'org'},actor:{organizationRole:'admin'},permissions:['assistant.internal_staff'],conversationId:'conversation'} as any;
    role='admin';
    const result=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'knowledge.search',arguments:{q:'ink'}},context});
    expect(result).toMatchObject({status:'succeeded',result:{data:[{documentId:'visible'}]}});
    const prepared=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'knowledge.feedback',arguments:{feedbackType:'helpful',documentIds:['visible']}},context});
    expect(prepared).toMatchObject({status:'succeeded',presentation:{cards:[{kind:'action_proposal'}]}});
    expect(recordFeedback).not.toHaveBeenCalled();
  });
  it('uses the same scoped search and defaults over HTTP and the native registry',async()=>{
    role='admin'; const response=await request(app).get('/api/ai/knowledge/search?q=ink').expect(200);
    expect(await ops.read('knowledge.search',actor,{q:'ink'})).toEqual(response.body.data);
    expect(search).toHaveBeenCalledWith({query:'ink',organizationId:'org',limit:6});
    await expect(ops.read('knowledge.search',actor,{q:'ink',organizationId:'foreign'})).rejects.toMatchObject({status:400});
  });
  it('rechecks persisted owner/admin membership for all manager contracts',async()=>{
    role='member'; expect((await ops.discover(actor)).map(op=>op.id)).toEqual(['knowledge.feedback']);
    await expect(ops.preview('knowledge.sync',actor,{dryRun:false})).rejects.toMatchObject({status:404});
  });
  it('restricts feedback to visible documents and the four existing choices',async()=>{
    const member={...actor,organizationRole:'member'};
    expect((await ops.inspect('knowledge.feedback',member)).choices.feedbackType).toEqual(['helpful','not_helpful','outdated','incorrect']);
    await expect(ops.preview('knowledge.feedback',member,{feedbackType:'outdated',documentIds:['foreign']})).rejects.toMatchObject({status:404});
    await request(app).post('/api/ai/knowledge/feedback').send({feedbackType:'helpful',documentIds:['visible']}).expect(200);
    expect(recordFeedback).toHaveBeenCalledWith({userId:'staff',organizationId:'org',feedbackType:'helpful',documentIds:['visible']});
  });
});
