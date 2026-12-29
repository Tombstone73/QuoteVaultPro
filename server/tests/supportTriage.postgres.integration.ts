import {jest,expect,test} from '@jest/globals';
import {randomUUID} from 'node:crypto';
import express from 'express';
import request from 'supertest';
import {eq} from 'drizzle-orm';
import {organizations,users,userOrganizations,organizationAiSettings,bugReports,feedbackAiReviews,feedbackAiTriageBriefs} from '@shared/schema';
import {db} from '../db';
import {staffOperationsFor} from '../operations';
import {withOperationalEventScope} from '../services/operationalDependencyEvents';
import {safeTestDatabaseUrl} from './helpers/safeTestDatabase';
import {dispatchNativeGoFixture} from './helpers/nativeGoFixture';
import {createHash} from 'node:crypto';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {aiMessageAttachments,fileRecords,storagePlacements,storageProviderConfigs,auditLogs} from '@shared/schema';
import {DrizzleAssistantRepository} from '../storage/assistant.repo';
import {assistantContextEnvelopeSchema} from '@shared/assistantContracts';

const url=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if(!url||url!==process.env.DATABASE_URL||new URL(url).hostname!=='127.0.0.1')throw Error('Disposable loopback PostgreSQL required');
const reviewWake=jest.fn(),briefWake=jest.fn();
jest.unstable_mockModule('../services/ai/aiReviewQueue',()=>({aiReviewQueue:{enqueue:reviewWake}}));
jest.unstable_mockModule('../services/ai/aiTriageBriefQueue',()=>({aiTriageBriefQueue:{enqueue:briefWake}}));
jest.unstable_mockModule('../services/ai/aiProviderResolver',()=>({aiProviderResolver:{getCapabilities:async()=>({enabled:true,features:{bugReview:true,triageBrief:true},permissions:{canRunBugReview:true,canGenerateTriageBrief:true}}),resolveProvider:async()=>({enabled:true})}}));
const {registerAiReviewRoutes}=await import('../routes/aiReviews.routes');
const {registerAiTriageBriefRoutes}=await import('../routes/aiTriageBriefs.routes');
const {registerAssistantExecutionRoutes}=await import('../routes/assistantExecution.routes');
const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');

