import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import sharp from 'sharp';
import { jest, beforeAll, afterAll, test, expect } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { companySettings, fileRecords, globalVariables, organizations, organizationAiSettings, userOrganizations, users } from '@shared/schema';
import { resolveOrganizationRoleAuthority } from '@shared/organizationRoleAuthority';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { tenantContext } from '../tenantContext';
import { registerCatalogSettingsRoutes } from '../routes/catalogSettings.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';

const org=randomUUID(), owner=randomUUID(), peer=randomUUID(), member=randomUUID();
const actor={organizationId:org,userId:owner,organizationRole:'admin',permissions:[...resolveOrganizationRoleAuthority('admin').grants]};
const secret='fixture-private-value';
const finalizeUpload=jest.fn(async (o:any)=>db.transaction(async tx=>{
  const [r]=await tx.insert(fileRecords).values({organizationId:o.organizationId,createdByUserId:o.createdByUserId,originalFilename:'logo.png',sizeBytes:o.source.buffer.length,mimeType:'image/png',checksum:secret}).returning();
  return {linkedRecord:await o.persistLink(tx,{fileRecord:r,storedObject:{objectKey:`${secret}/${r.id}`,originalFilename:'logo.png',mimeType:'image/png',sizeBytes:r.sizeBytes,checksum:secret}})};
}));
jest.unstable_mockModule('../services/storage/StorageApplicationService',()=>({storageApplicationService:{finalizeUpload}}));
jest.unstable_mockModule('../services/assets/enrichAssetWithUrls',()=>({enrichAssetWithUrls:async(a:any)=>a}));
const {registerCompanySettingsRoutes}=await import('../routes/companySettings.routes');
const app=express();app.use(express.json());
const auth:express.RequestHandler=(req,_res,next)=>{Object.assign(req,{user:{id:req.get('X-Actor')??owner}});next();};
const admin:express.RequestHandler=(req,res,next)=>{if(req.orgRole==='admin')next();else res.sendStatus(403);};
const middleware={isAuthenticated:auth,tenantContext,isAdmin:admin,requireOrgOwnerAdmin:admin};
registerCatalogSettingsRoutes(app,middleware);registerCompanySettingsRoutes(app,middleware);registerAssistantExecutionRoutes(app,middleware);
const registry=staffOperationsFor(app),gateway=createCleanCapabilityGateway({vision:false,staffOperations:registry});
const prepare=async(r:request.Test)=>{
  const {body}=await r.set('X-Native-Input-Mode','capture').expect(200);
  expect(Object.keys(body.data)).toEqual(['handle']);
  const f=await dispatchNativeGoFixture(app,gateway,actor,body.operation,body.data);
  expect(JSON.stringify(f.plan)).not.toContain(secret);
  return {...f,operation:body.operation,args:body.data};
};
beforeAll(async()=>{
  await db.insert(organizations).values({id:org,slug:org,name:'Captured settings'});
  for(const id of [owner,peer,member]){
    await db.insert(users).values({id,email:`${id}@test.invalid`});
    await db.insert(userOrganizations).values({organizationId:org,userId:id,isDefault:true,role:id===member?'member':'admin'});
  }
  await db.insert(organizationAiSettings).values({orgId:org,isEnabled:true,assistantEnabled:true});
});
afterAll(async()=>pool.end());

