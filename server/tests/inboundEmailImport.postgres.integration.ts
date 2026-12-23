import { storageApplicationService } from "../services/storage/StorageApplicationService";
import { PDFDocument, rgb } from "pdf-lib";
import type { AiProviderRequest } from "../services/ai/providers/AiProviderAdapter";
import { afterAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import express from 'express';
import request from 'supertest';
import { registerInboundOrderRoutes } from '../routes/inboundOrders.routes';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq } from 'drizzle-orm';
import * as schema from '@shared/schema';
import { db, pool } from '../db';
import { InboundOrdersRepository } from '../storage/inboundOrders.repo';
import { InboundEmailImportRepository } from '../storage/inboundEmailImport.repo';
import { InboundEmailIngestionService, inboundGmailDiscoveryOptions, type InboundEmailProviderAdapter, type InboundEmailProviderMessage } from '../services/inboundEmailIngestionService';
import { InboundEmailProcessingWorker } from '../services/inboundOrders/InboundEmailProcessingWorker';
import { InboundOrderService } from '../services/inboundOrders/InboundOrderService';
import { InboundOrderParsingService } from '../services/inboundOrders/InboundOrderParsingService';
import { inboundOrderParsedDraftSchema, inboundOrderReviewDraftSaveSchema } from '@shared/inboundOrdersApi';
import { inboundImportContext } from '../services/inboundOrders/inboundEmailImportContext';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { readNativeReview } from '../services/assistant/execution/nativeOperationReview';
import { runNativeReview } from '../services/assistant/execution/nativeOperationExecution';
import { saveNativeGoFixture } from './helpers/nativeGoFixture';
import { assistantStructuredCardSchema } from '@shared/assistantContracts';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import { DrizzleAssistantRepository } from '../storage/assistant.repo';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

const secondPool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const second = drizzle(secondPool, { schema });
let org: string, user: string, mailbox: schema.InboundEmailMailbox, message: InboundEmailProviderMessage;
let imports: InboundEmailImportRepository, records: InboundOrdersRepository;
const envKeys = ['WORKER_INBOUND_EMAIL_IMPORTS_ENABLED','INBOUND_EMAIL_IMPORT_ORGANIZATION_IDS','WORKERS_ENABLED','WORKER_INBOUND_EMAIL_DRAFTS_ENABLED',
  'WORKER_INBOUND_EMAIL_DISCOVERY_ENABLED','INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS'];
const original = Object.fromEntries(envKeys.map(key=>[key,process.env[key]]));
beforeEach(async()=>{
  org=`import-test-${randomUUID()}`;user=randomUUID();
  process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED='true';process.env.INBOUND_EMAIL_IMPORT_ORGANIZATION_IDS=org;
  delete process.env.WORKERS_ENABLED;delete process.env.WORKER_INBOUND_EMAIL_DRAFTS_ENABLED;
  delete process.env.WORKER_INBOUND_EMAIL_DISCOVERY_ENABLED; delete process.env.INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS;
  await db.insert(schema.organizations).values({id:org,name:'Isolated import customer',slug:org});
  await db.insert(schema.users).values({id:user,email:`${user}@example.invalid`,role:'owner'});
  [mailbox]=await db.insert(schema.inboundEmailMailboxes).values({organizationId:org,name:'Synthetic Gmail',emailAddress:'orders@shop.invalid',provider:'gmail',createdByUserId:user}).returning();
  imports=new InboundEmailImportRepository(db);records=new InboundOrdersRepository(db);
  await records.createEmailTrustRule({organizationId:org,ruleType:'sender_email_exact',ruleValue:'buyer@customer.invalid',createdByUserId:user,enabled:true});
  message={provider:'gmail',messageId:randomUUID(),threadId:null,senderName:'Synthetic Buyer',senderEmail:'buyer@customer.invalid',
    subject:'Synthetic PO',receivedAt:new Date(),bodyText:'Please review the attached order.',bodyHtml:null,attachments:[]};
});
afterAll(async()=>{for(const key of envKeys)if(original[key]===undefined)delete process.env[key];else process.env[key]=original[key];await secondPool.end();await pool.end();});
function deferred(){let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r;});return{promise,resolve};}
const jobs=()=>db.select().from(schema.inboundEmailImportJobs).where(and(eq(schema.inboundEmailImportJobs.organizationId,org),eq(schema.inboundEmailImportJobs.workKind,'message')));
const inbound=()=>db.select().from(schema.inboundOrderRecords).where(eq(schema.inboundOrderRecords.organizationId,org));
const aiJobs=()=>db.select().from(schema.inboundEmailProcessingJobs).where(eq(schema.inboundEmailProcessingJobs.organizationId,org));
const discover=()=>imports.discover(mailbox,user,[{messageId:message.messageId,threadId:message.threadId}]);
const expire=(job:any)=>db.update(schema.inboundEmailImportJobs).set({claimExpiresAt:new Date(0)}).where(eq(schema.inboundEmailImportJobs.id,job.id));
const due=()=>db.update(schema.inboundEmailImportJobs).set({nextAttemptAt:new Date(0)}).where(eq(schema.inboundEmailImportJobs.organizationId,org));
const attachment=(id:string)=>({filename:`PO-${id}.pdf`,mimeType:'application/pdf',size:4,attachmentId:id});
function provider(overrides:Partial<InboundEmailProviderAdapter>={}):InboundEmailProviderAdapter{
  return {listRecentMessages:async(_mailbox,_limit,onPage)=>{await onPage?.([{messageId:message.messageId,threadId:message.threadId}]);return[message];},
    getMessage:async()=>message,downloadAttachment:async()=>({buffer:Buffer.from('test'),mimeType:'application/pdf',sizeBytes:4}),...overrides};
}
function service(adapter=provider(),database:any=db){
  // Stub physical object I/O only. File records and the canonical persistLink
  // callback use real PostgreSQL transactions (including claim/evidence locks).
  const storage={finalizeUpload:async(input:any)=>database.transaction(async(tx:any)=>{
    const [fileRecord]=await tx.insert(schema.fileRecords).values({organizationId:org,originalFilename:input.source.originalFilename,
      mimeType:input.source.mimeType,sizeBytes:input.source.buffer.length,checksum:createHash('sha256').update(input.source.buffer).digest('hex')}).returning();
    const linkedRecord=await input.persistLink(tx,{fileRecord,storedObject:{storageTarget:'isolated-stub'}});
    return {fileRecord,linkedRecord};
  })};
  return new InboundEmailIngestionService(database,{gmail:adapter},new InboundOrdersRepository(database),storage as any,new InboundEmailImportRepository(database));
}
const pull=(s:InboundEmailIngestionService)=>s.pullLatestEmails({organizationId:org,actorUserId:user});

test('native staff pull and persisted GO resume the same durable discovery and mailbox publication',async()=>{
  const list=jest.fn(provider().listRecentMessages),get=jest.fn(provider().getMessage!),adapter=provider({listRecentMessages:list,getMessage:get});
  const ingestion=service(adapter),app=express();app.use(express.json());const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'member',user:{id:user,accountType:'INTERNAL_USER'}});next();};
  registerInboundOrderRoutes(app,{isAuthenticated:identity,tenantContext:identity,assertInternalUser:()=>true,inboundEmailIngestionService:ingestion});
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'member'});await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry}),actor={organizationId:org,userId:user,organizationRole:'member',permissions:['assistant.internal_staff']};
  const native=await request(app).post('/api/inbound-orders/email/pull-latest').send({limit:5});expect(native.body).toMatchObject({success:true,data:{summary:{created:1,failed:0}}});expect(get).toHaveBeenCalledTimes(1);
  const {turn,context}=await saveNativeGoFixture(app,gateway,actor,'inbound.pull_latest',{limit:5}),card=turn.assistantMessage.structuredCards?.map(c=>assistantStructuredCardSchema.parse(c)).find(c=>c.kind==='action_proposal');if(card?.kind!=='action_proposal')throw Error('No review');
  const conversationId=turn.assistantMessage.conversationId,review=readNativeReview(card.plan,{...actor,conversationId,turnId:turn.turnId}),p=await runNativeReview(registry,actor,conversationId,turn.turnId,review,context);if(p.kind!=='prepared')throw Error('No confirmation');
  const go=()=>runNativeReview(registry,actor,conversationId,turn.turnId,review,context,{planId:p.plan.id,expectedVersion:p.plan.version,token:p.token});message={...message,messageId:randomUUID()};
  // Lose the in-process notification after GO commits, then restart without rollout enabled.
  jest.spyOn(ingestion,'processStaffPull').mockResolvedValueOnce(undefined);await go();expect(list).toHaveBeenCalledTimes(1);
  process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED='false';const restarted=service(adapter,second);
  const childEnv={...process.env,INBOUND_STAFF_PULL_CHILD:'fixture',INBOUND_STAFF_PULL_ORG:org,INBOUND_STAFF_PULL_MESSAGE:JSON.stringify(message)};
  for(const key of ['DATABASE_URL','DIRECT_DATABASE_URL','MIGRATION_DATABASE_URL'])delete (childEnv as NodeJS.ProcessEnv)[key];
  const restart=()=>new Promise<number[]>((resolve,reject)=>{const child=spawn(process.execPath,['--experimental-vm-modules','node_modules/jest/bin/jest.js','--config','jest.local-postgres.config.js','--runInBand','--testMatch','**/inboundStaffPullRestart.ts','--runTestsByPath','server/tests/helpers/inboundStaffPullRestart.ts'],{env:childEnv,stdio:['ignore','pipe','pipe'],timeout:60000});let output='';child.stdout.on('data',c=>output+=c);child.stderr.on('data',c=>output+=c);child.on('error',reject);child.on('close',code=>{const m=/STAFF_PULL_COUNTS:(\d+),(\d+)/.exec(output);if(code!==0||!m)return reject(Error(output.slice(-2000)));resolve([Number(m[1]),Number(m[2])]);});});
  const counts=await Promise.all([restart(),restart()]);expect(counts[0].map((v,i)=>v+counts[1][i])).toEqual([1,1]);
  const mailboxState=async()=>(await db.select().from(schema.inboundEmailMailboxes).where(eq(schema.inboundEmailMailboxes.id,mailbox.id)))[0];
  const completed=await mailboxState();expect(completed).toMatchObject({lastPullStatus:'success',settingsJson:{latestPullSummary:{result:{created:1,failed:0}}}});
  await go();await restarted.recoverStaffPulls(org);expect((await mailboxState()).lastPulledAt).toEqual(completed.lastPulledAt);expect(list).toHaveBeenCalledTimes(1);expect(get).toHaveBeenCalledTimes(1);expect(await inbound()).toHaveLength(2);
  const submissions=await db.select().from(schema.inboundEmailImportJobs).where(and(eq(schema.inboundEmailImportJobs.organizationId,org),eq(schema.inboundEmailImportJobs.workKind,'discovery')));expect(submissions).toHaveLength(2);for(const s of submissions)expect(s.discoveryJson?.staffPull?.result?.summary).toEqual(native.body.data.summary);
},90000);

test('a committed manual pull honors a durable retry deadline with automatic workers disabled', async () => {
  process.env.WORKERS_ENABLED = 'false';
  await db.insert(schema.userOrganizations).values({ organizationId:org,userId:user,role:'member' });
  const list = jest.fn(provider().listRecentMessages).mockRejectedValueOnce({ status:429 });
  const ingestion = service(provider({ listRecentMessages:list }));
  const processPull = jest.spyOn(ingestion, 'processStaffPull');
  const app = express();
  app.use(express.json());
  const identity: express.RequestHandler = (req,_res,next) => {
    Object.assign(req,{organizationId:org,orgRole:'member',user:{id:user,accountType:'INTERNAL_USER'}});
    next();
  };
  registerInboundOrderRoutes(app,{isAuthenticated:identity,tenantContext:identity,assertInternalUser:()=>true,inboundEmailIngestionService:ingestion});
  jest.useFakeTimers({ doNotFake:['nextTick','setImmediate','clearImmediate'] });
  try {
    const response = await request(app).post('/api/inbound-orders/email/pull-latest').send({limit:5}).expect(202);
    const ids = response.body.data.submissionIds as string[];
    expect(ids).toHaveLength(1);
    const [discovery] = await db.select().from(schema.inboundEmailImportJobs).where(eq(schema.inboundEmailImportJobs.id,ids[0]));
    expect(discovery.status).toBe('retrying');
    expect(list).toHaveBeenCalledTimes(1);
    const delay = discovery.nextAttemptAt.getTime() - Date.now();
    expect(delay).toBeGreaterThan(1_000);
    await jest.advanceTimersByTimeAsync(delay - 1);
    expect(list).toHaveBeenCalledTimes(1);

    // The scheduler uses the app clock. The real PostgreSQL claim uses its
    // own clock, so make the row due before firing the final millisecond.
    await due();
    await jest.advanceTimersByTimeAsync(1);
    expect(processPull).toHaveBeenCalledTimes(2);
    await processPull.mock.results[1].value;
    expect(list).toHaveBeenCalledTimes(2);
    expect(await ingestion.staffPullResult(org, ids)).toMatchObject({summary:{created:1,failed:0}});
    await jest.advanceTimersByTimeAsync(60_000);
    expect(processPull).toHaveBeenCalledTimes(2);
  } finally {
    jest.useRealTimers();
    processPull.mockRestore();
  }
});

test('staff HTTP and persisted GO agree on explicit learning, partial bulk outcomes and no repeated writes',async()=>{
  const app=express();app.use(express.json());const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'member',user:{id:user,accountType:'INTERNAL_USER'}});next();};
  registerInboundOrderRoutes(app,{isAuthenticated:identity,tenantContext:identity,assertInternalUser:()=>true});
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'member'});await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const actor={organizationId:org,userId:user,organizationRole:'member',permissions:['assistant.internal_staff']},registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const [customer]=await db.insert(schema.customers).values({organizationId:org,companyName:'Classification fixture'}).returning();
  const fixture=async()=>{const {record}=await new InboundOrderService(records).createManualInboundOrder({organizationId:org,actorUserId:user,bodyText:'Staff classification'});
    const [file,held]=await db.insert(schema.inboundOrderFiles).values([{organizationId:org,inboundRecordId:record.id,sourceFilename:'invoice.pdf',status:'available' as const,metadataJson:{storageKey:'PRIVATE_STORAGE_FIXTURE'}},{organizationId:org,inboundRecordId:record.id,sourceFilename:'held.zip',status:'quarantined' as const}]).returning();return {record,file,held};};
  const http=await fixture(),ai=await fixture();const learn={classification:'PO',rememberForCustomer:true,rule:{customerId:customer.id,matchType:'filename_contains',matchValue:'invoice'}};
  const h=await request(app).post(`/api/inbound-orders/${http.record.id}/files/${http.file.id}/classification`).send(learn).expect(200);expect(h.body.data.rule.customerId).toBe(customer.id);
  async function confirm(op:string,input:Record<string,unknown>){const {turn,context}=await saveNativeGoFixture(app,gateway,actor,op,input);const card=turn.assistantMessage.structuredCards?.map(c=>assistantStructuredCardSchema.parse(c)).find(c=>c.kind==='action_proposal');if(card?.kind!=='action_proposal')throw Error('Missing saved review');
    const conversationId=turn.assistantMessage.conversationId,review=readNativeReview(card.plan,{...actor,conversationId,turnId:turn.turnId}),p=await runNativeReview(registry,actor,conversationId,turn.turnId,review,context);if(p.kind!=='prepared')throw Error('Missing prepared review');
    const go=()=>runNativeReview(registry,actor,conversationId,turn.turnId,review,context,{planId:p.plan.id,expectedVersion:p.plan.version,token:p.token});const first=await go(),replay=await go();expect(JSON.stringify([p,first,replay])).not.toContain('PRIVATE_STORAGE_FIXTURE');return {review,first,replay};}
  const learned=await confirm('inbound.classify_file',{...learn,inboundRecordId:ai.record.id,fileId:ai.file.id});expect(learned.review.snapshot.preview.details.learning).toMatchObject({requested:true,willCreate:true,customerId:customer.id});expect(JSON.stringify(learned.replay)).toContain('Customer rule: saved');
  const missing=randomUUID(),bulk=(f:typeof ai)=>({classification:'ARTWORK',fileIds:[f.file.id,f.held.id,missing,f.file.id]});
  const b=await request(app).post(`/api/inbound-orders/${http.record.id}/files/classification/bulk`).send(bulk(http)).expect(200);expect(b.body.data.files).toHaveLength(1);expect(b.body.data.errors).toHaveLength(2);expect(b.body.data.warnings).toHaveLength(1);
  const batch=await confirm('inbound.classify_files',{...bulk(ai),inboundRecordId:ai.record.id});expect(JSON.stringify(batch.replay)).toContain('updated with warning: 1; failed: 2, 3');
  for(const f of [http,ai]){expect((await records.getFile(org,f.record.id,f.file.id))?.role).toBe('artwork');expect((await records.listEvents(org,f.record.id)).filter(e=>e.eventType==='attachment.classification_rule.created')).toHaveLength(1);expect((await records.listEvents(org,f.record.id)).filter(e=>e.eventType==='attachment.classification.updated')).toHaveLength(2);}
  expect(await db.select().from(schema.inboundAttachmentClassificationRules).where(eq(schema.inboundAttachmentClassificationRules.organizationId,org))).toHaveLength(2);
  const invalid={...learn,rule:{...learn.rule,customerId:randomUUID()}};
  const warning=await request(app).post(`/api/inbound-orders/${http.record.id}/files/${http.file.id}/classification`).send(invalid).expect(200);
  expect(warning.body.data).toMatchObject({rule:null,warning:expect.stringContaining('not saved')});
  const noRule=await confirm('inbound.classify_file',{...invalid,inboundRecordId:ai.record.id,fileId:ai.file.id});expect(noRule.review.snapshot.preview.details.learning).toMatchObject({requested:true,willCreate:false});expect(JSON.stringify(noRule.replay)).toContain('Customer rule: not saved');
  expect(await db.select().from(schema.inboundAttachmentClassificationRules).where(eq(schema.inboundAttachmentClassificationRules.organizationId,org))).toHaveLength(2);
});

