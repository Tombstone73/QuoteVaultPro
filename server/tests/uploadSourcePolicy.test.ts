import { afterAll, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/pg-proxy';

// Use SQL predicates from production, with no provider, socket or application DB.
const {DatabaseSync}=createRequire(import.meta.url)('node:sqlite');
const fixture=new DatabaseSync(':memory:');
const database=drizzle(async(sql,params)=>{
  if(!/^select /i.test(sql)) throw Error('Investigation attempted to write');
  const values:unknown[]=[];
  const q=fixture.prepare(sql.replace(/\$(\d+)/g,(_:string,i:string)=>{const value=params[Number(i)-1]; values.push(typeof value==='boolean'?Number(value):value);return '?';}));
  q.setReturnArrays(true);return {rows:q.all(...values)};
});
jest.unstable_mockModule('../db',()=>({db:database}));
jest.unstable_mockModule('../services/customerPortalAccessService',()=>({getActivePortalContext:jest.fn(),isPortalCustomerIdentity:()=>false}));
jest.unstable_mockModule('../services/staffPortalPreviewService',()=>({resolveActiveStaffPortalPreview:jest.fn()}));
jest.unstable_mockModule('../services/developerPortalImpersonationService',()=>({DeveloperPortalImpersonationError:Error,endDeveloperPortalImpersonation:jest.fn(),resolveDeveloperPortalImpersonation:jest.fn()}));
afterAll(()=>fixture.close());

test('the source selector admits an owned destination but not known foreign orders, quotes or product images',async()=>{
  fixture.exec(`create table orders(id text,organization_id text); create table products(id text,organization_id text);
    create table quotes(id text,organization_id text,quote_number text,status text,valid_until text,converted_to_order_id text);
    insert into orders values('mine','a'),('foreign','b');insert into products values('mine','a'),('foreign','b');
    insert into quotes values('mine','a','1','draft',null,null),('foreign','b','2','draft',null,null);`);
  const {StaffOperationRegistry}=await import('../operations');
  const {selectUploadSource}=await import('../operations/uploadSource');
  const ops=new StaffOperationRegistry();ops.register(selectUploadSource);
  const actor={userId:'user',organizationId:'a',organizationRole:'admin',permissions:['assistant.internal_staff']};
  for(const destination of ['order','quote','product-image']){
    const target={method:destination==='product-image'?'direct':'resumable',destination};
    await expect(ops.read(selectUploadSource.id,actor,{...target,parentId:'mine'})).resolves.toMatchObject({parentId:'mine',uploaded:false,requiresFileSelection:true});
    await expect(ops.read(selectUploadSource.id,actor,{...target,parentId:'foreign'})).rejects.toMatchObject({status:404});
  }
});

test('missing storage profile during preview is not a request to create one or sign an intake grant',async()=>{
  const {storagePolicyResolver}=await import('../services/storage/StoragePolicyResolver');
  const {organizationStorageProfileRepository:profiles}=await import('../storage/organizationStorageProfile.repo');
  const {storageProviderConfigRepository:providers}=await import('../storage/storageProviderConfig.repo');
  const read=jest.spyOn(profiles,'getByOrganizationId').mockResolvedValue(null);
  const create=jest.spyOn(profiles,'create'),repair=jest.spyOn(profiles,'update'),config=jest.spyOn(providers,'create');
  try {
    expect(await storagePolicyResolver.readCanonicalProvider('unconfigured')).toBeNull();
    expect(read).toHaveBeenCalledWith('unconfigured');
    for(const write of [create,repair,config])expect(write).not.toHaveBeenCalled();
  }finally {jest.restoreAllMocks();}
});

test('transfer context uses an existing membership without saving a preference or provisioning a tenantless user',async()=>{
  fixture.exec(`create table users(id text,last_active_org_id text); create table organizations(id text,slug text,delete_state text,is_archived integer);
    create table user_organizations(user_id text,organization_id text,role text,is_active integer,is_default integer);
    insert into users values('staff',null),('unassigned',null);
    insert into organizations values('tenant','tenant','active',0);
    insert into user_organizations values('staff','tenant','employee',1,0);`);
  const {existingTenantContext}=await import('../tenantContext');
  const resolve=async(id:string)=>{
    const req:any={user:{id,accountType:'INTERNAL_USER'},headers:{}};
    const res:any={status:jest.fn(()=>res),json:jest.fn()};const next=jest.fn();
    await existingTenantContext(req,res,next);return {req,res,next};
  };
  const staff=await resolve('staff');expect(staff.next).toHaveBeenCalledTimes(1);expect(staff.req.organizationId).toBe('tenant');
  const denied=await resolve('unassigned');expect(denied.res.status).toHaveBeenCalledWith(409);expect(denied.next).not.toHaveBeenCalled();
  expect(fixture.prepare('select count(*) as n from user_organizations').get().n).toBe(1);
  expect(fixture.prepare("select last_active_org_id from users where id='staff'").get().last_active_org_id).toBeNull();
});
