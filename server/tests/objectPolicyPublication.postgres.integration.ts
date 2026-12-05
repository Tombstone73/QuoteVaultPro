import { randomUUID } from 'node:crypto';
import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { eq, sql } from 'drizzle-orm';
import * as schema from '@shared/schema';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url=safeTestDatabaseUrl({TEST_DATABASE_URL:process.env.TEST_DATABASE_URL});
if (!url || url !== process.env.DATABASE_URL || new URL(url).hostname !== '127.0.0.1') throw Error('Owned loopback PostgreSQL fixture required');
const bucket='policy-fixture', name='private/uploads/example', acl='custom:aclPolicy';
let mg=1, loseResponse=false, metadata:Record<string,string>={};
const object=()=>({bucket,name,generation:'10',metageneration:String(mg),metadata:{...metadata}});
const setMetadata=jest.fn(async (body:{metadata:Record<string,string>},options:unknown)=>{
  expect(options).toEqual({ifGenerationMatch:'10',ifMetagenerationMatch:String(mg)});
  metadata={...metadata,...body.metadata};mg++;if(loseResponse) throw Error('response lost');return [object()];
});
jest.unstable_mockModule('../objectStorage',()=>({ObjectStorageService:class {},ObjectNotFoundError:class {},objectStorageClient:{},getStorageClient:()=>({bucket:(b:string)=>{
  expect(b).toBe(bucket);return {file:(key:string)=>{expect(key).toBe(name);return {bucket:{name:bucket},name,getMetadata:async()=>[object()],setMetadata};}};
}})}));
jest.unstable_mockModule('../services/chunkedUploads',()=>({startUploadCleanupTimerOnce:jest.fn(),loadUploadSessionMeta:jest.fn(),deleteUploadSession:jest.fn(),loadOwnedUpload:jest.fn(),saveUploadSessionMeta:jest.fn()}));

test('rollback after GO writer returns cannot publish; committed GO replays once and native HTTP confirms actual policy',async()=>{
  process.env.PRIVATE_OBJECT_DIR=`/${bucket}/private`;
  const org=randomUUID(),foreign=randomUUID(),user=randomUUID();
  await db.insert(schema.organizations).values([org,foreign].map(id=>({id,slug:id,name:'Policy fixture'})));
  await db.insert(schema.users).values({id:user,role:'admin',isAdmin:true});
  await db.insert(schema.userOrganizations).values({organizationId:org,userId:user,role:'admin'});
  await db.insert(schema.organizationAiSettings).values({orgId:org,mode:'printershero_managed',isEnabled:true,assistantEnabled:true});
  const [f]=await db.insert(schema.fileRecords).values({organizationId:org,originalFilename:'test',mimeType:'text/plain',sizeBytes:3,lifecycleState:'stored_hot'}).returning();
  const [config]=await db.insert(schema.storageProviderConfigs).values({organizationId:org,providerType:'gcs',role:'canonical',status:'validated',displayName:'Mock'}).returning();
  await db.insert(schema.storagePlacements).values({fileRecordId:f.id,providerConfigId:config.id,bucket,objectKey:name,placementRole:'canonical',placementState:'active'});
  const app=express();app.use(express.json());
  const identity:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{organizationId:org,user:{id:user},orgRole:'admin'});next();};
  await (await import('../routes/attachments.routes')).registerAttachmentRoutes(app,{isAuthenticated:identity,tenantContext:identity,isAdmin:identity,platformIsAdmin:identity});
  (await import('../routes/assistantExecution.routes')).registerAssistantExecutionRoutes(app,{isAuthenticated:identity,tenantContext:identity});
  const actor={organizationId:org,organizationRole:'admin',userId:user,permissions:['assistant.internal_staff']};
  const ops=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:ops}),op='storage.publishObjectPolicy',input={fileRecordId:f.id};
  const go=await dispatchNativeGoFixture(app,gateway,actor,op,input);
  const rows=async()=> (await db.execute(sql`select id,state from object_policy_publications where file_record_id=${f.id} order by created_at desc`)).rows;
  const real=ops.execute.bind(ops);let returned=false;
  const fault=jest.spyOn(ops,'execute').mockImplementation(async (...args)=>{
    const result=await real(...args);returned=true;expect(result).toMatchObject({state:'queued'});expect(setMetadata).not.toHaveBeenCalled();
    await args[3].execute(sql`select 1/0`);return result;
  });
  expect((await go.go()).status).not.toBe(200);fault.mockRestore();expect(returned).toBe(true);
  expect(await rows()).toEqual([]);expect(setMetadata).not.toHaveBeenCalled();
  const reply=await go.go().expect(200);expect(JSON.stringify(reply.body)).toContain('Application is not confirmed');await go.go().expect(200);
  expect(await rows()).toEqual([{id:expect.any(String),state:'applied'}]);expect(setMetadata).toHaveBeenCalledTimes(1);
  const native=()=>request(app).post('/api/objects/acl').send({objectPath:'/objects/uploads/example'});
  expect((await native().expect(200)).body).toEqual({path:'/objects/uploads/example'});expect(setMetadata).toHaveBeenCalledTimes(1);

  // An acknowledged database intent with a lost cloud response stays unresolved.
  // A repeated native request may inspect its exact provider marker, not resend.
  metadata={};mg++;loseResponse=true;
  expect((await native().expect(409)).body.state).toBe('uncertain');expect(setMetadata).toHaveBeenCalledTimes(2);
  loseResponse=false;expect((await native().expect(200)).body.path).toBe('/objects/uploads/example');expect(setMetadata).toHaveBeenCalledTimes(2);

  metadata={};mg++;
  const enqueue=async()=>{
    const review=await ops.preview(op,actor,input);
    return db.transaction(tx=>ops.execute(op,{...actor,confirmedReview:{operation:op,version:review.version,planId:randomUUID(),revision:review.revision}},input,tx));
  };
  await withOperationalEventScope(async()=>{await enqueue();mg++;});
  expect((await rows())[0].state).toBe('stale');expect(setMetadata).toHaveBeenCalledTimes(2);
  await withOperationalEventScope(async()=>{
    await enqueue();expect((await rows())[0].state).toBe('queued');
    await db.update(schema.fileRecords).set({organizationId:foreign}).where(eq(schema.fileRecords.id,f.id));
  });
  expect((await rows())[0].state).toBe('stale');expect(setMetadata).toHaveBeenCalledTimes(2);
  expect((await go.go()).status).not.toBe(200);
  await db.update(schema.fileRecords).set({organizationId:org}).where(eq(schema.fileRecords.id,f.id));mg++;
  await withOperationalEventScope(async()=>{
    await enqueue();await db.update(schema.users).set({isAdmin:false}).where(eq(schema.users.id,user));
  });
  expect((await rows())[0].state).toBe('queued');expect(setMetadata).toHaveBeenCalledTimes(2);
  expect((await native()).status).not.toBe(200);
},120000);