test('custom variable HTTP and persisted GO create/edit/delete; owner, tenant, stale revision and managed counter checks',async()=>{
  const path='/api/global-variables';
  const native=await request(app).post(path).send({name:'native',value:secret}).expect(200);
  const f=await prepare(request(app).post(path).send({name:'reviewed',value:secret}));
  for(const other of [{...actor,userId:peer},{...actor,organizationId:randomUUID()},{...actor,organizationRole:'member'}]) await expect(registry.preview(f.operation,other,f.args)).rejects.toMatchObject({status:404});
  await request(app).post(path).set('X-Actor',member).send({name:'denied',value:secret}).expect(403);
  await f.go().expect(200);await f.go().expect(200);
  const rows=()=>db.select().from(globalVariables).where(eq(globalVariables.organizationId,org));
  const reviewed=(await rows()).find(r=>r.name==='reviewed')!;expect(reviewed.value).toBe(native.body.value);
  const target=`${path}/${reviewed.id}`;
  const stale=await prepare(request(app).patch(target).send({value:'review change'}));
  await request(app).patch(target).send({description:'intervening edit'}).expect(200);
  await stale.go().expect(409);
  await (await prepare(request(app).patch(target).send({value:'review change'}))).go().expect(200);
  expect((await rows()).find(r=>r.id===reviewed.id)?.value).toBe('review change');
  await (await prepare(request(app).delete(target))).go().expect(200);
  await request(app).delete(`${path}/${native.body.id}`).expect(200);
  expect((await rows()).filter(r=>r.name==='native'||r.name==='reviewed')).toEqual([]);
  await request(app).post(path).send({name:'next_job_number',value:'1'}).expect(403);
  const [job]=await db.insert(globalVariables).values({organizationId:org,name:'next_job_number',value:'1000'}).returning();
  await request(app).delete(`${path}/${job.id}`).expect(403);
  const cap=await request(app).patch(`${path}/${job.id}`).set('X-Native-Input-Mode','capture').send({description:'attempt'}).expect(200);
  await expect(registry.preview(cap.body.operation,actor,cap.body.data)).rejects.toMatchObject({status:403});
});

test('numbering metadata and private company inputs survive native HTTP and confirmed changes',async()=>{
  const v=await request(app).post('/api/global-variables').send({name:'invoice_number_prefix',value:'INV-',description:'initial'}).expect(200);
  const f=await prepare(request(app).patch(`/api/global-variables/${v.body.id}`).send({value:'NEW-',description:secret,category:'numbering'}));await f.go().expect(200);
  expect((await db.select().from(globalVariables).where(eq(globalVariables.id,v.body.id)))[0]).toMatchObject({value:'NEW-',description:secret});
  const c=await request(app).post('/api/company-settings').send({taxId:'native private',companyDisplayName:'Fixture'}).expect(200);
  const path=`/api/company-settings/${c.body.id}`;
  const stale=await prepare(request(app).patch(path).send({taxId:secret}));
  await request(app).patch(path).send({taxId:'another private value'}).expect(200);await stale.go().expect(409);
  const go=await prepare(request(app).patch(path).send({taxId:secret,website:'https://private.invalid',invoicePaymentInstructions:secret}));
  await go.go().expect(200);expect((await request(app).get('/api/company-settings').expect(200)).body.taxId).toBe(secret);
  await request(app).patch(path).set('X-Actor',member).send({taxId:secret}).expect(403);
});

test('validated native logo upload and captured replacement use one linker; GO makes no storage call',async()=>{
  const logo={fileName:'logo.png',mimeType:'image/png',dataBase64:(await sharp({create:{width:4,height:4,channels:3,background:'white'}}).png().toBuffer()).toString('base64')};
  const path='/api/company-settings/invoice-logo';
  const native=await request(app).post(path).send(logo).expect(200);
  const f=await prepare(request(app).post(path).send(logo));
  const read=async()=>(await db.select().from(companySettings).where(eq(companySettings.organizationId,org)))[0];
  expect((await read()).invoiceLogoAssetId).toBe(native.body.assetId);
  await expect(registry.preview(f.operation,{...actor,userId:peer},f.args)).rejects.toMatchObject({status:404});
  const calls=finalizeUpload.mock.calls.length;
  const selection=await registry.preview(f.operation,actor,f.args);
  await f.go().expect(200);expect((await read()).invoiceLogoAssetId).toBe(selection.preview.details.selectedAssetId);expect(finalizeUpload).toHaveBeenCalledTimes(calls);
  await request(app).post(path).set('X-Actor',member).send(logo).expect(403);
});
