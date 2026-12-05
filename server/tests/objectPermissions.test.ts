import { afterAll, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import express from 'express';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { staffOperationsFor } from '../operations';

// Exercise the actual SQL selection predicates in memory. PG locking is not simulated.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const sql = new DatabaseSync(':memory:');
const fixture = drizzle(async (text, params) => {
  if (text.startsWith('select id,state from object_policy_publications')) return {rows:{rows:[]} as never}; // Delivery ledger is exercised against PostgreSQL.
  if (text.startsWith('lock table')) return { rows: [] };
  const stmt = sql.prepare(text.replace(/ for share\b/g, '').replace(/\$\d+/g, '?'));
  stmt.setReturnArrays(true);
  const rows = stmt.all(...params.map(p => typeof p === 'boolean' ? Number(p) : p));
  if (text.startsWith('select "users"."is_admin"')) rows.forEach((r: any[]) => { r[0] = Boolean(r[0]); });
  return { rows };
});
Object.assign(fixture, { transaction: (run: Function) => run(fixture) });
jest.unstable_mockModule('../db', () => ({ db: fixture, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const bucket = 'fixture-bucket', name = 'private/uploads/example', acl = 'custom:aclPolicy';
let generation = '1', mg = '1', stored: Record<string,string> = {};
const metadata = () => ({ name, bucket, generation, metageneration: mg, metadata: { ...stored } });
const write = jest.fn(async (body: { metadata: Record<string,string> }, pre: unknown) => {
  expect(pre).toEqual({ ifGenerationMatch: generation, ifMetagenerationMatch: mg });
  stored = { ...stored, ...body.metadata }; mg = String(Number(mg) + 1); return [metadata()];
});
const open = jest.fn((key: string) => { expect(key).toBe(name); return { name, bucket: {name:bucket}, getMetadata: async () => [metadata()], setMetadata: write }; });
jest.unstable_mockModule('../objectStorage', () => ({ getStorageClient: () => ({ bucket: (b:string) => { expect(b).toBe(bucket); return {file:open}; } }), ObjectStorageService: class {}, ObjectNotFoundError: class {}, objectStorageClient: {} }));
jest.unstable_mockModule('../services/chunkedUploads', () => ({startUploadCleanupTimerOnce:jest.fn(), loadUploadSessionMeta:jest.fn(), deleteUploadSession:jest.fn(), loadOwnedUpload:jest.fn(), saveUploadSessionMeta:jest.fn()}));
const app = express(), ops = staffOperationsFor(app), actor = { organizationId:'shop', userId:'staff', organizationRole:'member', permissions:['assistant.internal_staff'] };
let gateway: ReturnType<typeof import('../services/assistant/cleanCapabilityGateway').createCleanCapabilityGateway>;
const read = 'storage.objectPolicy', publish = 'storage.publishObjectPolicy', input = { fileRecordId: 'rec' };
const dispatch = (operation: string, args: any = input) => gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:args},context:{scope:actor,actor,permissions:actor.permissions,context:{},conversationId:'fixture',correlationId:'fixture',goal:'review'} as any});
const prev = process.env.PRIVATE_OBJECT_DIR;
beforeAll(async () => {
  const { registerAttachmentRoutes } = await import('../routes/attachments.routes');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  gateway = createCleanCapabilityGateway({vision:false,staffOperations:ops});
  process.env.PRIVATE_OBJECT_DIR = `/${bucket}/private`;
  const next = (_req:any,_res:any,n:Function) => n();
  await registerAttachmentRoutes(app,{isAuthenticated:next,platformIsAdmin:next,isAdmin:next,tenantContext:next});
  sql.exec(`create table users(id,is_admin); create table user_organizations(user_id,organization_id,is_active);
    create table file_records(id,organization_id,lifecycle_state); create table file_derivatives(id,bucket,object_key); create table storage_provider_configs(id,organization_id,provider_type,role,status);
    create table storage_placements(id,file_record_id,provider_config_id,bucket,object_key,local_path_ref,placement_role,placement_state);`);
});
beforeEach(() => {
  open.mockClear(); write.mockClear(); generation = mg = '1'; stored = { unrelated:'kept' };
  sql.exec(`delete from users; delete from user_organizations; delete from file_records; delete from file_derivatives; delete from storage_provider_configs; delete from storage_placements;
    insert into users values('staff',1); insert into user_organizations values('staff','shop',1);
    insert into file_records values('rec','shop','stored_hot'); insert into storage_provider_configs values('config','shop','gcs','canonical','validated');
    insert into storage_placements values('p','rec','config','fixture-bucket','private/uploads/example',null,'canonical','active');`);
});
afterAll(() => { sql.close(); if(prev === undefined) delete process.env.PRIVATE_OBJECT_DIR; else process.env.PRIVATE_OBJECT_DIR = prev; });

// Invoke the mounted Express route stack without starting a network listener.
async function http(method: 'get'|'post', body?: unknown) {
  const url = method === 'get' ? '/api/objects/acl/:fileRecordId' : '/api/objects/acl';
  const route = (app as any)._router.stack.find((s:any) => s.route?.path === url && s.route.methods[method]).route;
  const req = { method:method.toUpperCase(), body, params:input, user:{id:'staff'}, organizationId:'shop', orgRole:'member', get:()=>null };
  return new Promise<{status:number;body:any}>((resolve,reject) => {
    const res = { code:200, status(n:number){this.code=n;return this;}, json(data:unknown){ resolve({status:this.code,body:data}); } };
    route.dispatch(req,res,reject);
  });
}
test('HTTP read and gateway proposal describe the policy without publishing', async () => {
  const before = await http('get'); expect(before).toMatchObject({status:200,body:{...input,visibility:'unset'}});
  const result = await dispatch(read); expect(result.status).toBe('succeeded'); expect(JSON.stringify(result)).toContain('unset');
  const proposal = await dispatch(publish); expect(proposal.presentation?.cards.some(c => c.kind === 'action_proposal')).toBe(true);
  expect(JSON.stringify(proposal)).not.toMatch(/fixture-bucket|private\/uploads/); expect(write).not.toHaveBeenCalled();
  await expect(ops.execute(publish,actor,input,fixture as never)).rejects.toMatchObject({status:403});
  expect(write).not.toHaveBeenCalled();
});
test.each([
  "update users set is_admin=0", "update user_organizations set is_active=0", "update file_records set organization_id='other'",
  "update file_records set lifecycle_state='deleted'", "update storage_placements set placement_role='mirror'", "update storage_placements set placement_state='failed'",
  "update storage_provider_configs set provider_type='local_filesystem'", "update storage_provider_configs set organization_id='other'",
  "update storage_provider_configs set status='disabled'", "update storage_placements set local_path_ref='also-local'",
  "insert into file_derivatives values('derivative',null,'private/uploads/example')",
  "insert into storage_placements select 'p2',file_record_id,provider_config_id,bucket,'other-key',null,placement_role,placement_state from storage_placements",
  "insert into storage_placements select 'p2','other-file',provider_config_id,bucket,object_key,null,placement_role,placement_state from storage_placements"
])('reject before storage: %s',async mutation => {
  sql.exec(mutation);
  expect((await http('post',{objectPath:'/objects/uploads/example'})).status).not.toBe(200);
  await expect(ops.preview(publish,actor,input)).rejects.toThrow(); await expect(ops.read(read,actor,input)).rejects.toThrow();
  expect(open).not.toHaveBeenCalled();
});
test('no key dispatch, no arbitrary path probe, no write after review drift or invalid provider policy',async () => {
  for (const objectPath of ['uploads/example','/objects/../example','/objects/unowned','https://elsewhere.invalid/file']) expect((await http('post',{objectPath})).status).not.toBe(200);
  expect((await dispatch(publish,{...input,objectPath:name})).status).not.toBe('succeeded'); expect(open).not.toHaveBeenCalled();
  const review = await ops.preview(publish,actor,input); generation='2';
  await expect(ops.execute(publish,{...actor,confirmedReview:{operation:publish,version:'1',revision:review.revision,planId:'fixture'}},input,fixture as never)).rejects.toMatchObject({status:409});
  stored[acl]='invalid'; expect((await http('post',{objectPath:'/objects/uploads/example'})).status).toBe(409); expect(write).not.toHaveBeenCalled();
});
