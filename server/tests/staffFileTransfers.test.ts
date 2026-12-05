import { beforeAll, afterAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { staffOperationsFor } from '../operations';

const auth:express.RequestHandler = (req,res,next) => {
  if (!req.headers['x-user']) { res.sendStatus(401); return; }
  Object.assign(req,{user:{id:req.headers['x-user'],accountType:'INTERNAL_USER'},organizationId:'tenant',orgRole:req.headers['x-user']==='admin'?'admin':'employee'}); next();
};
jest.unstable_mockModule('../tenantContext',()=>({ tenantContext:auth,existingTenantContext:auth,portalContext:auth,getRequestOrganizationId:(r:any)=>r.organizationId,getRequestOrganizationIdOrDefault:(r:any)=>r.organizationId,DEFAULT_ORGANIZATION_ID:'tenant',DEFAULT_ORGANIZATION_SLUG:'tenant' }));
const app=express(); app.use(express.json());
const originalEnv = [process.env.FILE_STORAGE_ROOT, process.env.FILE_UPLOAD_TEMP_ROOT, process.env.SESSION_SECRET];
let root:string;
beforeAll(async()=>{
  root=await mkdtemp(path.join(tmpdir(),'staff-transfers-'));
  process.env.SESSION_SECRET='staff-transfer-test-only';
  process.env.FILE_STORAGE_ROOT=root; process.env.FILE_UPLOAD_TEMP_ROOT=path.join(root,'staging');
  const {registerAttachmentRoutes}=await import('../routes/attachments.routes');
  await registerAttachmentRoutes(app,{isAuthenticated:auth,tenantContext:auth,isAdmin:auth,platformIsAdmin:auth});
});
afterAll(async()=>{
  jest.restoreAllMocks();
  ['FILE_STORAGE_ROOT','FILE_UPLOAD_TEMP_ROOT','SESSION_SECRET'].forEach((k,i)=>{ if(originalEnv[i]===undefined) delete process.env[k]; else process.env[k]=originalEnv[i]; });
  if(root) await rm(root,{recursive:true,force:true});
});

test('HTTP draft staging rejects another employee before writing or finalizing; owner gets the actual uploaded bytes',async()=>{
  const { storageApplicationService }=await import('../services/storage/StorageApplicationService');
  jest.spyOn(storageApplicationService,'preflightCanonicalUpload').mockResolvedValue({storageTarget:'local_dev'} as any);
  const init=await request(app).post('/api/uploads/init').set('x-user','owner').send({purpose:'order-attachment',temporary:true,filename:'art.txt',mimeType:'text/plain',size:5}).expect(200);
  const uploadId=init.body.data.uploadId, base=`/api/uploads/${uploadId}`;
  await request(app).put(`${base}/chunks/0`).set('x-user','other').send('WRONG').expect(404);
  await request(app).put(`${base}/chunks/0`).set('x-user','owner').type('application/octet-stream').send(Buffer.from('proof')).expect(200);
  await request(app).put(`${base}/chunks/0`).set('x-user','owner').type('application/octet-stream').send(Buffer.from('no')).expect(400);
  await request(app).post(`${base}/finalize`).set('x-user','other').send({temporary:true}).expect(404);
  const done=await request(app).post(`${base}/finalize`).set('x-user','owner').send({temporary:true}).expect(200);
  expect(done.body.data.checksum).toBe(createHash('sha256').update('proof').digest('hex'));
  const {loadOwnedUpload}=await import('../services/chunkedUploads');
  const meta=await loadOwnedUpload(uploadId,'tenant','owner');
  expect(await readFile(path.join(root,meta.relativePath!), 'utf8')).toBe('proof');
  await expect(loadOwnedUpload(uploadId,'other-tenant','owner')).rejects.toMatchObject({statusCode:404});
  await request(app).put(`${base}/chunks/0`).set('x-user','owner').send('WRONG').expect(409);
});

test('native direct initiation issues a grant only after attended selection; investigating never initiates storage',async()=>{
  const ops=staffOperationsFor(app);
  const actor={userId:'admin',organizationId:'tenant',organizationRole:'admin',permissions:['assistant.internal_staff']};
  const {storageApplicationService}=await import('../services/storage/StorageApplicationService');
  const issued=jest.spyOn(storageApplicationService,'initiateUpload').mockResolvedValue({url:'fixture-only:grant',method:'PUT',path:'synthetic'} as any);
  const selected={method:'direct',destination:'product-image'};
  expect(await ops.read('storage.selectUploadSource',actor,selected)).toMatchObject({requiresFileSelection:true,uploaded:false});
  await expect(ops.read('storage.selectUploadSource',actor,{...selected,url:'fixture-only:grant'})).rejects.toMatchObject({status:400});
  await expect(ops.read('storage.selectUploadSource',{...actor,organizationRole:'employee'},selected)).rejects.toMatchObject({status:403});
  await request(app).post('/api/objects/upload').set('x-user','other').send({uploadPurpose:'product-image'}).expect(403);
  expect(issued).not.toHaveBeenCalled();
  const granted=await request(app).post('/api/objects/upload').set('x-user','admin').send({uploadPurpose:'product-image',fileName:'logo.png',fileSizeBytes:42}).expect(200);
  expect(granted.body.url).toBe('fixture-only:grant');
  expect(issued).toHaveBeenCalledWith(expect.objectContaining({organizationId:'tenant',uploadPurpose:'product-image',fileName:'logo.png',fileSizeBytes:42}));
  issued.mockRestore();
});

test('actual draft order browser uploader stages the selected File through the same scoped contract',async()=>{
  const {storageApplicationService}=await import('../services/storage/StorageApplicationService');
  const preflight=jest.spyOn(storageApplicationService,'preflightCanonicalUpload').mockResolvedValue({storageTarget:'local_dev'} as any);
  const {uploadTemporaryOrderAttachmentViaChunked}=await import('../../client/src/lib/uploads/chunkedAttachmentUpload');
  const {loadOwnedUpload}=await import('../services/chunkedUploads');
  const ops=staffOperationsFor(app), read=jest.spyOn(ops,'read');
  const bridged=jest.spyOn(globalThis,'fetch').mockImplementation(async (input,init)=>{
    const uri=String(input);
    if(!/^\/api\/uploads\//.test(uri)||init?.credentials!=='include')throw Error('Only fixture upload routes allowed');
    const req=init.method==='PUT'?request(app).put(uri):request(app).post(uri);
    const result=await req.set('x-user','owner').set(init.headers as Record<string,string>).send(init.body instanceof Blob?Buffer.from(await init.body.arrayBuffer()):init.body as string);
    return Response.json(result.body,{status:result.status});
  });
  try {
    const bytes=Buffer.from('actual selected file');
    const staged=await uploadTemporaryOrderAttachmentViaChunked(new File([bytes],'original.txt',{type:'text/plain'}));
    expect(read).toHaveBeenCalledWith('storage.selectUploadSource',expect.objectContaining({userId:'owner',organizationId:'tenant'}),expect.objectContaining({method:'resumable',destination:'draft-order'}));
    const meta=await loadOwnedUpload(staged.uploadId,'tenant','owner');
    expect(meta).toMatchObject({originalFilename:'original.txt',purpose:'order-attachment',orderId:null,checksum:createHash('sha256').update(bytes).digest('hex')});
    expect(await readFile(path.join(root,meta.relativePath!))).toEqual(bytes);
  } finally {bridged.mockRestore();read.mockRestore();preflight.mockRestore();}
});

test('signed asset link returns only fixture bytes, denies owner and variant substitution and raw paths',async()=>{
  const {db}=await import('../db');
  const {canonicalFileReadResolver}=await import('../services/storage/CanonicalFileReadResolver');
  const {storageProviderConfigRepository}=await import('../storage/storageProviderConfig.repo');
  const asset={id:'asset',fileName:'original.txt',mimeType:'text/plain',fileRecordId:'canonical-id'};
  const q={from:()=>q,innerJoin:()=>q,where:()=>q,limit:async()=>[asset]};
  jest.spyOn(db,'select').mockReturnValue(q as any);
  jest.spyOn(storageProviderConfigRepository,'getByIdForOrganization').mockResolvedValue({providerType:'local_filesystem',configJson:{}} as any);
  const resolve=jest.spyOn(canonicalFileReadResolver,'resolveOriginal').mockResolvedValue({status:'available',localPathRef:'fixture.txt',providerConfigId:'fixture-provider'} as any);
  await writeFile(path.join(root,'fixture.txt'),'actual bytes');
  const link=await request(app).get('/api/assets/asset/download').set('x-user','owner').expect(302);
  expect(link.headers.location).not.toContain('fixture.txt');
  await request(app).get(link.headers.location).expect(401);
  await request(app).get(link.headers.location).set('x-user','other').expect(404);
  await request(app).get(link.headers.location.replace('variant=download','variant=thumb')).set('x-user','owner').expect(404);
  await request(app).get('/api/objects/download?key=fixture.txt&localPathRef=fixture.txt').set('x-user','owner').expect(404);
  expect(resolve).not.toHaveBeenCalled();
  const bytes=await request(app).get(link.headers.location).set('x-user','owner').expect(200);
  expect(bytes.body.toString()).toBe('actual bytes');
  const {canonicalDerivativeReadResolver}=await import('../services/storage/CanonicalDerivativeReadResolver');
  jest.spyOn(canonicalDerivativeReadResolver,'resolveDerivative').mockResolvedValue({status:'available',objectKey:'thumb.png',providerConfigId:'fixture-provider',mimeType:'image/png'} as any);
  await writeFile(path.join(root,'thumb.png'),'thumbnail fixture');
  const thumb=await request(app).get('/api/assets/asset/thumb').set('x-user','owner').expect(302);
  const image=await request(app).get(thumb.headers.location).set('x-user','owner').expect(200).expect('Content-Type',/image\/png/);
  expect(image.body.toString()).toBe('thumbnail fixture');
  jest.restoreAllMocks();
});

test('native selected originals require complete scoped membership; redemption rechecks the manifest',async()=>{
  const {db}=await import('../db');
  let files=[{id:'a',fileRecordId:'f',filename:'a.pdf',original:'a.pdf'}];
  const q={from:()=>q,where:()=>q,orderBy:async()=>files,limit:async()=>[{id:'parent'}]};
  jest.spyOn(db,'select').mockReturnValue(q as any);
  const actor={organizationId:'tenant',userId:'owner',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const ops=staffOperationsFor(app), input={parentType:'order',parentId:'parent',attachmentIds:['a']};
  await expect(ops.read('documents.selectedOriginals',actor,{...input,attachmentIds:['a','absent']})).rejects.toMatchObject({status:404});
  await expect(ops.read('documents.selectedOriginals',actor,{...input,key:'storage-key'})).rejects.toMatchObject({status:400});
  const {data}=await ops.readWithReceipt('documents.selectedOriginals',actor,input);
  const {authenticatedUrl}=data as {authenticatedUrl:string};
  await request(app).get(authenticatedUrl).set('x-user','other').expect(404);
  const {fileRecordRepository}=await import('../storage/fileRecord.repo');
  const {canonicalFileReadResolver}=await import('../services/storage/CanonicalFileReadResolver');
  const {storageProviderConfigRepository}=await import('../storage/storageProviderConfig.repo');
  jest.spyOn(fileRecordRepository,'getByIdForOrganization').mockResolvedValue({id:'f'} as any);
  jest.spyOn(canonicalFileReadResolver,'resolveOriginal').mockResolvedValue({status:'available',localPathRef:'zip-member.txt',providerConfigId:'fixture-provider'} as any);
  jest.spyOn(storageProviderConfigRepository,'getByIdForOrganization').mockResolvedValue({providerType:'local_filesystem'} as any);
  await writeFile(path.join(root,'zip-member.txt'),'selected bytes');
  for(const req of [request(app).post('/api/attachments/zip').send({...input,intent:'original'}),request(app).get(authenticatedUrl)]) {
    const zip=await req.set('x-user','owner').buffer(true).parse((res,cb)=>{const chunks:Buffer[]=[];res.on('data',b=>chunks.push(b));res.on('end',()=>cb(null,Buffer.concat(chunks)));}).expect(200);
    const b=zip.body as Buffer, end=b.lastIndexOf(Buffer.from('504b0506','hex')), central=b.readUInt32LE(end+16);
    expect(b.readUInt16LE(end+10)).toBe(1);
    expect(b.subarray(central+46,central+46+b.readUInt16LE(central+28)).toString()).toBe('a.pdf');
    const start=30+b.readUInt16LE(26)+b.readUInt16LE(28);
    expect(inflateRawSync(b.subarray(start,start+b.readUInt32LE(central+20))).toString()).toBe('selected bytes');
  }
  files=[{...files[0],fileRecordId:'replacement'}];
  await request(app).get(authenticatedUrl).set('x-user','owner').expect(409);
  jest.restoreAllMocks();
});
