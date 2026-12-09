import { jest, test, expect, afterEach } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';

const hidden = 'private.fixture.invalid';
const provider = {id:'42bb3568-73be-4d22-9505-f96405a4bc07', providerType:'s3',status:'active',isActive:true,canActivate:true,displayName:hidden,validationError:hidden,config:{endpoint:hidden,accessKeyId:hidden}};
const settings = {profile:{mode:'byos_cloud',status:'active'},providers:[provider]};
const media = {id:provider.id,filename:hidden,url:hidden,mimeType:'image/png',fileSize:42};
const validate = jest.fn(async (_org:string,_input:unknown)=>({kind:'provider',providerType:'s3',valid:false,canActivate:false,error:hidden,warnings:[hidden]}));
const writer = jest.fn(async (_org:string,_input:unknown)=>media);
const save = jest.fn(async (_org:string,_input:unknown)=>settings);
const activate = jest.fn(async (_org:string,_id:string)=>settings);
const remove = jest.fn(async (_org:string,_id:string)=>{});
const tx = {} as any;
jest.unstable_mockModule('../db',()=>({db:{}}));
jest.unstable_mockModule('../services/storage/OrganizationStorageSettingsService',()=>({OrganizationStorageSettingsService:class {
  constructor(ex?:unknown){ if(ex!==undefined) expect(ex).toBe(tx); }
  getSettings=async()=>settings; validateRequest=validate;saveRequest=save;activateProvider=activate;
}}));
jest.unstable_mockModule('../storage/shared.repo',()=>({SharedRepository:class {
  constructor(ex?:unknown){ if(ex!==undefined) expect(ex).toBe(tx); }
  getAllMediaAssets=async()=>[media]; getMediaAssetById=async()=>media; createMediaAsset=writer; deleteMediaAsset=remove;
}}));
const {registerStorageOperations,registerMediaOperations,storageDrafts,mediaUploads,nativeBrowserData}=await import('../operations/storageMedia');
const registry=new StaffOperationRegistry();registerStorageOperations(registry);registerMediaOperations(registry);
const admin={organizationId:'org',userId:'user',organizationRole:'admin',permissions:[]};
const payload={kind:'provider',data:{providerType:'s3',displayName:hidden,config:{endpoint:'https://'+hidden,bucketName:hidden,accessKeyId:hidden,secretAccessKey:hidden,region:hidden}}};
afterEach(()=>{ jest.useRealTimers(); });

test('only organization admins/owners see or dispatch the seven operations',async()=>{
  expect(await registry.discover({...admin,organizationRole:'employee'})).toEqual([]);
  expect(await registry.discover({...admin,organizationRole:'owner'})).toHaveLength(7);
  await expect(registry.read('storage.settings',{...admin,organizationRole:'employee'},{})).rejects.toThrow();
});
test('storage and media observation excludes even leaked provider errors and arbitrary filenames',async()=>{
  const s=await registry.read('storage.settings',admin,{}),m=await registry.read('media.list',admin,{});
  expect(nativeBrowserData(s)).toBe(settings);expect(nativeBrowserData(m)).toEqual([media]);
  const capture=storageDrafts.capture(admin,payload);
  const v=await registry.read('storage.validate',admin,capture);
  expect(nativeBrowserData(v)).toMatchObject({error:hidden});expect(JSON.stringify([s,m,v,capture])).not.toContain(hidden);
  expect(validate).toHaveBeenCalledWith('org',expect.objectContaining({kind:'provider'}));
  await expect(registry.read('storage.validate',admin,payload)).rejects.toThrow();
  const saved=await registry.execute('storage.save',admin,capture,tx);expect(nativeBrowserData(saved)).toBe(settings);
  await expect(registry.read('storage.validate',admin,capture)).rejects.toThrow();
  await registry.execute('storage.activate',admin,{providerConfigId:provider.id},tx);expect(activate).toHaveBeenCalledWith('org',provider.id);
});
test('media handles reject other users, tenants, direct URLs, and replay',async()=>{
  const capture=mediaUploads.capture(admin,media);
  for (const a of [{...admin,userId:'other'},{...admin,organizationId:'other'}]) await expect(registry.preview('media.create',a,capture)).rejects.toThrow();
  await expect(registry.preview('media.create',admin,{...capture,url:hidden})).rejects.toThrow();
  expect(JSON.stringify(await registry.preview('media.create',admin,capture))).not.toContain(hidden);
  const result=await registry.execute('media.create',admin,capture,tx);expect(nativeBrowserData(result)).toBe(media);
  expect(writer).toHaveBeenCalledWith('org',{filename:hidden,url:hidden,mimeType:'image/png',fileSize:42,uploadedBy:'user'});
  await expect(registry.execute('media.create',admin,capture,tx)).rejects.toThrow();
  expect(JSON.stringify(await registry.preview('media.delete',admin,{id:media.id}))).not.toContain(hidden);
  await registry.execute('media.delete',admin,{id:media.id},tx);expect(remove).toHaveBeenCalledWith('org',media.id);
});
test('captures expire and thrown service errors are not released',async()=>{
  jest.useFakeTimers();const c=storageDrafts.capture(admin,payload);
  validate.mockRejectedValueOnce(new Error(hidden));
  await expect(registry.read('storage.validate',admin,c)).rejects.toThrow('Check the native storage settings');
  jest.advanceTimersByTime(600001);
  await expect(registry.read('storage.validate',admin,c)).rejects.toThrow('unavailable');
});