test('staged staff provider operation waits for committed GO, executes once with the native HTTP arguments and never retries a claimed request',async()=>{
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'member'});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const {record}=await new InboundOrderService(records).createManualInboundOrder({organizationId:org,actorUserId:user,bodyText:'Fixture intake'});
  await db.update(schema.inboundOrderRecords).set({sourceType:'email'}).where(eq(schema.inboundOrderRecords.id,record.id));
  const work=jest.fn(async(_i:unknown)=>({ok:true}));const app=express();app.use(express.json());
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'member',user:{id:user,accountType:'INTERNAL_USER'}});next();};
  registerInboundOrderRoutes(app,{isAuthenticated:identity,tenantContext:identity,assertInternalUser:()=>true,inboundEmailIngestionService:{manuallyReprocessInboundEmailRecord:work} as any});
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry}),actor={organizationId:org,userId:user,organizationRole:'member',permissions:['assistant.internal_staff']};
  const args={inboundRecordId:record.id,action:'backfill_attachments'};
  const {turn,context}=await saveNativeGoFixture(app,gateway,actor,'inbound.reprocess_email',args),card=turn.assistantMessage.structuredCards?.map(c=>assistantStructuredCardSchema.parse(c)).find(c=>c.kind==='action_proposal');
  if(card?.kind!=='action_proposal')throw Error('Missing saved review');const conversationId=turn.assistantMessage.conversationId,review=readNativeReview(card.plan,{...actor,conversationId,turnId:turn.turnId});
  const prepared=await runNativeReview(registry,actor,conversationId,turn.turnId,review,context);if(prepared.kind!=='prepared')throw Error('Missing confirmation');
  expect(work).not.toHaveBeenCalled();const go=()=>runNativeReview(registry,actor,conversationId,turn.turnId,review,context,{planId:prepared.plan.id,expectedVersion:prepared.plan.version,token:prepared.token});
  await go();await go();expect(work).toHaveBeenCalledTimes(1);const [submitted]=(await records.listEvents(org,record.id)).filter(e=>e.eventType==='staff_submission.reprocess_email');expect(submitted.metadataJson).toMatchObject({state:'succeeded'});
  await request(app).post(`/api/inbound-orders/${record.id}/email-reprocess`).send({action:args.action}).expect(200);expect(work.mock.calls[1]).toEqual(work.mock.calls[0]);
  const resume=(id:string)=>request(app).post(`/api/inbound-orders/${record.id}/submissions/${id}/resume`);
  await resume(submitted.id).expect(409);
  const [unclaimed]=await db.insert(schema.inboundOrderEvents).values({organizationId:org,inboundRecordId:record.id,actorUserId:user,actorType:'user',eventType:submitted.eventType,metadataJson:{...submitted.metadataJson,state:'queued'}}).returning();
  await resume(unclaimed.id).expect(202);await resume(unclaimed.id).expect(409);expect(work).toHaveBeenCalledTimes(3);
  const [stale]=await db.insert(schema.inboundOrderEvents).values({organizationId:org,inboundRecordId:record.id,actorUserId:user,actorType:'user',eventType:submitted.eventType,metadataJson:{...submitted.metadataJson,state:'queued'}}).returning();
  await db.update(schema.inboundOrderRecords).set({sourceType:'manual'}).where(eq(schema.inboundOrderRecords.id,record.id));
  await resume(stale.id).expect(202);expect((await records.listEvents(org,record.id)).find(e=>e.id===stale.id)?.metadataJson).toMatchObject({state:'stale'});expect(work).toHaveBeenCalledTimes(3);
});

test('selected archive original: changed bytes fail GO and replay preserves one canonical link and one event',async()=>{
  const app=express();app.use(express.json());
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,orgRole:'owner',user:{id:user,role:'admin',accountType:'INTERNAL_USER'}});next();};
  const middleware={isAuthenticated:identity,tenantContext:identity,isAdminOrOwner:identity,assertInternalUser:()=>true};
  registerInboundOrderRoutes(app,middleware);registerAssistantExecutionRoutes(app,middleware);
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'owner'});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const {record}=await new InboundOrderService(records).createManualInboundOrder({organizationId:org,actorUserId:user,bodyText:'Archive review'});
  const [zip]=await db.insert(schema.fileRecords).values({organizationId:org,originalFilename:'held.zip',mimeType:'application/zip',sizeBytes:100}).returning();
  const [archive]=await db.insert(schema.inboundOrderFiles).values({organizationId:org,inboundRecordId:record.id,sourceFilename:'held.zip',mimeType:'application/zip',status:'quarantined',fileRecordId:zip.id}).returning();
  const scope={organizationId:org,userId:user},repo=new DrizzleAssistantRepository(),conversationId=(await repo.createConversation(scope)).id;
  const sourceId=randomUUID(),fileId=randomUUID(),provider=randomUUID(),bytes=Buffer.from('%PDF-1.7\nexact fixture evidence'),sha256=createHash('sha256').update(bytes).digest('hex');
  const prior=process.env.FILE_STORAGE_ROOT,root=await mkdtemp(path.join(tmpdir(),'ph-inbound-selected-'));process.env.FILE_STORAGE_ROOT=root;
  try{
    await writeFile(path.join(root,'source.pdf'),bytes);
    await db.insert(schema.storageProviderConfigs).values({id:provider,organizationId:org,providerType:'local_filesystem',role:'canonical',displayName:'Fixture storage',status:'validated',configJson:{}});
    await db.insert(schema.fileRecords).values({id:fileId,organizationId:org,originalFilename:'source.pdf',mimeType:'application/pdf',sizeBytes:bytes.length,checksum:sha256,lifecycleState:'stored_hot',createdByUserId:user});
    await db.insert(schema.storagePlacements).values({fileRecordId:fileId,providerConfigId:provider,localPathRef:'source.pdf',sizeBytes:bytes.length});
    await db.insert(schema.aiMessageAttachments).values({id:sourceId,orgId:org,conversationId,uploadedByUserId:user,fileRecordId:fileId,originalFilename:'source.pdf',mimeType:'application/pdf',sizeBytes:bytes.length});
    const gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)}),context=assistantContextEnvelopeSchema.parse({contextVersion:'v1',route:'/',pageTitle:'Inbound',capturedAt:new Date().toISOString(),unsavedChanges:false});
    const staff={...scope,organizationRole:'owner',email:null,permissions:['assistant.internal_staff'],ipAddress:null,userAgent:null},correlationId=randomUUID(),goal='Attach the selected extracted PO';
    const args={inboundRecordId:record.id,archiveFileId:archive.id,expectedEvidenceFingerprint:(await records.readEvidenceState(org,record.id)).fingerprint,attachmentId:sourceId,role:'po'};
    const review=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'inbound.upload_extracted_file',arguments:args},context:{scope,context,actor:staff,correlationId,conversationId,permissions:staff.permissions,goal,activeAttachmentIds:[sourceId]}});
    expect(review.status).toBe('succeeded');const turn=await repo.createFoundationTurn({...scope,actor:staff,conversationId,context,message:goal,response:'Review ready',correlationId,attachmentIds:[sourceId],structuredCards:review.presentation!.cards});
    const response=await request(app).post(`/api/assistant/conversations/${conversationId}/plans`).send({turnId:turn!.turnId,context}).expect(201);
    const {plan,confirmationToken}=response.body.data,go=()=>request(app).post(`/api/assistant/plans/${plan.id}/confirmations`).send({expectedPlanVersion:plan.planVersion,confirmationToken,context});
    await writeFile(path.join(root,'source.pdf'),Buffer.alloc(bytes.length,65));await go().expect(409);expect(await records.listFiles(org,record.id)).toHaveLength(1);
    await writeFile(path.join(root,'source.pdf'),bytes);await go().expect(200);await go().expect(200);
    const links=await records.listFiles(org,record.id);expect(links).toHaveLength(2);expect(links.find(f=>f.id!==archive.id)).toMatchObject({fileRecordId:fileId,checksum:sha256,sourceFilename:'source.pdf',role:'po',metadataJson:{extractedFromArchiveFileId:archive.id}});
    expect((await records.listEvents(org,record.id)).filter(e=>e.eventType==='archive.extracted_file_uploaded')).toHaveLength(1);
  }finally{if(prior===undefined)delete process.env.FILE_STORAGE_ROOT;else process.env.FILE_STORAGE_ROOT=prior;await rm(root,{recursive:true,force:true});}
});

test('mounted manual draft GET does not create a snapshot; explicit staff POST creates exactly one, and gateway reads identical data',async()=>{
  const {record}=await new InboundOrderService(records).createManualInboundOrder({organizationId:org,actorUserId:user,bodyText:'Synthetic staff draft'});
  const app=express();app.use(express.json());registerInboundOrderRoutes(app,{isAuthenticated:(req:any,_res:any,next:()=>void)=>{req.user={id:user};next();},tenantContext:(req:any,_res:any,next:()=>void)=>{req.organizationId=org;req.actorOrgRole='member';next();},assertInternalUser:()=>true});
  const url=`/api/inbound-orders/${record.id}/review-draft`,gateway=createCleanCapabilityGateway({vision:false,staffOperations:staffOperationsFor(app)});
  expect((await request(app).get(url)).body.data).toBeNull();expect(await records.listReviewSnapshots(org,record.id)).toHaveLength(0);
  const input={action:'initialize',expectedSnapshotId:null,expectedEvidenceFingerprint:null};expect((await request(app).post(url+'/manual').send(input)).status).toBe(200);
  expect((await request(app).post(url+'/manual').send(input)).status).toBe(409);
  const http=await request(app).get(url);expect(http.status).toBe(200);
  const ai=await gateway.execute({toolName:'application.dispatch',arguments:{operation:'inbound.review_draft',arguments:{inboundRecordId:record.id}},context:{scope:{organizationId:org,userId:user},actor:{organizationRole:'member'},permissions:['assistant.internal_staff'],conversationId:'c'} as any});
  expect(ai.status).toBe('succeeded');expect(JSON.parse(JSON.stringify(ai.result?.data))).toEqual(http.body.data);expect(await records.listReviewSnapshots(org,record.id)).toHaveLength(1);
});

test('mounted inbox rule review names the conflicting policy and rolls both changes back together',async()=>{
  const app=express();registerInboundOrderRoutes(app,{isAuthenticated:jest.fn(),tenantContext:jest.fn(),assertInternalUser:()=>true});
  const reg=staffOperationsFor(app),actor={organizationId:org,userId:user,organizationRole:'admin',permissions:[]};
  const op='inbound.create_ignore_rule',input={ruleType:'sender_email_exact',ruleValue:'buyer@customer.invalid'};
  await expect(reg.preview(op,{...actor,organizationRole:'employee',permissions:['admin']},input)).rejects.toMatchObject({status:404});
  await expect(reg.preview(op,actor,input)).rejects.toMatchObject({status:409});
  const reviewed={...input,resolveConflict:'disable_conflicting_rule'};
  expect(await reg.preview(op,actor,reviewed)).toMatchObject({preview:{details:{disableConflicts:[{ruleValue:input.ruleValue}]}}});
  await expect(db.transaction(async tx=>{await reg.execute(op,actor,reviewed,tx);throw Error('Rollback both rules');})).rejects.toThrow('Rollback both rules');
  expect((await records.listEmailTrustRules(org))[0].enabled).toBe(true);expect(await records.listEmailIgnoreRules(org)).toHaveLength(0);
});

test('mounted attachment classification stays scoped, rejects quarantined artwork, and rolls back with its outer transaction',async()=>{
  const app=express();registerInboundOrderRoutes(app,{isAuthenticated:jest.fn(),tenantContext:jest.fn(),assertInternalUser:()=>true});
  const reg=staffOperationsFor(app),actor={organizationId:org,userId:user,organizationRole:'employee',permissions:[]};
  const {record}=await new InboundOrderService(records).createManualInboundOrder({organizationId:org,actorUserId:user,bodyText:'Synthetic review'});
  const [file]=await db.insert(schema.inboundOrderFiles).values({organizationId:org,inboundRecordId:record.id,sourceFilename:'held.pdf',status:'quarantined'}).returning();
  const input={inboundRecordId:record.id,fileId:file.id,classification:'ARTWORK'};
  await expect(reg.preview('inbound.classify_file',actor,input)).rejects.toMatchObject({status:409});
  await expect(reg.preview('inbound.classify_file',{...actor,organizationId:'other'},input)).rejects.toMatchObject({status:404});
  const revised={...input,classification:'PO'};const before=await records.listFiles(org,record.id),events=await records.listEvents(org,record.id);
  await reg.preview('inbound.classify_file',actor,revised);
  await expect(db.transaction(async tx=>{await reg.execute('inbound.classify_file',actor,revised,tx);throw new Error('Rollback fixture');})).rejects.toThrow('Rollback fixture');
  expect(await records.listFiles(org,record.id)).toEqual(before);expect(await records.listEvents(org,record.id)).toEqual(events);
});

test('mounted inbound importer matches staff HTTP and immutable GO, with no provider call',async()=>{
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'member'});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  await discover();const [job]=await jobs();await db.update(schema.inboundEmailImportJobs).set({status:'failed'}).where(eq(schema.inboundEmailImportJobs.id,job.id));
  const actor={organizationId:org,userId:user,organizationRole:'member',permissions:['assistant.internal_staff']};
  const app=express();app.use(express.json());registerInboundOrderRoutes(app,{isAuthenticated:(req:any,_res:any,next:()=>void)=>{req.user={id:user};next();},tenantContext:(req:any,_res:any,next:()=>void)=>{req.organizationId=org;req.actorOrgRole='member';next();},assertInternalUser:()=>true});
  const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
  const op='inbound.retry_import',args={jobId:job.id};
  await expect(registry.preview(op,{...actor,organizationId:'other'},args)).rejects.toMatchObject({status:404});
  const prepare=async()=>{
    const {turn,context}=await saveNativeGoFixture(app,gateway,actor,op,args);
    const card=turn.assistantMessage.structuredCards?.map(c=>assistantStructuredCardSchema.parse(c)).find(c=>c.kind==='action_proposal');
    if(card?.kind!=='action_proposal')throw Error('Missing saved review');
    const conversationId=turn.assistantMessage.conversationId;
    const review=readNativeReview(card.plan,{...actor,conversationId,turnId:turn.turnId});
    const prepared=await runNativeReview(registry,actor,conversationId,turn.turnId,review,context);
    if(prepared.kind!=='prepared')throw Error('Missing confirmation');
    return ()=>runNativeReview(registry,actor,conversationId,turn.turnId,review,context,{planId:prepared.plan.id,expectedVersion:prepared.plan.version,token:prepared.token});
  };
  const stale=await prepare();expect((await jobs())[0].status).toBe('failed');
  await db.update(schema.inboundEmailImportJobs).set({attempts:2}).where(eq(schema.inboundEmailImportJobs.id,job.id));
  await expect(stale()).rejects.toThrow();expect((await jobs())[0].status).toBe('failed');
  const go=await prepare();await go();const committed=(await jobs())[0];expect(committed).toMatchObject({status:'waiting',attempts:0,actorUserId:user});
  await go();expect((await jobs())[0].updatedAt).toEqual(committed.updatedAt);
  const route=`/api/inbound-orders/email-imports/${job.id}/retry`;
  expect((await request(app).post(route)).status).toBe(409);expect((await jobs())[0].updatedAt).toEqual(committed.updatedAt);
  await db.update(schema.inboundEmailImportJobs).set({status:'failed',attempts:2}).where(eq(schema.inboundEmailImportJobs.id,job.id));
  const browser=await request(app).post(route);expect(browser.status).toBe(200);expect(browser.body.data).toEqual({jobId:job.id,queued:true});
  const afterHttp=(await jobs())[0];expect([afterHttp.status,afterHttp.attempts,afterHttp.actorUserId]).toEqual([committed.status,committed.attempts,committed.actorUserId]);
});