test('multipart and selected original enter the same stage; native and GO create report-bound verified screenshots',async()=>{
  const scope={organizationId:randomUUID(),userId:randomUUID()},org=scope.organizationId,user=scope.userId;
  await db.insert(organizations).values({id:org,name:'Intake',slug:org});await db.insert(users).values({id:user,role:'admin'});await db.insert(userOrganizations).values({organizationId:org,userId:user,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const app=express();app.use(express.json());let portal=false;
  const auth:express.RequestHandler=(req,res,next)=>{Object.assign(req,{organizationId:org,orgRole:'admin',user:{id:user,role:portal?'customer':'admin'}});next();};
  const {registerBugReportRoutes}=await import('../routes/bugReports');registerBugReportRoutes(app,{isAuthenticated:auth,tenantContext:auth});registerAssistantExecutionRoutes(app,{isAuthenticated:auth,tenantContext:auth});
  const png=Buffer.from([137,80,78,71,13,10,26,10,1]),filename='fixture.png',mimeType='image/png',fileId=randomUUID(),provider=randomUUID();
  const checksum=createHash('sha256').update(png).digest('hex');const [file]=await db.insert(fileRecords).values({id:fileId,organizationId:org,createdByUserId:user,originalFilename:filename,mimeType,sizeBytes:png.length,lifecycleState:'stored_hot',checksum}).returning();
  await db.insert(storageProviderConfigs).values({id:provider,organizationId:org,providerType:'local_filesystem',role:'canonical',displayName:'Fixture',status:'validated',configJson:{}});await db.insert(storagePlacements).values({fileRecordId:fileId,providerConfigId:provider,localPathRef:filename,sizeBytes:png.length});
  const prior=process.env.FILE_STORAGE_ROOT,root=await mkdtemp(path.join(tmpdir(),'ph-support-intake-'));process.env.FILE_STORAGE_ROOT=root;await writeFile(path.join(root,filename),png);
  const storage=(await import('../services/storage/StorageApplicationService')).storageApplicationService;
  const upload=jest.spyOn(storage,'finalizeUpload').mockImplementation(async input=>{expect(input.source).toMatchObject({kind:'buffer',buffer:png});return {linkedRecord:await db.transaction(tx=>input.persistLink(tx,{fileRecord:file} as any))} as any;});
  try{
    const base={title:'Fixture report',description:'Fixture content',severity:'high',type:'bug'};
    const native=await request(app).post('/api/bug-reports/screenshot').attach('screenshots',png,{filename,contentType:mimeType}).expect(200);
    const stage=native.body.screenshotUrls[0];expect(stage).not.toBe(fileId);
    const registry=staffOperationsFor(app),actor={...scope,organizationRole:'admin',permissions:['assistant.internal_staff']};
    for(const denied of [{...actor,userId:randomUUID()},{...actor,organizationId:randomUUID()}])await expect(registry.preview('bugReports.create',denied,{...base,sourceIds:[stage]})).rejects.toMatchObject({status:409});
    await expect(registry.preview('bugReports.create',actor,{...base,url:'https://example.invalid'})).rejects.toMatchObject({status:400});
    const report=await request(app).post('/api/bug-reports').send({...base,url:'/staff',screenshotUrls:[stage]}).expect(201);
    expect((await request(app).get(`/api/bug-reports/${report.body.data.id}/screenshots/0`).expect(200)).body).toEqual(png);
    await request(app).post('/api/bug-reports').send({...base,url:'/staff',screenshotUrls:['https://example.invalid/file.png']}).expect(400);
    portal=true;await request(app).post('/api/bug-reports').send({...base,url:'/staff'}).expect(403);portal=false;
    const repo=new DrizzleAssistantRepository(),gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)}),staff={...scope,organizationRole:'admin',email:null,permissions:['assistant.internal_staff'],ipAddress:null,userAgent:null};
    for(const operation of ['bugReports.stageScreenshot','bugReports.create']){
      const conversationId=(await repo.createConversation(scope)).id,sourceId=randomUUID(),correlationId=randomUUID();await db.insert(aiMessageAttachments).values({id:sourceId,orgId:org,conversationId,uploadedByUserId:user,fileRecordId:fileId,originalFilename:filename,mimeType,sizeBytes:png.length});
      const args=operation==='bugReports.create'?{...base,sourceIds:[sourceId]}:{sourceId};const context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Staff',capturedAt:new Date().toISOString(),unsavedChanges:false});
      const dispatch=()=>gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope,actor:staff,context,correlationId,conversationId,activeAttachmentIds:[sourceId],permissions:staff.permissions,goal:operation}});
      if(operation==='bugReports.stageScreenshot'){
        await writeFile(path.join(root,filename),Buffer.concat([png.subarray(0,-1),Buffer.from([2])]));
        expect((await dispatch()).status).not.toBe('succeeded');
        await writeFile(path.join(root,filename),png);
        const staged=await dispatch();
        expect(staged).toMatchObject({status:'succeeded',result:{data:{filename}}});
        expect(staged.presentation).toBeUndefined();
        expect((await dispatch()).result?.data).toEqual(staged.result?.data);
        continue;
      }
      const review=await dispatch();expect(review.status).toBe('succeeded');
      const turn=await repo.createFoundationTurn({...scope,actor:staff,conversationId,context,correlationId,message:operation,response:'Prepared',attachmentIds:[sourceId],structuredCards:review.presentation!.cards});
      const prepared=await request(app).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn!.turnId,context}).expect(201);const {plan,confirmationToken}=prepared.body.data;
      const go=()=>request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion:plan.planVersion,confirmationToken,context});
      await writeFile(path.join(root,filename),Buffer.from([...png.slice(0,-1),2]));await go().expect(409);await writeFile(path.join(root,filename),png);await go().expect(200);await go().expect(200);
    }
    const reports=await db.select().from(bugReports).where(eq(bugReports.orgId,org));expect(reports).toHaveLength(2);const events=await db.select().from(auditLogs).where(eq(auditLogs.organizationId,org));expect(events.filter(e=>e.entityType==='bug_report_original')).toHaveLength(2);expect(events.filter(e=>e.entityType==='bug_report_screenshot_stage')).toHaveLength(2);
    await db.update(auditLogs).set({createdAt:new Date(0)}).where(eq(auditLogs.id,stage));await expect(registry.preview('bugReports.create',actor,{...base,sourceIds:[stage]})).rejects.toMatchObject({status:409});
    expect((await request(app).get(`/api/bug-reports/${report.body.data.id}/screenshots/0`).expect(200)).body).toEqual(png);
  }finally{upload.mockRestore();if(prior===undefined)delete process.env.FILE_STORAGE_ROOT;else process.env.FILE_STORAGE_ROOT=prior;await rm(root,{recursive:true,force:true});}
});