async function attentionRecord() {
  message.senderEmail = 'untrusted@unknown.invalid'; message.attachments = [attachment('unavailable')];
  await pull(service());
  expect((await jobs())[0].status).toBe('needs_attention');
  return (await inbound())[0];
}
async function dismissRecord(record: schema.InboundOrderRecord) {
  const fingerprint = (await records.getEvidenceState(org, record.id)).fingerprint;
  return new InboundOrderService(records).deleteQueueRecord({ organizationId: org, actorUserId: user,
    inboundRecordId: record.id, expectedEvidenceFingerprint: fingerprint, note: 'Not an order (isolated QA).' });
}

test.each(['delete', 'reject', 'ignore_once'] as const)('staff %s resolves import attention atomically and unchanged rediscovery stays dismissed', async action => {
  const record = await attentionRecord();
  const originalFiles = await records.listFiles(org, record.id);
  const fingerprint = (await records.getEvidenceState(org, record.id)).fingerprint;
  const result = await new InboundOrderService(records).applyBulkQueueAction({ organizationId: org, actorUserId: user,
    recordIds: [record.id], action, expectedEvidenceFingerprints: { [record.id]: fingerprint } });
  expect(result.errors).toEqual([]);
  expect((await jobs())[0]).toMatchObject({ status: 'skipped', errorCode: 'IMPORT_DISMISSED', claimToken: null, claimExpiresAt: null });
  expect(await imports.list(org)).toEqual([]);
  expect(await imports.list(org)).toEqual([]);
  expect(await records.listFiles(org, record.id)).toEqual(originalFiles);
  expect((await records.listEvents(org, record.id)).filter(e => e.eventType === 'email.import_dismissal_reconciled')).toHaveLength(1);
  const get = jest.fn(async () => message);
  await discover(); await service(provider({ getMessage: get })).recoverInterruptedImports(1);
  expect(get).not.toHaveBeenCalled(); expect(await inbound()).toHaveLength(1); expect(await jobs()).toHaveLength(1);
  expect(await imports.list(org)).toEqual([]);
  expect((await imports.list(org, true)).filter(job => job.workKind === 'message')).toEqual([expect.objectContaining({ status: 'skipped', errorCode: 'IMPORT_DISMISSED', canRetry: false })]);
  await expect(imports.retry(org, (await jobs())[0].id, user)).rejects.toThrow('Dismissed');
});

test('existing stale warnings reconcile idempotently from audited dismissal and retain original failure diagnostics', async () => {
  const record = await attentionRecord(); await dismissRecord(record);
  const [job] = await jobs();
  // Model an old warning left by the pre-fix code; do not delete its record/history.
  await db.update(schema.inboundEmailImportJobs).set({ status: 'failed', errorCode: 'OLD_PROVIDER_FAILURE', message: 'Historical import failure' }).where(eq(schema.inboundEmailImportJobs.id, job.id));
  expect(await imports.reconcileDismissed(org)).toBe(1);
  expect(await imports.reconcileDismissed(org)).toBe(0);
  expect(await imports.list(org)).toEqual([]);
  const reconciled = (await records.listEvents(org, record.id)).filter(e => e.eventType === 'email.import_dismissal_reconciled');
  expect(reconciled.some(e => e.metadataJson?.previousErrorCode === 'OLD_PROVIDER_FAILURE' && e.metadataJson?.previousMessage === 'Historical import failure')).toBe(true);
  expect((await imports.list(org, true))[0].canRetry).toBe(false);
});

test('stale retry cannot revive an old dismissed warning, including before progress is read', async () => {
  const record = await attentionRecord(); await dismissRecord(record); const [job] = await jobs();
  await db.update(schema.inboundEmailImportJobs).set({ status: 'needs_attention', errorCode: 'IMPORT_EVIDENCE_UNAVAILABLE' }).where(eq(schema.inboundEmailImportJobs.id, job.id));
  await expect(imports.retry(org, job.id, user)).rejects.toThrow('Dismissed');
  expect((await jobs())[0]).toMatchObject({ status: 'skipped', errorCode: 'IMPORT_DISMISSED' });
});

test('missing queue rows and unaudited terminal states never prove intentional dismissal', async () => {
  const record = await attentionRecord(); const [job] = await jobs();
  await db.update(schema.inboundOrderRecords).set({ status: 'terminal', reviewOutcome: 'deleted' }).where(eq(schema.inboundOrderRecords.id, record.id));
  expect(await imports.reconcileDismissed(org)).toBe(0);
  expect(await imports.list(org)).toEqual([expect.objectContaining({ id: job.id, status: 'needs_attention' })]);
  await db.update(schema.inboundEmailImportJobs).set({ inboundRecordId: null }).where(eq(schema.inboundEmailImportJobs.id, job.id));
  expect(await imports.list(org)).toEqual([expect.objectContaining({ id: job.id, status: 'needs_attention', inboundRecordId: null })]);
});

test('changed evidence invalidates prior import dismissal and retains genuine failures and approval guards', async () => {
  const record = await attentionRecord(); await dismissRecord(record);
  const current = (await records.getRecord(org, record.id))!;
  await db.update(schema.inboundOrderRecords).set({ rawPayloadJson: { ...current.rawPayloadJson, bodyText: 'New order information after dismissal.' } }).where(eq(schema.inboundOrderRecords.id, record.id));
  await records.getEvidenceState(org, record.id);
  expect((await imports.list(org))[0]).toMatchObject({ status: 'needs_attention', errorCode: 'IMPORT_DISMISSAL_REVIEW_REQUIRED' });
  expect(await records.getRecord(org, record.id)).toMatchObject({ status: 'needs_review' });
  await expect(records.assertImportComplete(org, record.id)).rejects.toThrow();
  expect((await records.listEvents(org, record.id)).some(e => e.eventType === 'email.import_dismissal_invalidated')).toBe(true);
});

test('active Order file ownership protects evidence even if its inbound request is dismissed', async () => {
  const record = await attentionRecord(); const [file] = await records.listFiles(org, record.id);
  const [physical] = await db.insert(schema.fileRecords).values({ organizationId: org, originalFilename: 'Retained.pdf', mimeType: 'application/pdf', sizeBytes: 4 }).returning();
  await db.update(schema.inboundOrderFiles).set({ fileRecordId: physical.id }).where(eq(schema.inboundOrderFiles.id, file.id));
  const [order] = await db.insert(schema.orders).values({ organizationId: org, orderNumber: 'PROTECTED-QA', createdByUserId: user }).returning();
  const [association] = await db.insert(schema.orderAttachments).values({ orderId: order.id, fileRecordId: physical.id, fileName: 'Retained.pdf' }).returning();
  await dismissRecord(record);
  expect((await imports.list(org))[0].status).toBe('needs_attention');
  expect(await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id, association.id))).toEqual([association]);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.id, order.id))).toEqual([order]);
});

test('another request sharing a physical file or combined-source linkage prevents automatic resolution', async () => {
  const record = await attentionRecord();
  const [physical] = await db.insert(schema.fileRecords).values({ organizationId: org, originalFilename: 'Shared.pdf', mimeType: 'application/pdf', sizeBytes: 4 }).returning();
  const [file] = await records.listFiles(org, record.id);
  await db.update(schema.inboundOrderFiles).set({ fileRecordId: physical.id }).where(eq(schema.inboundOrderFiles.id, file.id));
  const [other] = await db.insert(schema.inboundOrderRecords).values({ organizationId: org, sourceType: 'manual', status: 'needs_review' }).returning();
  await db.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: other.id, sourceFilename: 'Shared.pdf', fileRecordId: physical.id });
  await dismissRecord(record);
  expect((await imports.list(org))[0].status).toBe('needs_attention');
  await db.update(schema.inboundOrderFiles).set({ fileRecordId: null }).where(eq(schema.inboundOrderFiles.inboundRecordId, other.id));
  await db.update(schema.inboundOrderRecords).set({ normalizedPayloadJson: { combinedSources: [{ recordId: record.id }] } }).where(eq(schema.inboundOrderRecords.id, other.id));
  expect(await imports.reconcileDismissed(org)).toBe(0);
  expect((await imports.list(org))[0].status).toBe('needs_attention');
});

test('provider scope conflicts and other tenants remain unchanged during reconciliation', async () => {
  const record = await attentionRecord(); await dismissRecord(record); const [job] = await jobs();
  await db.update(schema.inboundEmailImportJobs).set({ status: 'failed', errorCode: 'PROVIDER_CONFLICT', providerAccount: 'different@account.invalid' }).where(eq(schema.inboundEmailImportJobs.id, job.id));
  expect(await imports.reconcileDismissed(org)).toBe(0);
  expect((await imports.list(org))[0]).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_CONFLICT' });
  const before = await jobs(); expect(await imports.reconcileDismissed('foreign-tenant')).toBe(0);
  expect(await imports.list('foreign-tenant', true)).toEqual([]);
  await expect(imports.retry('foreign-tenant', job.id, user)).rejects.toThrow();
  expect(await jobs()).toEqual(before);
});

test('a concurrent worker cannot publish or recreate attention after staff dismissal supersedes its claim', async () => {
  const record = await attentionRecord(); const [job] = await jobs();
  await imports.retry(org, job.id, user);
  const entered = deferred(), release = deferred();
  const recovery = service(provider({ getMessage: async () => { entered.resolve(); await release.promise; return message; } })).recoverInterruptedImports(1);
  await entered.promise;
  try { await dismissRecord(record); } finally { release.resolve(); }
  await recovery;
  expect((await jobs())[0]).toMatchObject({ status: 'skipped', errorCode: 'IMPORT_DISMISSED', claimToken: null });
  expect(await imports.list(org)).toEqual([]);
  expect((await records.listEvents(org, record.id)).some(e => e.eventType === 'email.import_dismissal_reconciled' && e.metadataJson?.supersededActiveClaim === true)).toBe(true);
});

async function enrollDiscovery() {
  process.env.WORKER_INBOUND_EMAIL_DISCOVERY_ENABLED = 'true';
  process.env.INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS = mailbox.id;
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'admin'});
}
const discoveryJobs = () => db.select().from(schema.inboundEmailImportJobs).where(and(
  eq(schema.inboundEmailImportJobs.organizationId, org), eq(schema.inboundEmailImportJobs.workKind, 'discovery')));

test('scheduled discovery is disabled by default and requires both recovery and explicit mailbox enrollment', async () => {
  const s = service();
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  await enrollDiscovery();
  delete process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED;
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED = 'true';
  process.env.INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS = '*';
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  process.env.INBOUND_EMAIL_DISCOVERY_MAILBOX_IDS = mailbox.id;
  process.env.WORKERS_ENABLED = 'false';
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  expect(await discoveryJobs()).toHaveLength(0);
});

test('competing scheduled ticks persist one discovery window, then recovery imports without a manual pull', async () => {
  await enrollDiscovery();
  expect((await Promise.all([service().scheduleAutomaticDiscovery(),service(provider(),second).scheduleAutomaticDiscovery()]))
    .reduce((sum,n)=>sum+n,0)).toBe(1);
  expect(await discoveryJobs()).toHaveLength(1);
  await service().recoverInterruptedImports(3);
  expect(await inbound()).toHaveLength(1);
  expect(await aiJobs()).toHaveLength(1);
  expect(await service().scheduleAutomaticDiscovery()).toBe(0);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
});

test('scheduling enforces tenant, mailbox eligibility, active organization and current administrator membership', async () => {
  await enrollDiscovery(); const s=service();
  process.env.INBOUND_EMAIL_IMPORT_ORGANIZATION_IDS='another-tenant';
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  process.env.INBOUND_EMAIL_IMPORT_ORGANIZATION_IDS=org;
  await db.update(schema.inboundEmailMailboxes).set({enabled:false}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  await db.update(schema.inboundEmailMailboxes).set({enabled:true}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  await db.update(schema.organizations).set({isArchived:true}).where(eq(schema.organizations.id,org));
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  await db.update(schema.organizations).set({isArchived:false}).where(eq(schema.organizations.id,org));
  await db.update(schema.userOrganizations).set({role:'member'}).where(eq(schema.userOrganizations.userId,user));
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  expect(await discoveryJobs()).toHaveLength(0);
});

test('paused intake prevents scheduling and scheduled imports retain the canonical blacklist', async () => {
  await enrollDiscovery(); const s=service();
  await db.update(schema.organizations).set({settings:{preferences:{inboundEmail:{inboundEmailPullPaused:true}}} as any}).where(eq(schema.organizations.id,org));
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  await db.update(schema.organizations).set({settings:{preferences:{inboundEmail:{inboundEmailPullPaused:false}}} as any}).where(eq(schema.organizations.id,org));
  await records.createEmailIgnoreRule({organizationId:org,ruleType:'sender_email_exact',ruleValue:message.senderEmail!,createdByUserId:user,enabled:true});
  expect(await s.scheduleAutomaticDiscovery()).toBe(1);
  await s.recoverInterruptedImports(3);
  expect(await inbound()).toHaveLength(0); expect(await aiJobs()).toHaveLength(0);
  expect((await jobs())[0].status).toBe('skipped');
});

test('scheduled pagination checkpoints the entire bounded window without dropping messages beyond one claim budget', async () => {
  const options={...inboundGmailDiscoveryOptions(mailbox,2,new Date()),drainWindow:true,scheduledThrough:Math.floor(Date.now()/1000)};
  await imports.beginDiscovery(mailbox,user,options);
  const first=(await imports.claim({organizationId:org,mailboxId:mailbox.id,workKind:'discovery'}))!;
  await imports.discoveryPage(first,mailbox,[{messageId:'one',threadId:null},{messageId:'two',threadId:null}],'next-page');
  expect((await discoveryJobs())[0]).toMatchObject({status:'waiting',attempts:0,discoveryJson:{processed:0,pageToken:'next-page',query:options.query}});
  const replacement=(await new InboundEmailImportRepository(second as any).claim({organizationId:org,mailboxId:mailbox.id,workKind:'discovery'}))!;
  await expect(imports.discoveryPage(first,mailbox,[{messageId:'stale',threadId:null}])).rejects.toThrow();
  await imports.discoveryPage(replacement,mailbox,[{messageId:'three',threadId:null}]);
  expect((await discoveryJobs())[0].status).toBe('complete');
  expect((await jobs()).map(j=>j.providerMessageId).sort()).toEqual(['one','three','two']);
});

test('completed scheduled windows retain the configured lookback; failures remain visible and block automatic replacement', async () => {
  await enrollDiscovery(); const s=service(); await s.scheduleAutomaticDiscovery();
  let [first]=await discoveryJobs();
  const claimed=(await imports.claim({organizationId:org,mailboxId:mailbox.id,workKind:'discovery'}))!;
  await imports.fail(claimed,'IMPORT_PROVIDER_UNAVAILABLE',true);
  expect(await s.scheduleAutomaticDiscovery()).toBe(0);
  await imports.retry(org,first.id,user);
  await s.recoverInterruptedImports(3);
  await db.update(schema.inboundEmailImportJobs).set({createdAt:new Date(Date.now()-600_000)}).where(eq(schema.inboundEmailImportJobs.id,first.id));
  expect(await s.scheduleAutomaticDiscovery()).toBe(1);
  const next=(await discoveryJobs()).find(job=>job.id!==first.id)!;
  expect(next.discoveryJson!.query).not.toContain(`after:${first.discoveryJson!.scheduledThrough!-120}`);
  const afterValues = [...next.discoveryJson!.query.matchAll(/after:(\d+)/g)].map(match=>Number(match[1]));
  expect(afterValues.length).toBeGreaterThan(0);
  expect(afterValues.every(value=>value<=Math.floor(Date.now()/1000)-13*86400)).toBe(true);
  expect(next.discoveryJson!.query).toMatch(/before:\d+/);
  await s.recoverInterruptedImports(3);
  expect(await inbound()).toHaveLength(1); expect(await aiJobs()).toHaveLength(1);
  expect(await jobs()).toHaveLength(1);
});

test('scheduled queries retain read mail and bound custom queries even without a date restriction', async () => {
  await enrollDiscovery();
  await db.update(schema.inboundEmailMailboxes).set({settingsJson:{gmailQuery:'is:unread subject:synthetic',labelIds:['UNREAD','QA'],lookbackDays:1}})
    .where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  expect(await service().scheduleAutomaticDiscovery()).toBe(1);
  const [job]=await discoveryJobs();
  expect(job.discoveryJson!.labelIds).toEqual(['QA']);
  expect(job.discoveryJson!.query).toContain('{is:read is:unread}');
  expect(job.discoveryJson!.query).toMatch(/after:\d+/);
  expect(job.discoveryJson!.query).toMatch(/before:\d+/);
});

test('discovered IDs survive detail failure and a later empty discovery window',async()=>{
  const s=service(provider({getMessage:async()=>{throw new Error('private provider error');},listRecentMessages:async(_m,_l,onPage)=>{await onPage!([{messageId:message.messageId,threadId:null}]);throw new Error('private provider error');}}));
  expect((await pull(s)).summary.failed).toBeGreaterThanOrEqual(1);expect(await jobs()).toHaveLength(1);expect(await inbound()).toHaveLength(0);
  await db.update(schema.inboundEmailMailboxes).set({lastPulledAt:new Date('2099-01-01'),settingsJson:{lookbackDays:1}}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  const list=jest.fn(async()=>[]);const resumed=service(provider({listRecentMessages:list}));
  await due();await resumed.recoverInterruptedImports(1);
  expect(list).not.toHaveBeenCalled();expect(await inbound()).toHaveLength(1);expect((await jobs())[0].status).toBe('complete');
  expect(await aiJobs()).toHaveLength(1);
});
test('saved discovery query survives interruption before a page commits and a moved lookback',async()=>{
  const options=inboundGmailDiscoveryOptions(mailbox,2,new Date('2026-01-15T12:00:00Z'));
  await imports.beginDiscovery(mailbox,user,options);const seen:string[]=[];let fail=true;
  const adapter=provider({listRecentMessages:async(_m,_limit,onPage,checkpoint)=>{
    seen.push(checkpoint!.query);if(fail)throw new Error('Simulated interruption before page persistence');
    await onPage!([{messageId:message.messageId,threadId:null}]);return[];
  }});
  await service(adapter).recoverInterruptedImports(1);expect(await jobs()).toHaveLength(0);
  await db.update(schema.inboundEmailMailboxes).set({settingsJson:{gmailQuery:'newer_than:1d'},lastPulledAt:new Date('2099-01-01')}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  fail=false;await due();await service(adapter).recoverInterruptedImports(2);
  expect(seen).toEqual([options.query,options.query]);expect(options.query).not.toContain('newer_than:');
  expect(await inbound()).toHaveLength(1);expect((await jobs())[0].status).toBe('complete');
});
test('provider IDs and next page checkpoint commit together; recovery starts at the saved cursor',async()=>{
  const options=inboundGmailDiscoveryOptions(mailbox,2,new Date());await imports.beginDiscovery(mailbox,user,options);
  let first=true;const tokens:Array<string|undefined>=[];const secondId=randomUUID();
  const s=service(provider({listRecentMessages:async(_m,_l,onPage,checkpoint)=>{
    tokens.push(checkpoint?.pageToken);
    if(first){first=false;await onPage!([{messageId:message.messageId,threadId:null}],'page-two');throw new Error('Interrupted after page commit');}
    await onPage!([{messageId:secondId,threadId:null}]);return[];
  },getMessage:async(_m,id)=>({...message,messageId:id})}));
  await s.recoverInterruptedImports(1);expect(await jobs()).toHaveLength(1);
  const [checkpoint]=await db.select().from(schema.inboundEmailImportJobs).where(and(eq(schema.inboundEmailImportJobs.organizationId,org),eq(schema.inboundEmailImportJobs.workKind,'discovery')));
  expect(checkpoint.discoveryJson).toMatchObject({processed:1,pageToken:'page-two'});
  await due();await s.recoverInterruptedImports(3);
  expect(tokens).toEqual([undefined,'page-two']);expect(await inbound()).toHaveLength(2);expect(await jobs()).toHaveLength(2);
});
test('an invalid saved page token retries the same bounded absolute window without losing existing IDs',async()=>{
  const options={...inboundGmailDiscoveryOptions(mailbox,2,new Date()),pageToken:'expired-token',processed:1};
  await imports.beginDiscovery(mailbox,user,options);let fail=true;const seen:Array<any>=[];
  const s=service(provider({listRecentMessages:async(_m,_l,onPage,checkpoint)=>{
    seen.push(checkpoint);if(fail)throw Object.assign(new Error('Invalid cursor'),{status:400});await onPage!([{messageId:message.messageId,threadId:null}]);return[];
  }}));
  await s.recoverInterruptedImports(1);fail=false;await due();await s.recoverInterruptedImports(2);
  expect(seen[1]).toMatchObject({query:options.query,processed:0});expect(seen[1].pageToken).toBeUndefined();expect(await inbound()).toHaveLength(1);
});
test('inbound identity and incomplete manifest persist before attachment download; approval fails closed',async()=>{
  message.attachments=[attachment('first')];const entered=deferred(),release=deferred();
  const s=service(provider({downloadAttachment:async()=>{entered.resolve();await release.promise;return{buffer:Buffer.from('test'),mimeType:'application/pdf',sizeBytes:4};}}));
  const running=pull(s);
  try{
    await entered.promise;const [record]=await inbound();expect(record.normalizedPayloadJson.importIncomplete).toBe(true);
    expect((await jobs())[0].inboundRecordId).toBe(record.id);expect(await aiJobs()).toHaveLength(0);
    await expect(records.assertImportComplete(org,record.id)).rejects.toThrow('incomplete');
    await expect(records.updateRecordWithEvent({organizationId:org,inboundRecordId:record.id,patch:{status:'ready'},event:{actorType:'user',eventType:'review.status_updated'}})).rejects.toThrow();
  }finally{release.resolve();await running;}
  expect((await jobs())[0].status).toBe('complete');expect((await inbound())[0].normalizedPayloadJson.importIncomplete).toBe(false);
});
test('partial attachment import resumes failed bytes without duplicating the stored attachment or AI work',async()=>{
  message.attachments=[attachment('one'),attachment('two')];let fail=true;const downloads:string[]=[];
  const s=service(provider({downloadAttachment:async(_m,_message,a)=>{downloads.push(a.attachmentId!);if(fail&&a.attachmentId==='two')throw new Error('private OAuth token');return{buffer:Buffer.from('test'),mimeType:'application/pdf',sizeBytes:4};}}));
  await pull(s);const [record]=await inbound();
  expect((await jobs())[0].status).toBe('retrying');expect(await records.listFiles(org,record.id)).toHaveLength(2);expect(await aiJobs()).toHaveLength(0);
  const [pullState]=await db.select().from(schema.inboundEmailMailboxes).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));expect(pullState.lastPullStatus).toBe('failed');
  fail=false;await due();await s.recoverInterruptedImports(1);
  expect((await jobs())[0].status).toBe('complete');const files=await records.listFiles(org,record.id);
  expect(files).toHaveLength(2);expect(files.every(file=>file.status==='available'&&file.fileRecordId)).toBe(true);
  expect(downloads.filter(id=>id==='one')).toHaveLength(1);expect(downloads.filter(id=>id==='two')).toHaveLength(2);
  expect(await aiJobs()).toHaveLength(1);await pull(s);await s.recoverInterruptedImports();expect(await inbound()).toHaveLength(1);expect(await aiJobs()).toHaveLength(1);
});
test('failed completion rolls back AI scheduling and import completion together',async()=>{
  const original=InboundOrdersRepository.prototype.completeEmailImport;
  const fail=jest.spyOn(InboundOrdersRepository.prototype,'completeEmailImport').mockImplementation(async function(this:InboundOrdersRepository,...args){
    await original.apply(this,args);throw new Error('Synthetic completion interruption');
  });
  const s=service();try{await pull(s);}finally{fail.mockRestore();}
  expect((await jobs())[0].status).toBe('retrying');expect((await inbound())[0].normalizedPayloadJson.importIncomplete).toBe(true);expect(await aiJobs()).toHaveLength(0);
  await due();await s.recoverInterruptedImports(1);expect((await jobs())[0].status).toBe('complete');expect(await aiJobs()).toHaveLength(1);
});
test('competing recovery workers and repeated discovery have a single mailbox owner',async()=>{
  await Promise.all([discover(),discover()]);const entered=deferred(),release=deferred();let calls=0;
  const adapter=provider({getMessage:async()=>{calls++;entered.resolve();await release.promise;return message;}});
  const a=service(adapter),b=service(adapter,second);const running=a.recoverInterruptedImports(1);
  try{await entered.promise;expect(await b.recoverInterruptedImports(1)).toEqual({processed:0});expect(await imports.claim({organizationId:org,mailboxId:mailbox.id})).toBeNull();}
  finally{release.resolve();await running;}
  expect(calls).toBe(1);expect(await inbound()).toHaveLength(1);expect(await jobs()).toHaveLength(1);
});
test('an abandoned importer cannot persist after a replacement imports the same attachment',async()=>{
  message.attachments=[attachment('one')];await discover();const old=(await imports.claim({organizationId:org,mailboxId:mailbox.id}))!;
  const entered=deferred(),release=deferred();const first=service(provider({downloadAttachment:async()=>{entered.resolve();await release.promise;return{buffer:Buffer.from('test'),mimeType:'application/pdf',sizeBytes:4};}}));
  const running=(first as any).resumeImport(old);
  try{await entered.promise;await expire(old);await service().recoverInterruptedImports(1);expect((await jobs())[0]).toMatchObject({status:'complete',attempts:2});}
  finally{release.resolve();await running;}
  const [record]=await inbound();expect(await records.listFiles(org,record.id)).toHaveLength(1);
  expect(await db.select().from(schema.fileRecords).where(eq(schema.fileRecords.organizationId,org))).toHaveLength(1);
  expect(await aiJobs()).toHaveLength(1);
});
test('exhausted downloads have a staff retry path and safe diagnostics',async()=>{
  message.attachments=[attachment('one')];let fail=true;
  const s=service(provider({downloadAttachment:async()=>{if(fail)throw new Error('secret provider body');return{buffer:Buffer.from('test'),mimeType:'application/pdf',sizeBytes:4};}}));
  await pull(s);for(let n=0;n<2;n++){await due();await s.recoverInterruptedImports(1);}
  expect((await jobs())[0]).toMatchObject({status:'failed',attempts:3,discoveryJson:{headers:{subject:message.subject}}});expect(await s.recoverInterruptedImports()).toEqual({processed:0});
  expect(JSON.stringify(await jobs())).not.toContain('secret provider body');
  const job=(await jobs())[0];await imports.retry(org,job.id,user);await expect(imports.retry(org,job.id,user)).rejects.toThrow();
  fail=false;await s.recoverInterruptedImports(1);expect((await jobs())[0]).toMatchObject({status:'complete',attempts:1});
});
test('abandoned claims become terminal after three deaths and can be retried by staff',async()=>{
  await discover();for(let n=1;n<=3;n++){const job=(await imports.claim({organizationId:org,mailboxId:mailbox.id}))!;expect(job.attempts).toBe(n);await expire(job);}
  expect(await imports.claim({organizationId:org,mailboxId:mailbox.id})).toBeNull();expect((await jobs())[0]).toMatchObject({status:'failed',errorCode:'IMPORT_ABANDONED_LIMIT'});
  await imports.retry(org,(await jobs())[0].id,user);await service().recoverInterruptedImports(1);expect((await jobs())[0].status).toBe('complete');
});
test('terminated worker leaves a durable incomplete import which a new process can recover',async()=>{
  message.attachments=[attachment('crash')];await discover();
  const env:NodeJS.ProcessEnv={...process.env,INBOUND_IMPORT_CRASH_CHILD:'true',INBOUND_IMPORT_SYNTHETIC_MESSAGE:JSON.stringify(message)};
  for(const key of ['DATABASE_URL','MIGRATION_DATABASE_URL','DIRECT_DATABASE_URL'])delete env[key];
  const child=spawn(process.execPath,['node_modules/jest/bin/jest.js','--config','jest.inbound-postgres.config.js','--runInBand',
    '--testMatch','**/inboundImportCrash.postgres.child.ts','--runTestsByPath','server/tests/helpers/inboundImportCrash.postgres.child.ts'],
    {cwd:process.cwd(),env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  const closed=new Promise<void>(resolve=>child.once('close',()=>resolve()));let entered=false,text='';let timeout:ReturnType<typeof setTimeout>;
  try{
    await new Promise<void>((resolve,reject)=>{
      timeout=setTimeout(()=>reject(new Error('Import worker did not reach its controlled download boundary')),20000);
      child.stdout.on('data',chunk=>{text+=String(chunk);if(text.includes('INBOUND_IMPORT_DOWNLOAD_ENTERED')){entered=true;resolve();}});
      child.stderr.resume();child.once('error',reject);child.once('exit',()=>{if(!entered)reject(new Error('Import worker exited before download'));});
    }).finally(()=>clearTimeout(timeout!));
    const job=(await jobs())[0];expect(job.inboundRecordId).toBeTruthy();expect((await inbound())[0].normalizedPayloadJson.importIncomplete).toBe(true);
    child.kill('SIGKILL');await closed;expect((await jobs())[0].status).toBe('importing');
    await expire(job);await service().recoverInterruptedImports(1);
    expect((await jobs())[0]).toMatchObject({status:'complete',attempts:2});expect(await inbound()).toHaveLength(1);
    expect(await records.listFiles(org,job.inboundRecordId!)).toHaveLength(1);expect(await aiJobs()).toHaveLength(1);
  }finally{child.kill('SIGKILL');await closed;}
},40000);
test('permanent provider failures retain identity without automatic retry',async()=>{
  await discover();await service(provider({getMessage:async()=>{throw Object.assign(new Error('private URL'),{response:{status:404}});}})).recoverInterruptedImports(1);
  expect((await jobs())[0]).toMatchObject({status:'failed',errorCode:'IMPORT_PROVIDER_UNAVAILABLE',attempts:1});expect(await inbound()).toHaveLength(0);
});
test('untrusted or unavailable attachments retain approval guard but schedule one partial AI draft after import settles',async()=>{
  message.senderEmail='untrusted@unknown.invalid';message.attachments=[attachment('PO')];const download=jest.fn(async()=>{throw new Error('Must not download');});
  await pull(service(provider({downloadAttachment:download})));
  const [record]=await inbound();expect((await jobs())[0].status).toBe('needs_attention');expect(download).not.toHaveBeenCalled();
  expect(record.normalizedPayloadJson.importIncomplete).toBe(true);
  expect(record.normalizedPayloadJson.partialDraftEligible).toBe(true);
  expect(await aiJobs()).toHaveLength(1);
  await pull(service(provider({downloadAttachment:download})));
  expect(await aiJobs()).toHaveLength(1);
  await expect(records.assertImportComplete(org,record.id)).rejects.toThrow();
});

test('stored quarantined ZIP is retained and partial draft work is queued once without approval',async()=>{
  message.bodyText='Please make 20 two-sided yard signs by Monday evening. Artwork is attached.';
  message.attachments=[{filename:'Archive.zip',mimeType:'application/zip',size:4,attachmentId:'archive'}];
  await pull(service(provider({downloadAttachment:async()=>({buffer:Buffer.from('PK\\u0003\\u0004'),mimeType:'application/zip',sizeBytes:4})})));
  const [record]=await inbound();const [file]=await records.listFiles(org,record.id);
  expect(file).toMatchObject({sourceFilename:'Archive.zip',status:'quarantined'});
  expect(file.fileRecordId).toBeTruthy();
  expect(record.normalizedPayloadJson).toMatchObject({importIncomplete:true,partialDraftEligible:true});
  expect((await aiJobs()).map(job=>job.status)).toEqual(['waiting']);
  const parsed=inboundOrderParsedDraftSchema.parse({customer:{sourceEmail:'buyer@customer.invalid'},order:{},
    lineItems:[{sourceText:'20 two-sided yard signs',productName:'Yard Signs',quantity:20,optionTexts:['two-sided']}],
    artwork:[],globalWarnings:[],missingDecisions:[]});
  const parser=new InboundOrderParsingService(records,()=>({generateJson:async()=>({provider:'stub',model:'synthetic',rawText:JSON.stringify(parsed),parsed})} as any),
    {buildEvidenceBundle:async()=>({items:[],conflicts:[]})} as any);
  const parsedResult=await parser.parseInboundOrderRecord({organizationId:org,inboundRecordId:record.id,actorUserId:user});
  expect(parsedResult.draft?.lineItems[0].quantity).toBe(20);
  expect(parsedResult.draft?.missingDecisions).toEqual(expect.arrayContaining([expect.objectContaining({field:'attachments',severity:'blocking'})]));
  const review=await new InboundOrderService(records).getReviewDraft({organizationId:org,inboundRecordId:record.id,actorUserId:user});
  expect(review.status).toBe('draft');
  expect(review.reviewedArtworkJson.status).toBe('missing');
  expect((await records.listReviewSnapshots(org,record.id))[0].payloadJson).toMatchObject({metadata:{evidenceCoverage:{
    coveredFingerprint:(await records.getEvidenceState(org,record.id)).fingerprint,importIncomplete:true,
    unresolvedAttachments:[{fileId:file.id,filename:'Archive.zip'}],
  }}});
  await expect(records.assertImportComplete(org,record.id)).rejects.toThrow();
  await expect(records.updateRecordWithEvent({organizationId:org,inboundRecordId:record.id,patch:{status:'ready'},event:{actorType:'user',eventType:'review.status_updated'}})).rejects.toThrow();
  await pull(service(provider({downloadAttachment:async()=>{throw new Error('Unchanged archive must not redownload');}})));
  expect(await aiJobs()).toHaveLength(1);
  expect((await records.listFiles(org,record.id))[0].fileRecordId).toBe(file.fileRecordId);
  await records.updateFile({organizationId:org,inboundRecordId:record.id,fileId:file.id,patch:{metadataJson:{...file.metadataJson,
    attachmentClassification:{classification:'OTHER',source:'manual_override',confidence:100,reasons:['Synthetic staff classification']}}}});
  await expect(records.assertImportComplete(org,record.id)).rejects.toThrow();
});
test('known unavailable legacy attachments cannot bypass evidence checks without an import job',async()=>{
  const [record]=await db.insert(schema.inboundOrderRecords).values({organizationId:org,sourceType:'email',status:'needs_review'}).returning();
  await records.createFile({organizationId:org,inboundRecordId:record.id,sourceFilename:'PO.pdf',status:'quarantined',metadataJson:{attachmentState:'download_failed'}});
  await expect(records.assertImportComplete(org,record.id)).rejects.toThrow('attachments are unavailable');
  await expect(records.updateRecordWithEvent({organizationId:org,inboundRecordId:record.id,patch:{status:'ready'},event:{actorType:'user',eventType:'review.status_updated'}})).rejects.toThrow();
  expect(await jobs()).toHaveLength(0);
});
test('deliberate staff attachment exclusions survive retries and reconcile completeness explicitly',async()=>{
  message.senderEmail='untrusted@unknown.invalid';message.attachments=[attachment('PO')];const download=jest.fn(async()=>{throw new Error('Must retain staff exclusion');});
  const s=service(provider({downloadAttachment:download}));await pull(s);const [record]=await inbound();const [file]=await records.listFiles(org,record.id);
  await records.updateFile({organizationId:org,inboundRecordId:record.id,fileId:file.id,patch:{role:'other',metadataJson:{...file.metadataJson,
    manualAttachmentClassification:true,attachmentClassification:{classification:'OTHER',source:'manual_override',confidence:100,reasons:['Deliberately excluded by staff']}}}});
  await imports.retry(org,(await jobs())[0].id,user);await s.recoverInterruptedImports(1);
  expect((await jobs())[0].status).toBe('complete');expect(download).not.toHaveBeenCalled();
  expect((await records.listFiles(org,record.id))[0].metadataJson.attachmentClassification).toMatchObject({classification:'OTHER',source:'manual_override'});
  expect((await records.getRecord(org,record.id))?.normalizedPayloadJson.importIncomplete).toBe(false);
});
test('blacklist rules still exclude recovered messages without business dismissal or downloads',async()=>{
  message.attachments=[attachment('one')];await discover();
  await records.createEmailIgnoreRule({organizationId:org,ruleType:'sender_email_exact',ruleValue:'buyer@customer.invalid',createdByUserId:user,enabled:true});
  const download=jest.fn(async()=>{throw new Error('Must not download');});await service(provider({downloadAttachment:download})).recoverInterruptedImports(1);
  expect((await jobs())[0].status).toBe('skipped');expect(await inbound()).toHaveLength(0);expect(download).not.toHaveBeenCalled();
});
test('tenant, provider account and mailbox eligibility boundaries are retained',async()=>{
  await discover();const job=(await jobs())[0];await expect(imports.retry('foreign',job.id,user)).rejects.toThrow();
  await expect(imports.beginDiscovery({...mailbox,organizationId:'foreign'},user,inboundGmailDiscoveryOptions(mailbox,1,new Date()))).rejects.toThrow();
  expect(await imports.list('foreign')).toEqual([]);await expect(imports.discover({...mailbox,organizationId:'foreign'},user,[{messageId:message.messageId,threadId:null}])).rejects.toThrow();
  await db.update(schema.inboundEmailMailboxes).set({enabled:false}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  expect(await service().recoverInterruptedImports(1)).toEqual({processed:0});
  await db.update(schema.inboundEmailMailboxes).set({enabled:true,emailAddress:'replacement@shop.invalid'}).where(eq(schema.inboundEmailMailboxes.id,mailbox.id));
  const get=jest.fn(async()=>message);await service(provider({getMessage:get})).recoverInterruptedImports(1);expect(get).not.toHaveBeenCalled();expect((await jobs())[0].status).toBe('failed');
});
test('rollout disabled retains work and never contacts the provider',async()=>{
  await discover();delete process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED;const get=jest.fn(async()=>message);
  expect(await service(provider({getMessage:get})).recoverInterruptedImports(1)).toEqual({processed:0});expect(get).not.toHaveBeenCalled();expect((await jobs())[0].status).toBe('waiting');
});
test('thread recovery preserves staff edits and prior dismissal history while new evidence reopens review',async()=>{
  message.threadId='synthetic-thread';const s=service(provider({getThreadMessages:async()=>[message]}));await pull(s);
  const [record]=await inbound();const state=await records.getEvidenceState(org,record.id);
  const attempt=await records.createParseAttempt({organizationId:org,inboundOrderRecordId:record.id,status:'success',rawResponse:{inboundEvidenceFingerprint:state.fingerprint}});
  const saved=await records.createReviewSnapshotWithEvent({snapshot:{organizationId:org,inboundRecordId:record.id,snapshotType:'approval',payloadJson:{reviewNotes:'Staff edit retained',metadata:{snapshotKind:'editable_review_draft'}}},
    evidenceSourceParseAttemptId:attempt.id,event:{actorType:'user',eventType:'review.saved'}});
  await records.updateRecordWithEvent({organizationId:org,inboundRecordId:record.id,expectedEvidenceFingerprint:state.fingerprint,patch:{status:'ignored',reviewOutcome:'ignored'},event:{actorType:'user',actorUserId:user,eventType:'review.ignored'}});
  const secondMessage={...message,messageId:randomUUID(),receivedAt:new Date(Date.now()+1000),bodyText:'A revised request'};
  await imports.discover(mailbox,user,[{messageId:secondMessage.messageId,threadId:message.threadId}]);
  const recovery=service(provider({getMessage:async()=>secondMessage,getThreadMessages:async()=>[message,secondMessage]}));await recovery.recoverInterruptedImports(1);
  expect(await inbound()).toHaveLength(1);expect(await records.getRecord(org,record.id)).toMatchObject({status:'needs_review'});
  expect((await records.listReviewSnapshots(org,record.id))[0].payloadJson).toEqual(saved.snapshot.payloadJson);
  expect((await records.listEvents(org,record.id)).some(event=>event.eventType==='review.ignored')).toBe(true);
});

test('unchanged discovery after bulk removal keeps the email dismissed and its source intact', async () => {
  const ingestion = service();
  await pull(ingestion);
  const [record] = await inbound();
  const fingerprint = (await records.getEvidenceState(org, record.id)).fingerprint;
  const outcome = await new InboundOrderService(records).applyBulkQueueAction({
    organizationId: org, actorUserId: user, recordIds: [record.id], action: 'delete',
    expectedEvidenceFingerprints: { [record.id]: fingerprint },
  });
  expect(outcome).toMatchObject({ updatedIds: [record.id], emailsProcessed: 1, emailsSkipped: 0 });
  await discover();
  await ingestion.recoverInterruptedImports(1);
  expect(await inbound()).toHaveLength(1);
  expect(await records.getRecord(org, record.id)).toMatchObject({ status: 'terminal', reviewOutcome: 'deleted', sourceMessageId: message.messageId });
  expect((await records.listEvents(org, record.id)).filter(event => event.eventType === 'review.queue_deleted')).toHaveLength(1);
});
test('new evidence on an Order-linked thread reopens review without modifying or duplicating the Order',async()=>{
  message.threadId='order-linked-thread';await pull(service(provider({getThreadMessages:async()=>[message]})));
  const [record]=await inbound();const [order]=await db.insert(schema.orders).values({organizationId:org,orderNumber:'TEST-ORDER',createdByUserId:user}).returning();
  const state=await records.getEvidenceState(org,record.id);
  await records.updateRecordWithEvent({organizationId:org,inboundRecordId:record.id,expectedEvidenceFingerprint:state.fingerprint,
    patch:{status:'ignored',reviewOutcome:'attached_to_order',normalizedPayloadJson:{attachedOrderId:order.id}},event:{actorType:'user',actorUserId:user,eventType:'order.attached'}});
  const next={...message,messageId:randomUUID(),receivedAt:new Date(Date.now()+1000),bodyText:'Replacement evidence on existing Order'};
  await imports.discover(mailbox,user,[{messageId:next.messageId,threadId:next.threadId}]);
  await service(provider({getMessage:async()=>next,getThreadMessages:async()=>[message,next]})).recoverInterruptedImports(1);
  expect(await inbound()).toHaveLength(1);expect(await records.getRecord(org,record.id)).toMatchObject({status:'needs_review',normalizedPayloadJson:{attachedOrderId:order.id}});
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toEqual([order]);
  expect((await records.listEvents(org,record.id)).some(event=>event.eventType==='order.attached')).toBe(true);
  expect(await records.listReviewSnapshots(org,record.id)).toHaveLength(0);
});
test('quote linkage survives recovery and remains pending without automatic Order creation',async()=>{
  message.threadId='quote-linked-thread';await pull(service(provider({getThreadMessages:async()=>[message]})));
  const [record]=await inbound();const [quote]=await db.insert(schema.quotes).values({organizationId:org,userId:user,status:'draft'}).returning();
  await db.update(schema.inboundOrderRecords).set({createdQuoteId:quote.id,status:'waiting_on_customer'}).where(eq(schema.inboundOrderRecords.id,record.id));
  const next={...message,messageId:randomUUID(),receivedAt:new Date(Date.now()+1000),bodyText:'New details for pending Quote'};
  await imports.discover(mailbox,user,[{messageId:next.messageId,threadId:next.threadId}]);
  await service(provider({getMessage:async()=>next,getThreadMessages:async()=>[message,next]})).recoverInterruptedImports(1);
  expect(await records.getRecord(org,record.id)).toMatchObject({createdQuoteId:quote.id,status:'needs_review'});
  expect(await db.select().from(schema.quotes).where(eq(schema.quotes.organizationId,org))).toEqual([quote]);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId,org))).toHaveLength(0);
});


// Trust is persisted by the real repository; only Gmail and physical object I/O
// are synthetic. A fresh route read must distinguish trust from pending bytes.
async function senderTrustFixture() {
  const sender = 'trust-case@sender.invalid';
  const [record] = await db.insert(schema.inboundOrderRecords).values({
    organizationId: org, sourceType: 'email', status: 'needs_review', sourceMessageId: randomUUID(),
    rawPayloadJson: { provider: 'gmail', sender: { email: `  ${sender.toUpperCase()}  ` }, subject: 'Synthetic sender trust',
      bodyText: 'Retain staff review', mailbox: { id: mailbox.id } },
  }).returning();
  const [pending] = await db.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: record.id,
    sourceFilename: 'art.pdf', mimeType: 'application/pdf', status: 'uploaded', role: 'email_attachment',
    providerAttachmentId: 'pending-art', providerMessageId: record.sourceMessageId,
    metadataJson: { attachmentState: 'pending_trust' } }).returning();
  const ingestion = service();
  const appFor = (organizationId = org, source = ingestion) => {
    const app = express(); app.use(express.json());
    registerInboundOrderRoutes(app, {
      isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: user, role: 'admin' }; next(); },
      tenantContext: (req: any, _res: any, next: any) => { req.organizationId = organizationId; req.actorOrgRole = 'admin'; next(); },
      assertInternalUser: () => true, inboundOrderService: new InboundOrderService(records), inboundEmailIngestionService: source,
    });
    return app;
  };
  return { sender, record, pending, appFor };
}