test('staff and gateway use durable pending rows; rollback/replay never wake the native worker twice',async()=>{
  const organizationId=randomUUID(),userId=randomUUID();
  await db.insert(organizations).values({id:organizationId,slug:organizationId,name:'Isolated triage'});
  await db.insert(users).values({id:userId,role:'admin'});
  await db.insert(userOrganizations).values({userId,organizationId,role:'admin'});
  await db.insert(organizationAiSettings).values({orgId:organizationId,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const [bug]=await db.insert(bugReports).values({orgId:organizationId,createdByUserId:userId,createdByEmail:'staff@example.test',title:'Fixture',description:'Synthetic feedback',type:'bug',severity:'high',status:'open',url:'/test',userAgent:'fixture'}).returning();
  let role='admin'; const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId,user:{id:userId},orgRole:role});next();};
  const app=express();app.use(express.json());const auth={isAuthenticated:identity,tenantContext:identity};registerAiReviewRoutes(app,auth);registerAiTriageBriefRoutes(app,auth);registerAssistantExecutionRoutes(app,auth);
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops}),actor={organizationId,userId,organizationRole:'admin',permissions:['assistant.internal_staff']};
  const reviews=()=>db.select().from(feedbackAiReviews).where(eq(feedbackAiReviews.orgId,organizationId));
  const briefs=()=>db.select().from(feedbackAiTriageBriefs).where(eq(feedbackAiTriageBriefs.orgId,organizationId));
  role='member';await request(app).post(`/api/bug-reports/${bug.id}/ai-review`).expect(403);role='admin';
  expect((await gateway.listAuthorized({...actor,organizationRole:'member'})).entries.map(x=>x.name)).not.toContain('support.startBugReview');
  await expect(withOperationalEventScope(()=>db.transaction(async tx=>{await ops.execute('support.startBugReview',actor,{id:bug.id},tx);expect(reviewWake).not.toHaveBeenCalled();throw Error('rollback');}))).rejects.toThrow('rollback');
  expect(await reviews()).toHaveLength(0);expect(reviewWake).not.toHaveBeenCalled();
  const review=await dispatchNativeGoFixture(app,gateway,actor,'support.startBugReview',{id:bug.id});expect(await reviews()).toHaveLength(0);
  await review.go().expect(200);await review.go();expect(await reviews()).toHaveLength(1);expect(reviewWake).toHaveBeenCalledTimes(1);
  const [first]=await reviews();expect(first.status).toBe('pending');await request(app).post(`/api/ai-reviews/${first.id}/rerun`).expect(409);
  await db.update(feedbackAiReviews).set({status:'completed'}).where(eq(feedbackAiReviews.id,first.id));
  await request(app).post(`/api/ai-reviews/${first.id}/rerun`).expect(202);expect(await reviews()).toHaveLength(2);expect(reviewWake).toHaveBeenCalledTimes(2);
  const second=(await reviews()).find(r=>r.id!==first.id)!;
  await db.update(feedbackAiReviews).set({status:'completed'}).where(eq(feedbackAiReviews.id,second.id));
  const rerun=await dispatchNativeGoFixture(app,gateway,actor,'support.rerunBugReview',{id:second.id});await rerun.go().expect(200);await rerun.go();
  expect(await reviews()).toHaveLength(3);expect(reviewWake).toHaveBeenCalledTimes(3);
  const filters={status:'open',severity:'high',type:'bug',limit:10}; const generation=await dispatchNativeGoFixture(app,gateway,actor,'support.generateTriageBrief',{filters});
  expect(briefWake).not.toHaveBeenCalled();await generation.go().expect(200);await generation.go();const [one]=await briefs();expect(one.status).toBe('pending');expect(one.reportSnapshot).toEqual([expect.objectContaining({id:bug.id})]);expect(briefWake).toHaveBeenCalledTimes(1);
  for(let i=0;i<4;i++)await request(app).post('/api/bug-reports/ai-triage-brief').send({filters}).expect(202);
  await request(app).post('/api/bug-reports/ai-triage-brief').send({filters}).expect(429);await expect(withOperationalEventScope(()=>db.transaction(tx=>ops.execute('support.generateTriageBrief',actor,{filters},tx)))).rejects.toMatchObject({status:429});
  expect(await briefs()).toHaveLength(5);expect(briefWake).toHaveBeenCalledTimes(5);
  const queued=(await reviews()).find(r=>r.status==='pending')!;
  await db.update(feedbackAiTriageBriefs).set({status:'processing'}).where(eq(feedbackAiTriageBriefs.id,one.id));
  const processReview=jest.spyOn((await import('../services/ai/aiReviewService')).aiReviewService,'processReview').mockResolvedValue(undefined);
  const processBrief=jest.spyOn((await import('../services/ai/aiTriageBriefService')).aiTriageBriefService,'processBrief').mockResolvedValue(undefined);
  try {
    await (await import('../services/ai/supportQueueRecovery')).recoverPendingSupportJobs();
    expect(processReview.mock.calls).toEqual([[{orgId:organizationId,reviewId:queued.id}]]);
    expect(processBrief).toHaveBeenCalledTimes(4);expect(processBrief).not.toHaveBeenCalledWith({orgId:organizationId,briefId:one.id});
  } finally {processReview.mockRestore();processBrief.mockRestore();}
  // A claim older than the native window is reconciled on read, never sent to the provider again.
  await db.update(feedbackAiTriageBriefs).set({startedAt: new Date(Date.now() - 24 * 60 * 60_000)})
    .where(eq(feedbackAiTriageBriefs.id, one.id));
  const stale = await request(app).get(`/api/bug-reports/ai-triage-briefs/${one.id}`).expect(200);
  expect(stale.body.data.status).toBe('failed');
});