test('sender trust persists through the route while pending files remain a separate download obligation', async () => {
  const { sender, record, pending, appFor } = await senderTrustFixture();
  // The fixture inserts files directly. Capture the same evidence revision as a completed import.
  const evidence = await records.transaction((_tx, repo) => repo.lockForEvidenceHandling(org, record.id));
  const app = appFor();
  const before = await request(app).get(`/api/inbound-orders/${record.id}`);
  expect(before.status).toBe(200);
  expect(before.body.data.record).toMatchObject({ senderTrustStatus: 'untrusted', attachmentDownloadPolicy: 'pending_trust' });
  const fingerprint = before.body.data.record.normalizedPayloadJson.evidenceFingerprint;
  expect(fingerprint).toBe(evidence.fingerprint);
  const trust = () => request(app).post(`/api/inbound-orders/${record.id}/trust-action`).send({ action: 'trust_sender' });
  // Atomic upsert remains idempotent even when two staff actions overlap.
  const responses = await Promise.all([trust(), trust()]);
  for (const response of responses) {
    expect(response.status).toBe(200);
    expect(response.body.data.inbound.record).toMatchObject({ senderTrustStatus: 'trusted_sender', canAutoDownloadAttachments: true, attachmentDownloadPolicy: 'pending_trust' });
    expect(response.body.data.result).toMatchObject({ attempted: 0, downloaded: 0, failed: [] });
  }
  const fresh = new InboundOrdersRepository(second as any);
  const rules = (await fresh.listEnabledEmailTrustRules(org)).filter(rule => rule.ruleValue === sender);
  expect(rules).toHaveLength(1);
  const reloaded = await request(appFor()).get(`/api/inbound-orders/${record.id}`);
  expect(reloaded.body.data.record).toMatchObject({ senderTrustStatus: 'trusted_sender', normalizedPayloadJson: { evidenceFingerprint: fingerprint } });
  const queue = await request(appFor()).get('/api/inbound-orders');
  expect(queue.status).toBe(200);
  expect(queue.body.data.find((row: any) => row.id === record.id)).toMatchObject({ senderTrustStatus: 'trusted_sender', attachmentDownloadPolicy: 'pending_trust' });
  expect(await fresh.getFile(org, record.id, pending.id)).toMatchObject({ fileRecordId: null, metadataJson: { attachmentState: 'pending_trust' } });
  expect(await aiJobs()).toHaveLength(0);
  const foreignOrg = `trust-test-${randomUUID()}`;
  await db.insert(schema.organizations).values({ id: foreignOrg, name: 'Other isolated tenant', slug: foreignOrg });
  const foreign = await request(appFor(foreignOrg)).post(`/api/inbound-orders/${record.id}/trust-action`).send({ action: 'trust_sender' });
  expect(foreign.status).toBe(404);
  expect(await fresh.listEmailTrustRules(foreignOrg)).toHaveLength(0);
  // A later explicit trust revocation must be reflected, never hidden by a cached success.
  await fresh.updateEmailTrustRule({ organizationId: org, id: rules[0].id, enabled: false });
  const revoked = await request(appFor()).get(`/api/inbound-orders/${record.id}`);
  expect(revoked.body.data.record.senderTrustStatus).toBe('untrusted');
});

test('sender trust downloads eligible files, preserves quarantine and staff snapshots, and retries partial failures', async () => {
  const { record, appFor } = await senderTrustFixture();
  await db.insert(schema.inboundOrderFiles).values([
    { organizationId: org, inboundRecordId: record.id, sourceFilename: 'retry.pdf', mimeType: 'application/pdf', status: 'uploaded', role: 'email_attachment', providerAttachmentId: 'retry-art', metadataJson: { attachmentState: 'pending_trust' } },
    { organizationId: org, inboundRecordId: record.id, sourceFilename: 'blocked.exe', mimeType: 'application/x-msdownload', status: 'quarantined', role: 'email_attachment', providerAttachmentId: 'blocked-art', metadataJson: { attachmentState: 'blocked_file_type' } },
  ]);
  const [archiveFile] = await db.insert(schema.fileRecords).values({ organizationId: org, originalFilename: 'Archive.zip', mimeType: 'application/zip', sizeBytes: 8 }).returning();
  const [archive] = await db.insert(schema.inboundOrderFiles).values({ organizationId: org, inboundRecordId: record.id, sourceFilename: 'Archive.zip', mimeType: 'application/zip', status: 'quarantined', role: 'email_attachment', fileRecordId: archiveFile.id, providerAttachmentId: 'archive', metadataJson: { attachmentState: 'scan_pending' } }).returning();
  const [snapshot] = await db.insert(schema.inboundOrderReviewSnapshots).values({ organizationId: org, inboundRecordId: record.id, snapshotType: 'approval', payloadJson: { metadata: { snapshotKind: 'editable_review_draft' }, reviewNotes: 'Staff edits must survive trust and download' } }).returning();
  let fail = true;
  const download = jest.fn(async (_mailbox: any, _message: any, attachment: any) => {
    if (attachment.attachmentId === 'retry-art' && fail) throw new Error('Synthetic provider temporarily unavailable');
    return { buffer: Buffer.from('%PDF synthetic artwork'), mimeType: 'application/pdf', sizeBytes: 22 };
  });
  const app = appFor(org, service(provider({ downloadAttachment: download })));
  const trust = () => request(app).post(`/api/inbound-orders/${record.id}/trust-action`).send({ action: 'trust_sender_and_download' });
  const partial = await trust();
  expect(partial.status).toBe(200);
  expect(partial.body.data.result).toMatchObject({ attempted: 3, downloaded: 1, blocked: 1, failed: [{ message: 'Synthetic provider temporarily unavailable' }] });
  expect(partial.body.data.inbound.record).toMatchObject({ senderTrustStatus: 'trusted_sender', attachmentDownloadPolicy: 'pending_trust' });
  expect(await records.getFile(org, record.id, archive.id)).toEqual(archive);
  fail = false;
  const retried = await trust();
  expect(retried.status).toBe(200);
  expect(retried.body.data.result).toMatchObject({ attempted: 2, downloaded: 1, blocked: 1, failed: [] });
  const files = await records.listFiles(org, record.id);
  expect(files.filter(file => file.status === 'available')).toHaveLength(2);
  expect(files.find(file => file.sourceFilename === 'blocked.exe')).toMatchObject({ status: 'quarantined', fileRecordId: null });
  expect(download.mock.calls.map(([, , attachment]) => attachment.attachmentId)).toEqual(['pending-art', 'retry-art', 'retry-art']);
  expect((await records.listReviewSnapshots(org, record.id)).find(row => row.id === snapshot.id)?.payloadJson).toEqual(snapshot.payloadJson);
  expect((await records.listEvents(org, record.id)).filter(event => event.eventType === 'email.record_trust_action')).toHaveLength(2);
  expect(await aiJobs()).toHaveLength(0);
});

test.each([
  { label: "Stark Banner", subject: "Banner needed with hems and grometts", body: null, size: [48, 28], choice: "Banner", quantity: null, po: null, repair: true },
  { label: "Stage Banner", subject: "PO #EVENT-7 — need a mesh banner", body: "Mesh banner, 36 × 24 in, qty 2.", size: [48, 28], choice: "Mesh Banner", quantity: 2, po: "EVENT-7", repair: false },
  { label: "Small Print Artwork", subject: "Artwork", body: "need 3 on PSV", size: [8, 12], choice: "Sticker", quantity: 3, po: null, repair: false },
  { label: "Large Print Artwork", subject: "Artwork", body: "need 3 on PSV", size: [24, 24], choice: "Substance 2755", quantity: 3, po: null, repair: false },
  { label: "One Square Foot Artwork", subject: "Artwork", body: "need 3 on PSV", size: [12, 12], choice: "Sticker", quantity: 3, po: null, repair: false },
  { label: "Updated Preference Artwork", subject: "Artwork", body: "need 3 on PSV", size: [12, 18], choice: "Sticker", quantity: 3, po: null, repair: false },
  { label: "Disabled Preference Artwork", subject: "Artwork", body: "need 3 on PSV", size: [12, 18], choice: null, quantity: 3, po: null, repair: false },
  { label: "Explicit Stock Artwork", subject: "Artwork", body: "need 3 on PSV, use Substance 2755", size: [8, 12], choice: "Substance 2755", quantity: 3, po: null, repair: false },
  { label: "Outdoor Banner", subject: "Please print a banner", body: "Qty 2. Still deciding between standard and mesh.", size: [36, 24], choice: null, quantity: 2, po: null, repair: false },
])("fresh inbound first parse: $label", async sample => {
  const pdf = await PDFDocument.create();
  const [width, height] = sample.size;
  const sheet = pdf.addPage([(width + 1) * 72, (height + 1) * 72]);
  sheet.setTrimBox(36, 36, width * 72, height * 72);
  sheet.drawRectangle({ x: 100, y: 100, width: 150, height: 100, color: rgb(0, 0.4, 0.7) });
  const bytes = Buffer.from(await pdf.save());
  message = { ...message, subject: sample.subject, bodyText: sample.body, attachments: [{
    filename: sample.label + ".pdf", mimeType: "application/pdf", size: bytes.length, attachmentId: "art", contentDisposition: "attachment",
  }] };
  const choices = [
    ["stock", "Stock", "13 oz", "18 oz"], ["sides", "Print sides", "Single-sided", "Double-sided"],
    ["hems", "Hems", "Welded hems", "No hems"], ["grommets", "Grommets", "Every 2 feet", "No grommets"],
    ["pockets", "Pole pockets", "No pole pockets", "Top and bottom"],
  ];
  const productIds = new Map<string, string>();
  for (const [name, guidance] of [
    ["Banner", "Use for a general banner request. A specified specialty construction takes precedence."],
    ["Mesh Banner", "Use when mesh is explicitly requested."],
    ["Sticker", "Small adhesive graphics"],
    ["Substance 2755", "Adhesive print film"],
  ]) {
    const [product] = await db.insert(schema.products).values({ organizationId: org, name, description: name, aiParsingDescription: guidance,
      isActive: true, measurementMode: "dimensions_required", pricingMode: "area", pricingProfileKey: "default" }).returning();
    const options = name === "Banner" ? choices : [];
    const [version] = await db.insert(schema.pbv2TreeVersions).values({ organizationId: org, productId: product.id,
      status: "ACTIVE", schemaVersion: 2, publishedAt: new Date(), treeJson: { schemaVersion: 2,
        rootNodeIds: options.map(([key]) => key), nodes: Object.fromEntries(options.map(([key, label, first, second]) => [key, {
          id: key, kind: "question", label, input: { type: "select", required: true, selectionKey: key, defaultValue: first },
          choices: [first, second].map(value => ({ value, label: value })),
        }])), meta: { pricingV2: { base: { perSqftCents: 400, minimumChargeCents: 1200 } } },
      } }).returning();
    await db.update(schema.products).set({ pbv2ActiveTreeVersionId: version.id }).where(eq(schema.products.id, product.id));
    productIds.set(name, product.id);
  }
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: "owner" });
  const [canonical] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: "local_filesystem",
    role: "canonical", status: "validated", displayName: "Synthetic canonical storage", configJson: {} }).returning();
  const [intakeStorage] = await db.insert(schema.storageProviderConfigs).values({ organizationId: org, providerType: "local_filesystem",
    role: "intake", status: "validated", displayName: "Synthetic intake storage", configJson: {} }).returning();
  await db.insert(schema.organizationStorageProfiles).values({ organizationId: org, mode: "byos_local", status: "active",
    primaryProviderConfigId: canonical.id, intakeProviderConfigId: intakeStorage.id });
  const ingestion = new InboundEmailIngestionService(db, { gmail: provider({
    downloadAttachment: async () => ({ buffer: bytes, sizeBytes: bytes.length, mimeType: "application/pdf" }),
  }) }, records, storageApplicationService, imports);
  await pull(ingestion);
  const [intake] = await inbound();
  expect(intake).toBeDefined();
  const [file] = await records.listFiles(org, intake.id);
  expect(file).toMatchObject({ sourceFilename: sample.label + ".pdf", status: "available", role: "artwork" });
  expect(await records.listReviewSnapshots(org, intake.id)).toHaveLength(0);
  const guidance = sample.body?.includes("PSV") ? (await db.insert(schema.organizationShopInstructions).values({
    organizationId: org, title: "Adhesive stock selection", updatedByUserId: user, enabled: sample.label !== "Disabled Preference Artwork",
    instruction: "PSV means adhesive vinyl. When stock is unspecified, prefer Sticker at or below " + (sample.label === "Updated Preference Artwork" ? "two square feet" : "one square foot") + " per finished graphic and Substance 2755 above. Honor explicit stock requests.",
  }).returning())[0] : undefined;
  const generateJson = jest.fn(async (prompt: AiProviderRequest) => {
    expect(prompt.user).toContain(sample.subject);
    expect(prompt.user).toContain(sample.label + ".pdf");
    expect(prompt.user).toContain(JSON.stringify({ widthIn: width, heightIn: height }));
    const catalogJson = prompt.user.split("Active catalog candidates, selectable PBV2 options and shop guidance:\n")[1].split("\n")[0];
    const catalog = JSON.parse(catalogJson) as { id: string; label: string; options: unknown; shopProductGuidance: string }[];
    if (sample.choice) expect(catalog.some(item => item.label === sample.choice)).toBe(true);
    else if (!guidance) expect(catalog.map(item => item.label)).toEqual(expect.arrayContaining(["Banner", "Mesh Banner"]));
    if (guidance && !guidance.enabled) expect(prompt.user).not.toContain(guidance.title);
    if (guidance?.enabled) {
      expect(catalog.map(item => item.label)).toEqual(expect.arrayContaining(["Sticker", "Substance 2755"]));
      expect(prompt.user).toContain(guidance.title);
      expect(prompt.user).toContain(guidance.instruction);
    }
    if (sample.choice === "Banner") {
      expect(catalog.find(item => item.label === "Banner")?.options).toEqual(choices.map(([, label, first, second]) =>
        ({ label, choices: [first, second], default: first })));
    }
    const output = { customer: {}, order: { jobLabel: sample.subject, poNumber: sample.repair ? sample.subject : null },
      lineItems: [{ sourceText: sample.body ?? sample.subject, productName: sample.choice ?? (guidance ? "PSV" : "Banner"),
        proposedProductId: catalog.find(item => item.label === sample.choice)?.id ?? null,
        productProposalReason: sample.choice ? "Scripted selection from supplied evidence and shop guidance" : null,
        ...(guidance?.enabled && !sample.body?.includes("use Substance") ? { shopInstructionUses: [{ id: guidance.id, reason: "Area per finished graphic determines the suggested stock." }] } : {}),
        productChoiceQuestion: sample.choice ? null : guidance ? "Which adhesive stock should we use?" : "Should this be a standard or mesh banner?",
        quantity: sample.quantity, width: sample.choice === "Mesh Banner" ? 36 : sample.repair ? width : null,
        height: sample.choice === "Mesh Banner" ? 24 : sample.repair ? height : null,
        dimensionsUnit: sample.choice === "Mesh Banner" || sample.repair ? "in" : null, finishingTexts: sample.label === "Stark Banner" ? ["hems", "grommets"] : [], confidence: 90 }],
      globalWarnings: sample.repair ? ["schema repair fixture"] : [],
    };
    return { provider: "stub", model: "scripted", rawText: JSON.stringify(output), requestMetadata: {} };
  });
  const parser = new InboundOrderParsingService(records, () => ({ generateJson }) as any, undefined, undefined, undefined, async () => false);
  const app = express();
  app.use(express.json());
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org, orgRole: "owner", user: { id: user, role: "owner", accountType: "INTERNAL_USER" } }); next();
  };
  registerInboundOrderRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate, assertInternalUser: () => true,
    inboundOrdersRepository: records, inboundOrderService: new InboundOrderService(records), inboundOrderParsingService: parser });
  if (sample.label === "Stark Banner" && process.env.INBOUND_FIRST_PARSE_BROWSER === "true") {
    const server = app.listen(0, "127.0.0.1");
    try {
      await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected a loopback TCP address.");
      await new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ["e2e/local-inbound-workflow/first-parse.mjs", String(address.port), intake.id], { stdio: "inherit", windowsHide: true, timeout: 115000 });
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(new Error("First parse browser verification exited " + code)));
      });
    } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  } else {
    const parsed = await request(app).post("/api/inbound-orders/" + intake.id + "/parse");
    expect(parsed.status).toBe(200);
  }
  expect(generateJson).toHaveBeenCalledTimes(1);
  const attempt = await records.getLatestParseAttempt(org, intake.id);
  expect(attempt).toMatchObject({ status: sample.repair ? "repaired" : "success", parsedDraft: { order: { poNumber: sample.po }, evidence: {
    items: expect.arrayContaining([expect.objectContaining({ sourceId: file.id, artworkTrimBox: expect.objectContaining({ widthIn: width, heightIn: height }) })]),
  } } });
  if (sample.repair) expect(attempt?.repairedResponse).toBeTruthy();
  const reopened = await request(app).get("/api/inbound-orders/" + intake.id + "/review-draft");
  expect(reopened.status).toBe(200);
  const review = reopened.body.data;
  expect(review.reviewedOrderJson).toMatchObject({ jobLabel: sample.label, poNumber: sample.po });
  expect(review.reviewedArtworkJson.status).toBe("supplied");
  if (guidance?.enabled && !sample.body?.includes("use Substance")) {
    expect(review.reviewedLineItemsJson[0].interpretedProductReason).toContain("Adhesive stock selection");
  }
  expect(review.reviewedLineItemsJson[0]).toMatchObject({ selectedProductId: sample.choice ? productIds.get(sample.choice) : null,
    quantity: sample.quantity ?? 1, quantitySource: sample.quantity == null ? "entry_default" : expect.not.stringMatching(/^entry_default$/),
    width: sample.choice === "Mesh Banner" ? 36 : width, height: sample.choice === "Mesh Banner" ? 24 : height,
    ...(sample.choice === "Mesh Banner" ? {} : { dimensionsArtworkFileId: file.id }),
    artworkLinks: [expect.objectContaining({ fileId: file.id, classification: "ARTWORK" })],
  });
  if (sample.choice) expect(review.reviewedLineItemsJson[0].pricingReviewJson.systemPriceCents).toBeGreaterThan(0);
  else expect(review.missingDecisionsJson).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: "lineItems.0.product", reason: guidance ? "Which adhesive stock should we use?" : "Should this be a standard or mesh banner?", status: "still_blocking" }),
  ]));
  if (sample.choice === "Banner") {
    expect(review.reviewedLineItemsJson[0].optionSelectionsJson.selected).toMatchObject(Object.fromEntries(choices.map(([key, , value]) => [key, { value }])));
    expect(review.reviewedLineItemsJson[0].pricingReviewJson.systemPriceCents).toBe(3733);
  }
  expect(await records.listReviewSnapshots(org, intake.id)).toHaveLength(1);
  if (sample.label === "Stark Banner") {
    const url = "/api/inbound-orders/" + intake.id;
    const edited = { ...review.reviewedLineItemsJson[0], width: 46, height: 27, dimensionsSource: "staff_selected", dimensionsArtworkFileId: null };
    const saved = await request(app).put(url + "/review-draft").send(inboundOrderReviewDraftSaveSchema.parse({
      ...review, expectedSnapshotId: review.snapshotId, reviewedLineItemsJson: [edited],
    })).expect(200);
    const lateScan = await request(app).post(url + "/files/" + file.id + "/pdf-size-scan").send({});
    expect(lateScan.status).toBe(200);
    expect((await request(app).post(url + "/parse")).status).toBe(200);
    const after = await request(app).post(url + "/review-draft/refresh-from-latest-parse")
      .send({ expectedSnapshotId: saved.body.data.snapshotId }).expect(200);
    expect(after.body.data.reviewedLineItemsJson[0]).toMatchObject({ width: 46, height: 27, dimensionsSource: "staff_selected" });
    expect(after.body.data.reviewedOrderJson.poNumber).toBeNull();
  }
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(0);
}, 145000);

async function mountRecovery(app: express.Express, removedId: string, parentId: string, mode = 'standard') {
  const listener = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => { listener.once('listening', resolve); listener.once('error', reject); });
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Expected a loopback API.');
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['e2e/local-inbound-workflow/verify-email-recovery.mjs', String(address.port), removedId, parentId, mode], {
        stdio: 'inherit', windowsHide: true, timeout: 115_000,
      });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Recovery browser test exited ${code}`)));
    });
  } finally { await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())); }
}

test('ignore rule discovery reads the entire organization list and disables only the selected domain', async () => {
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: 'owner' });
  const domainRule = { organizationId: org, ruleType: 'sender_domain' as const, createdByUserId: user, enabled: true };
  const addressRule = { ...domainRule, ruleType: 'sender_email_exact' as const };
  const sender = 'avridgnal@gmail.com';
  const secondSender = 'fixture-second@gmail.com';
  await db.insert(schema.inboundEmailIgnoreRules).values([
    ...Array.from({length: 241}, (_, i) => ({ ...domainRule, ruleValue: `a${i}.invalid`, notes: i === 0 ? `Mention of ${sender}` : null })),
    { ...domainRule, ruleValue: 'gmail.com', notes: 'Broad fixture block', matchCount: 12 },
    { ...addressRule, ruleValue: sender },
    { ...addressRule, ruleValue: secondSender, matchCount: 2 },
    { ...domainRule, ruleValue: 'disabled.invalid', enabled: false },
    { ...addressRule, ruleValue: 'zzz@gmail.com', enabled: false },
  ]);
  const foreignOrg = randomUUID();
  await db.insert(schema.organizations).values({id: foreignOrg, name:'Excluded tenant', slug:foreignOrg});
  await db.insert(schema.inboundEmailIgnoreRules).values({...domainRule,organizationId:foreignOrg,ruleValue:'foreign.invalid'});
  const app = express();
  app.use(express.json());
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, {organizationId:org,orgRole:'owner',user:{id:user,accountType:'INTERNAL_USER'}}); next();
  };
  const ingestion = service();
  registerInboundOrderRoutes(app, { isAuthenticated:authenticate, tenantContext:authenticate, assertInternalUser:()=>true,
    inboundOrdersRepository:records, inboundOrderService:new InboundOrderService(records), inboundEmailIngestionService:ingestion,
    inboundEmailImportRepository:imports });
  const url = '/api/inbound-orders/email/ignore-rules';
  const read = async (): Promise<schema.InboundEmailIgnoreRule[]> => (await request(app).get(url).expect(200)).body.data.rules;
  const before = await read();
  expect(before).toHaveLength(246);
  expect(before.every(rule => rule.organizationId === org)).toBe(true);
  expect(before[245]).toMatchObject({ruleValue:'zzz@gmail.com',enabled:false});
  expect(before[241]).toMatchObject({ruleType:'sender_domain',ruleValue:'gmail.com',enabled:true});
  if (process.env.INBOUND_RECOVERY_BROWSER === '1') {
    await mountRecovery(app, 'ignore', 'rules', 'rules');
  } else {
    await request(app).patch(url + '/' + before[241].id).send({enabled:false}).expect(200);
  }
  const after = await read();
  expect(after.find(rule=>rule.id===before[241].id)).toMatchObject({enabled:false,notes:'Broad fixture block'});
  expect(after.filter(rule=>rule.id!==before[241].id)).toEqual(before.filter(rule=>rule.id!==before[241].id));
  expect(await jobs()).toHaveLength(0);
  // The adapter is entirely synthetic. Evaluate actual intake after the settings change.
  for (const senderEmail of [sender, secondSender, 'unblocked@gmail.com']) {
    message = {...message, messageId:randomUUID(), senderEmail};
    const result = await ingestion.recoverMailboxMessage(org,user,mailbox.id,message.messageId);
    if (senderEmail === 'unblocked@gmail.com') {
      expect(result.job?.status).toBe('complete');
    } else {
      expect(result.job?.status).toBe('skipped');
      const job = (await jobs()).find(entry=>entry.providerMessageId===message.messageId);
      expect(job?.discoveryJson?.exclusion?.rule).toMatchObject({ruleType:'sender_email_exact',ruleValue:senderEmail});
    }
  }
}, 150_000);

test('disabling a domain still allows individual historical Gmail recovery without a sender exception', async () => {
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: 'owner' });
  const sender = 'avridgnal@gmail.com';
  const trust = await records.createEmailTrustRule({ organizationId: org, ruleType: 'sender_email_exact',
    ruleValue: sender, createdByUserId: user, enabled: true });
  const [domain, block] = await db.insert(schema.inboundEmailIgnoreRules).values([
    { organizationId: org, ruleType: 'sender_domain', ruleValue: 'gmail.com', createdByUserId: user },
    ...['blocked@gmail.com', 'other@gmail.com'].map(ruleValue => ({
      organizationId: org, ruleType: 'sender_email_exact' as const, ruleValue, createdByUserId: user,
    })),
  ]).returning();
  const baseline = { ...message, messageId: 'prior', threadId: 'existing-thread', receivedAt: new Date('2026-12-20T15:00Z') };
  const originals = [
    { ...message, messageId: 'banner', subject: 'Fixture banner', senderEmail: sender, threadId: 'new-thread',
      attachments: [attachment('banner')], receivedAt: new Date('2026-12-22T20:00Z') },
    { ...message, messageId: 'canvas', subject: 'Fixture canvas', senderEmail: sender, threadId: baseline.threadId,
      attachments: [attachment('canvas')], receivedAt: new Date('2026-12-22T21:00Z') },
  ];
  const blocked = { ...message, messageId: 'blocked', senderEmail: block.ruleValue, subject: 'Blocked address' };
  const available: InboundEmailProviderMessage[] = [baseline];
  const ingestion = service(provider({
    getMessage: async (_, id) => available.find(item => item.messageId === id) ?? blocked,
    getThreadMessages: async (_, id) => available.filter(item => item.threadId === id),
    searchMessages: async () => ({ messages: originals.map(item => ({ messageId: item.messageId, threadId: item.threadId,
      sender: item.senderEmail, subject: item.subject, receivedAt: item.receivedAt.toISOString() })), nextPageToken: null }),
    downloadAttachment: async (_, _message, file) => ({
      buffer: Buffer.from(file.filename!), mimeType: 'application/pdf', sizeBytes: file.filename!.length,
    }),
  }));
  const prior = (await ingestion.recoverMailboxMessage(org, user, mailbox.id, baseline.messageId)).request!;
  available.push(...originals);
  for (const entry of originals) {
    await ingestion.recoverMailboxMessage(org, user, mailbox.id, entry.messageId);
    const [job] = await imports.findMessageJobs(mailbox, [entry.messageId]);
    expect(job).toMatchObject({ status: 'skipped', inboundRecordId: null, discoveryJson: { exclusion: { rule: { id: domain.id } } } });
    // Old jobs retained the ignored outcome but no snapshot of the matched rule.
    await db.update(schema.inboundEmailImportJobs).set({ discoveryJson: { query: '', limit: 0, processed: 0, messageOutcome: 'ignored' } })
      .where(eq(schema.inboundEmailImportJobs.id, job.id));
  }
  const app = express();
  app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org, orgRole: 'owner', user: { id: user, accountType: 'INTERNAL_USER' } }); next();
  };
  registerInboundOrderRoutes(app, { isAuthenticated: auth, tenantContext: auth, assertInternalUser: () => true,
    inboundOrdersRepository: records, inboundOrderService: new InboundOrderService(records),
    inboundEmailIngestionService: ingestion, inboundEmailImportRepository: imports });
  const lookup = '/api/inbound-orders/email/mailbox-lookup';
  const find = async () => (await request(app).get(lookup).query({
    mailboxId: mailbox.id, since: '2026-12-01', through: '2026-12-30',
  }).expect(200)).body.data.messages;
  const initial = await find();
  expect(initial).toHaveLength(2);
  for (const row of initial) expect(row.policy).toMatchObject({ original: null, current: { id: domain.id } });
  if (process.env.INBOUND_RECOVERY_BROWSER === '1') {
    await mountRecovery(app, 'historical', prior.id, 'domain-recovery');
  } else {
    await request(app).patch('/api/inbound-orders/email/ignore-rules/' + domain.id).send({ enabled: false }).expect(200);
    for (const row of await find()) {
      expect(row.policy).toMatchObject({ original: null, current: null, fingerprint: expect.any(String) });
      const retry = () => request(app).post(lookup + '/override').send({ mailboxId: mailbox.id,
        messageId: row.messageId, jobId: row.job.id, fingerprint: row.policy.fingerprint }).expect(200);
      await Promise.all([retry(), retry()]);
    }
  }
  const results = await find();
  expect(results[0].request.id).not.toBe(prior.id);
  expect(results[1].request.id).toBe(prior.id);
  expect((await inbound()).filter(row => !row.purchaseOrderEmailId)).toHaveLength(2);
  for (const [index, entry] of originals.entries()) {
    const id = results[index].request.id;
    const linked = (await jobs()).filter(job => job.providerMessageId === entry.messageId);
    expect(linked).toMatchObject([{ status: 'complete', provider: 'gmail', mailboxId: mailbox.id, inboundRecordId: id }]);
    const record = await records.getRecord(org, id);
    expect(record).toMatchObject({ status: 'needs_review', rawPayloadJson: { provider: 'gmail', mailbox: { id: mailbox.id },
      threadId: entry.threadId, thread: { messages: expect.arrayContaining([expect.objectContaining({ messageId: entry.messageId })]) } } });
    expect(await records.listFiles(org, id)).toMatchObject([{ sourceFilename: 'PO-' + entry.messageId + '.pdf',
      providerMessageId: entry.messageId, providerAttachmentId: entry.messageId, fileRecordId: expect.any(String),
      metadataJson: { provider: 'gmail', mailboxId: mailbox.id } }]);
  }
  expect((await records.listEnabledEmailTrustRules(org)).find(rule => rule.id === trust.id)?.allowedDomainIgnoreId).toBeNull();
  expect((await records.listEnabledEmailIgnoreRules(org)).map(rule => rule.ruleValue).sort()).toEqual(['blocked@gmail.com', 'other@gmail.com']);
  await ingestion.recoverMailboxMessage(org, user, mailbox.id, blocked.messageId);
  expect((await imports.findMessageJobs(mailbox, [blocked.messageId]))[0]).toMatchObject({
    status: 'skipped', inboundRecordId: null, discoveryJson: { exclusion: { rule: { id: block.id } } },
  });
}, 150_000);

test('policy recovery isolates one original, preserves the exclusion and allows only future eligible mail', async () => {
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'owner'});
  const sender = 'synthetic-buyer@gmail.com';
  const trust = await records.createEmailTrustRule({organizationId:org,ruleType:'sender_email_exact',ruleValue:sender,createdByUserId:user,enabled:true});
  const ignore = await records.createEmailIgnoreRule({organizationId:org,ruleType:'sender_domain',ruleValue:'gmail.com',createdByUserId:user,enabled:true});
  const baseline = { ...message, subject:'Fixture baseline' };
  const original = { ...message, messageId:'original', threadId:'shared-thread', senderEmail:sender, subject:'Synthetic original', attachments:[attachment('original')] };
  const sibling = { ...original, messageId:'other-skipped', subject:'Separate sibling', attachments:[attachment('private')] };
  const other = { ...original, messageId:'different', threadId:'different', subject:'Different sender', senderEmail:'synthetic-other@gmail.com' };
  const next = { ...original, messageId:'future', threadId:'next', subject:'Next eligible email', attachments:[] };
  const excluded = [original, sibling, other];
  const all = [baseline, ...excluded, next];
  const ingestion = service(provider({
    listRecentMessages: async (_mailbox, _limit, onPage) => {
      await onPage?.([{messageId:next.messageId,threadId:next.threadId}]);
      return [next];
    },
    getMessage: async (_mailbox, id) => all.find(item => item.messageId === id)!,
    searchMessages: async () => ({ messages: [...excluded, next].map(item => ({messageId:item.messageId, threadId:item.threadId,
      sender:item.senderEmail, subject:item.subject, receivedAt:item.receivedAt?.toISOString() ?? null})), nextPageToken:null }),
    getThreadMessages: async (_mailbox, id) => all.filter(item => item.threadId === id),
    downloadAttachment: async (_mailbox, _message, file) => ({buffer:Buffer.from(file.filename!),mimeType:'application/pdf',sizeBytes:file.filename!.length}),
  }));
  const seed = await ingestion.recoverMailboxMessage(org,user,mailbox.id,baseline.messageId);
  for (const item of excluded) await ingestion.recoverMailboxMessage(org,user,mailbox.id,item.messageId);
  const job = (await jobs()).find(row => row.providerMessageId === original.messageId)!;
  expect(job).toMatchObject({status:'skipped',inboundRecordId:null,discoveryJson:{messageOutcome:'ignored',
    exclusion:{processingOutcome:'ignored_rule',rule:{id:ignore.id,ruleType:'sender_domain',ruleValue:'gmail.com'}}}});
  await db.update(schema.inboundEmailImportJobs).set({discoveryJson:{query:'',limit:0,processed:0,messageOutcome:'ignored'}})
    .where(eq(schema.inboundEmailImportJobs.id,job.id));
  const app = express();
  app.use(express.json());
  let role = 'member';
  const authenticate:express.RequestHandler = (req,_res,next) => {
    Object.assign(req,{organizationId:org,orgRole:role,user:{id:user,accountType:'INTERNAL_USER'}});next();
  };
  registerInboundOrderRoutes(app,{isAuthenticated:authenticate,tenantContext:authenticate,assertInternalUser:()=>true,
    inboundOrdersRepository:records,inboundOrderService:new InboundOrderService(records),inboundEmailIngestionService:ingestion,inboundEmailImportRepository:imports});
  const base = '/api/inbound-orders/email';
  const lookup = base + '/mailbox-lookup';
  const find = async () => (await request(app).get(lookup).query({mailboxId:mailbox.id,since:'2026-12-01',through:'2026-12-30'}).expect(200)).body.data.messages;
  const [row] = await find();
  expect(row.policy).toMatchObject({original:null,current:{id:ignore.id},canManage:false,conflict:{trustId:trust.id,allowed:false}});
  const allow = () => request(app).post(base+'/sender-exception').send({...row.policy.conflict,allowed:true});
  await allow().expect(403);
  role = 'owner';
  const input = {mailboxId:mailbox.id,messageId:original.messageId,jobId:job.id,fingerprint:row.policy.fingerprint};
  const recover = () => request(app).post(lookup+'/override').send(input).expect(200);
  await request(app).post(lookup+'/override').send({...input,fingerprint:'0'.repeat(64)}).expect(409);
  if (process.env.INBOUND_RECOVERY_BROWSER === '1') {
    await mountRecovery(app, 'policy', seed.request!.id, 'policy');
  } else {
    await Promise.all([recover(),recover()]);
    expect((await find())[1].policy.current.id).toBe(ignore.id);
    await allow().expect(200);
    await request(app).post(base+'/pull-latest').send({limit:5}).expect(200);
  }
  const repeated = await recover();
  const rows = await find();
  expect(rows[0].request.id).toBe(repeated.body.data.request.id);
  expect(rows[1]).toMatchObject({job:{status:'skipped'},request:null,policy:{original:{rule:{id:ignore.id}},current:null}});
  expect(rows[2]).toMatchObject({job:{status:'skipped'},request:null,policy:{current:{id:ignore.id},conflict:null}});
  expect((await jobs()).find(entry=>entry.providerMessageId===next.messageId)?.status).toBe('complete');
  expect((await inbound()).filter(entry=>!entry.purchaseOrderEmailId)).toHaveLength(3);
  const files = await records.listFiles(org,rows[0].request.id);
  expect(files).toHaveLength(1);
  expect(files[0]).toMatchObject({sourceFilename:'PO-original.pdf',fileRecordId:expect.any(String)});
  const log = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId,job.id));
  expect(log).toHaveLength(2);
  expect(log).toContainEqual(expect.objectContaining({userId:user,newValues:expect.objectContaining({result:'complete',messageId:'original',rule:expect.objectContaining({id:ignore.id})})}));
  expect((await records.listEnabledEmailIgnoreRules(org)).map(rule=>rule.id)).toContain(ignore.id);
  await ingestion.manuallyReprocessInboundEmailRecord({organizationId:org,actorUserId:user,inboundRecordId:rows[0].request.id,action:'backfill_attachments'});
  expect(await records.listFiles(org,rows[0].request.id)).toHaveLength(1);
  expect((await find())[1].request).toBeNull();
  const selectedSibling = {mailboxId:mailbox.id,messageId:sibling.messageId,jobId:rows[1].job.id,fingerprint:rows[1].policy.fingerprint};
  await Promise.all([1,2].map(() => request(app).post(lookup+'/override').send(selectedSibling).expect(200)));
  expect((await find())[1].request.id).toBe(rows[0].request.id);
  expect(await records.listFiles(org,rows[0].request.id)).toHaveLength(2);
  expect((await inbound()).filter(entry=>!entry.purchaseOrderEmailId)).toHaveLength(3);
  const subject = await records.createEmailIgnoreRule({organizationId:org,ruleType:'subject_contains',ruleValue:'unsubscribe',createdByUserId:user,enabled:true});
  const protectedMessages = [
    {...original,messageId:'subject',subject:'unsubscribe',threadId:null},
    {...original,messageId:'internal',senderEmail:mailbox.emailAddress,threadId:null},
    {...other,messageId:'still-blocked',threadId:null},
  ];
  all.push(...protectedMessages);
  for (const item of protectedMessages) await ingestion.recoverMailboxMessage(org,user,mailbox.id,item.messageId);
  const block = await records.createEmailIgnoreRule({organizationId:org,ruleType:'sender_email_exact',ruleValue:sender,createdByUserId:user,enabled:true});
  all.push({...original,messageId:'exact-block',threadId:null});
  await ingestion.recoverMailboxMessage(org,user,mailbox.id,'exact-block');
  const decisions = new Map((await jobs()).map(entry=>[entry.providerMessageId,entry.discoveryJson?.exclusion]));
  expect(decisions.get('subject')?.rule?.id).toBe(subject.id);
  expect(decisions.get('internal')?.processingOutcome).toBe('internal_sender_skipped');
  expect(decisions.get('still-blocked')?.rule?.id).toBe(ignore.id);
  expect(decisions.get('exact-block')?.rule?.id).toBe(block.id);
  await request(app).post(base+'/sender-exception').send({...row.policy.conflict,allowed:false}).expect(200);
  expect((await records.listEnabledEmailTrustRules(org)).find(rule=>rule.id===trust.id)?.allowedDomainIgnoreId).toBeNull();
}, 150_000);

test('mounted import queue distinguishes retained thread evidence, pending headers and manual recovery', async () => {
  process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED = 'false';
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: 'member' });
  const original = { ...message, threadId: 'weekly', subject: 'Weekly original', receivedAt: new Date(Date.now() - 86400000) };
  const reply = { ...message, threadId: 'weekly', messageId: 'latest', subject: 'Weekly reply' };
  const pending = { ...message, messageId: 'pending', subject: 'Now identified' };
  const getMessage = jest.fn(async (_box: schema.InboundEmailMailbox, id: string) => id === 'latest' ? reply : pending);
  const ingestion = service(provider({
    getMessage, getThreadMessages: async () => [original, reply],
    searchMessages: async () => ({ messages: [{ messageId: 'pending', threadId: null, sender: pending.senderEmail,
      subject: pending.subject, receivedAt: null }], nextPageToken: null }),
  }));
  const result = await ingestion.recoverMailboxMessage(org, user, mailbox.id, reply.messageId);
  const parentId = result.request!.id;
  const [sibling] = await imports.findMessageJobs(mailbox, [original.messageId]);
  expect(sibling).toMatchObject({ status: 'waiting', inboundRecordId: null, discoveryJson: {
    headers: { subject: original.subject, sender: 'Synthetic Buyer <buyer@customer.invalid>' },
  } });
  // Historical job has only IDs. Its metadata must come from this exact message in retained evidence.
  await db.update(schema.inboundEmailImportJobs).set({ discoveryJson: null }).where(eq(schema.inboundEmailImportJobs.id, sibling.id));
  const headers = { sender: 'Order Desk <orders@example.invalid>', subject: 'Unlinked signage' };
  await imports.discover(mailbox, user, [
    { messageId: 'pending', threadId: null }, { messageId: 'unlinked', threadId: null, headers },
    { messageId: 'retry', threadId: null, headers: { ...headers, subject: 'Retry signage' } },
    { messageId: 'attention', threadId: null, headers: { ...headers, subject: 'Check signage' } },
  ]);
  const [retry, attention] = await Promise.all(['retry', 'attention'].map(async id => (await imports.findMessageJobs(mailbox, [id]))[0]));
  await db.update(schema.inboundEmailImportJobs).set({ status: 'retrying', message: 'Temporary provider failure.',
    nextAttemptAt: new Date(Date.now() + 3600000) }).where(eq(schema.inboundEmailImportJobs.id, retry.id));
  await db.update(schema.inboundEmailImportJobs).set({ status: 'needs_attention', message: 'Check the quarantined attachment.' })
    .where(eq(schema.inboundEmailImportJobs.id, attention.id));
  const app = express();
  app.use(express.json());
  const identity: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org, orgRole: 'member', user: { id: user, accountType: 'INTERNAL_USER' } }); next();
  };
  registerInboundOrderRoutes(app, { isAuthenticated: identity, tenantContext: identity, assertInternalUser: () => true,
    inboundOrdersRepository: records, inboundEmailIngestionService: ingestion, inboundEmailImportRepository: imports });
  const endpoint = '/api/inbound-orders/email-imports';
  const queue = (await request(app).get(endpoint).expect(200)).body.data;
  expect(queue.enabled).toBe(false);
  expect(queue.jobs).toHaveLength(5);
  expect(queue.jobs).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: sibling.id, linkedRequest: expect.objectContaining({ id: parentId, messageIdentified: true }),
      headers: { subject: original.subject, sender: 'Synthetic Buyer <buyer@customer.invalid>' }, discoveredAt: sibling.createdAt.toISOString() }),
  ]));
  expect(JSON.stringify(queue)).not.toContain(message.bodyText);
  expect(getMessage).toHaveBeenCalledTimes(1);
  if (process.env.INBOUND_RECOVERY_BROWSER === '1') {
    await mountRecovery(app, parentId, parentId, 'queue');
    expect(getMessage).toHaveBeenCalledTimes(2);
    expect((await imports.findMessageJobs(mailbox, ['pending']))[0]).toMatchObject({ status: 'complete', attempts: 1 });
  }
  await imports.discover(mailbox, user, Array.from({ length: 110 }, (_, i) => ({ messageId: 'overflow-' + i, threadId: null })));
  const full = (await request(app).get(endpoint).expect(200)).body.data;
  expect(full.jobs).toHaveLength(100);
  expect(full.counts).toMatchObject({ waiting: process.env.INBOUND_RECOVERY_BROWSER === '1' ? 112 : 113, retrying: 1, needs_attention: 1 });
}, 150_000);

test('selected Gmail recovery with workers paused preserves an existing two-PO thread and handles a second lookup page', async () => {
  process.env.WORKER_INBOUND_EMAIL_IMPORTS_ENABLED = 'false';
  await db.insert(schema.userOrganizations).values({ organizationId: org, userId: user, role: 'member' });
  const first = { ...message, threadId: 'two-po-thread', subject: 'Two entered POs', attachments: [attachment('a'), attachment('b')] };
  const old = { ...message, messageId: 'old-removed', threadId: 'old-thread', subject: 'Removed request', receivedAt: new Date(Date.now() - 1000) };
  const retainedReply = { ...old, messageId: 'old-waiting-reply', subject: 'Re: Removed request', receivedAt: new Date() };
  const newReply = { ...first, messageId: 'new-two-po-reply', subject: 'Status of my two entered POs?', attachments: [], receivedAt: new Date(Date.now() + 1000) };
  const missed = { ...old, messageId: 'second-page-missed', threadId: 'missed-thread', subject: 'Missing order email', attachments: [attachment('missed')] };
  const messages = [first, old, retainedReply, newReply, missed];
  const getMessage = jest.fn(async (_mailbox: schema.InboundEmailMailbox, id: string) => messages.find(entry => entry.messageId === id)!);
  const toMetadata = (entry: InboundEmailProviderMessage) => ({
    messageId: entry.messageId, threadId: entry.threadId, subject: entry.subject, sender: entry.senderEmail, receivedAt: entry.receivedAt?.toISOString() ?? null,
  });
  let available = [first, old];
  const searchMessages = jest.fn<NonNullable<InboundEmailProviderAdapter['searchMessages']>>(async (_mailbox, input) => ({
    messages: (input.pageToken ? [missed] : [first, newReply, retainedReply]).map(toMetadata),
    nextPageToken: input.pageToken ? null : 'next-page',
  }));
  const ingestion = service(provider({
    getMessage, searchMessages,
    getThreadMessages: async (_mailbox, threadId) => available.filter(entry => entry.threadId === threadId),
    downloadAttachment: async (_mailbox, _message, file) => ({ buffer: Buffer.from(file.filename ?? ''), mimeType: 'application/pdf', sizeBytes: file.filename?.length ?? 0 }),
  }));
  for (const entry of available) await ingestion.recoverMailboxMessage(org, user, mailbox.id, entry.messageId);
  const [parent, removed] = await Promise.all([records.listRecords(org, { search: first.subject, limit: 5, offset: 0 }), records.listRecords(org, { search: old.subject, limit: 5, offset: 0 })]).then(results => results.map(rows => rows[0]));
  expect(parent?.id).toBeTruthy();
  expect(removed?.id).toBeTruthy();
  const files = await db.select().from(schema.inboundOrderFiles).where(eq(schema.inboundOrderFiles.inboundRecordId, parent.id));
  expect(files).toHaveLength(2);
  for (const [index, file] of Array.from(files.entries())) {
    await db.update(schema.inboundOrderFiles).set({ role: 'po', metadataJson: { ...file.metadataJson, attachmentClassification: { classification: 'PO' } } })
      .where(eq(schema.inboundOrderFiles.id, file.id));
    const [order] = await db.insert(schema.orders).values({ organizationId: org, orderNumber: `RECOVERY-${index + 1}`, createdByUserId: user }).returning();
    await db.insert(schema.inboundOrderRecords).values({ organizationId: org, sourceType: 'email', status: 'submitted',
      purchaseOrderEmailId: parent.id, purchaseOrderSourceFileId: file.id, createdOrderId: order.id });
  }
  const orderService = new InboundOrderService(records);
  await records.updateRecordWithEvent({ organizationId: org, inboundRecordId: removed.id,
    expectedEvidenceFingerprint: (await records.getEvidenceState(org, removed.id)).fingerprint,
    patch: { status: 'terminal', reviewOutcome: 'deleted', archivedAt: new Date() },
    event: { actorType: 'user', actorUserId: user, eventType: 'review.queue_deleted' },
  });
  await imports.discover(mailbox, user, [{ messageId: retainedReply.messageId, threadId: retainedReply.threadId }]);
  const [queued] = await imports.findMessageJobs(mailbox, [retainedReply.messageId]);
  await db.update(schema.inboundEmailImportJobs).set({ status: 'failed', inboundRecordId: removed.id, errorCode: 'FIXTURE_FAILURE' })
    .where(eq(schema.inboundEmailImportJobs.id, queued.id));
  await imports.retry(org, queued.id, user);
  expect(await records.getRecord(org, parent.id)).toMatchObject({ accountabilityBucket: 'converted', documentOrderCount: 2 });
  expect(await records.getRecord(org, removed.id)).toMatchObject({ accountabilityBucket: 'deleted' });
  available = messages;

  const app = express();
  app.use(express.json());
  const authenticate: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId: org, orgRole: 'member', user: { id: user, accountType: 'INTERNAL_USER' } }); next();
  };
  registerInboundOrderRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate, assertInternalUser: () => true,
    inboundOrdersRepository: records, inboundOrderService: orderService, inboundEmailIngestionService: ingestion,
    inboundEmailImportRepository: imports });
  const base = '/api/inbound-orders';
  const lookup = `${base}/email/mailbox-lookup`;
  const dates = { since: '2026-12-01', through: '2026-12-30' };
  const found = await request(app).get(lookup).query({ mailboxId: mailbox.id, ...dates }).expect(200);
  expect(found.body.data.messages).toEqual([
    expect.objectContaining({ messageId: first.messageId, request: expect.objectContaining({ disposition: 'converted' }) }),
    expect.objectContaining({ messageId: newReply.messageId, job: null, request: null }),
    expect.objectContaining({ messageId: retainedReply.messageId, job: expect.objectContaining({ status: 'waiting' }), request: expect.objectContaining({ disposition: 'deleted', messageIdentified: false }) }),
  ]);
  expect((await request(app).get(`${base}/email-imports`).expect(200)).body.data).toMatchObject({ enabled: false, jobs: [
    expect.objectContaining({ id: queued.id, linkedRequest: expect.objectContaining({ subject: old.subject, sender: old.senderEmail, disposition: 'deleted' }) }),
  ] });
  const recover = (entry: InboundEmailProviderMessage) => request(app).post(`${lookup}/import`).send({ mailboxId: mailbox.id, messageId: entry.messageId });

  if (process.env.INBOUND_RECOVERY_BROWSER === '1') {
    await mountRecovery(app, removed.id, parent.id);
  } else {
    expect((await request(app).get(lookup).query({ mailboxId: mailbox.id, ...dates, pageToken: 'next-page' }).expect(200)).body.data.messages)
      .toMatchObject([{ messageId: missed.messageId, job: null, request: null }]);
    await request(app).post(`${base}/${removed.id}/reopen`).send({}).expect(200);
    await request(app).post(`${base}/email-imports/${queued.id}/process`).send({}).expect(200);
    await recover(missed).expect(200);
    await recover(newReply).expect(200);
  }
  await Promise.all([recover(missed).expect(200), recover(missed).expect(200), recover(newReply).expect(200)]);
  expect(getMessage.mock.calls.filter(([, id]) => id === missed.messageId)).toHaveLength(1);
  expect(getMessage.mock.calls.filter(([, id]) => id === newReply.messageId)).toHaveLength(1);
  expect((await records.getRecord(org, removed.id))?.archivedAt).toBeNull();
  expect(await records.getRecord(org, parent.id)).toMatchObject({ accountabilityBucket: 'needs_review', documentOrderCount: 2, pendingPurchaseOrders: [] });
  expect((await inbound()).filter(row => !row.purchaseOrderEmailId)).toHaveLength(3);
  expect(await db.select().from(schema.inboundOrderFiles).where(eq(schema.inboundOrderFiles.organizationId, org))).toHaveLength(3);
  expect(await db.select().from(schema.orders).where(eq(schema.orders.organizationId, org))).toHaveLength(2);

  await db.update(schema.organizations).set({ settings: { preferences: { inboundEmail: { inboundEmailPullPaused: true } } } as typeof schema.organizations.$inferSelect['settings'] }).where(eq(schema.organizations.id, org));
  await request(app).post(`${lookup}/import`).send({ mailboxId: mailbox.id, messageId: 'tenant-paused' }).expect(409)
    .expect(res => expect(res.body.message).toContain('Inbound Email Intake in Settings'));
}, 150_000);
