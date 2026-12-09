import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import express from 'express';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { getTableName, getTableColumns } from 'drizzle-orm';
import { organizations,users,userOrganizations,quotes,quoteLineItems,quoteAttachments,assets,assetLinks,storageProviderConfigs,storagePlacements,fileRecords } from '@shared/schema';
import { StaffOperationRegistry, staffOperationsFor } from '../operations';

// Run Drizzle's actual WHERE predicates against a private memory database. No
// sockets, provider credentials, uploads, filesystem fixtures or migrations.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const memory = new DatabaseSync(':memory:');
const fixture = drizzle(async (sql,params) => {
  const args:unknown[]=[];
  const statement=memory.prepare(sql.replace(/ for (share|update).*$/i,'').replace(/\$(\d+)/g,(_,n)=>{args.push(params[Number(n)-1]);return '?';}));
  statement.setReturnArrays(true); return {rows:statement.all(...args.map(a=>typeof a==='boolean'?Number(a):a))};
});
let serial=0;
const tx: any = {
  transaction: (work: (t: any) => Promise<any>) => work(tx),
  select:fixture.select.bind(fixture), delete:fixture.delete.bind(fixture),
  insert: (table:any)=>({values:(data:any)=>{const row={...data,id:data.id??`new-${++serial}`};const columns=Object.keys(row).filter(k=>row[k]!==undefined);
    memory.prepare(`insert into ${getTableName(table)} (${columns.map(k=>table[k].name).join(',')}) values (${columns.map(()=>'?').join(',')})`).run(...columns.map(k=>row[k]));
    if(table===quoteAttachments)memory.prepare('insert into saved(data) values(?)').run(JSON.stringify(data));return {returning:()=>[row]};}}),
};
jest.unstable_mockModule('../db', () => ({ db: tx, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const registry = new StaffOperationRegistry();
let operation: typeof import('../operations/quoteReferenceLink');
const actor = { organizationId: 'org', userId: 'user', organizationRole: 'employee', permissions: [] };
const target = { quoteId: 'q', lineItemId: 'line' };
const body = { fileUrl: 'https://print.example.invalid/proof.pdf', fileName: 'proof.pdf', mimeType: 'application/pdf', fileSize: 10 };
beforeAll(async () => {
  for(const table of [organizations,users,userOrganizations,quotes,quoteLineItems,quoteAttachments,assets,assetLinks,storageProviderConfigs,storagePlacements,fileRecords])memory.exec(`create table ${getTableName(table)} (${Object.values(getTableColumns(table)).map(c=>`"${c.name}" ${c.name==='id'?'text primary key':''}`).join(',')})`);
  memory.exec(`insert into organizations(id,delete_state,is_archived) values('org','active',0);insert into users(id) values('user');insert into user_organizations(user_id,organization_id,is_active,role) values('user','org',1,'employee');`);
  memory.exec(`insert into quotes(id,organization_id,status) values('q','org','draft'),('foreign','other','draft'),('locked','org','active');
    insert into quote_line_items(id,quote_id) values('line','q'),('elsewhere','foreign'); create table saved(data text);`);
  operation = await import('../operations/quoteReferenceLink'); registry.register(operation.quoteReferenceLink); registry.register(operation.linkStoredQuoteOriginal);
});
afterAll(() => memory.close());
const count = () => memory.prepare('select count(*) as n from saved').get().n;
test('native and reviewed paths store identical link metadata, rollback without a file or network side effect', async () => {
  const network = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => { throw Error('Network forbidden'); });
  memory.exec('begin');
  try {
    const input = { ...body, ...target };
    const snapshot = await registry.preview(operation.quoteReferenceLink.id, actor, input, tx);
    expect(snapshot.preview.details).toMatchObject({ sourceKind: 'external_link_only', bytesVerified: false, ...input });
    expect((await registry.preview(operation.quoteReferenceLink.id, actor, { ...input, fileUrl: body.fileUrl + '?v=2' }, tx)).revision).not.toBe(snapshot.revision);
    expect(count()).toBe(0);
    await registry.authorizeReceipt(operation.quoteReferenceLink.id,actor,snapshot,tx);
    await expect(registry.authorizeReceipt(operation.quoteReferenceLink.id,{...actor,organizationId:'other'},snapshot,tx)).rejects.toMatchObject({status:404});
    await operation.recordNativeQuoteLink(registry, actor, target, body, tx);
    await registry.execute(operation.quoteReferenceLink.id, actor, input, tx);
    const [a,b] = memory.prepare('select data from saved').all();
    expect(a).toEqual(b); expect(JSON.parse(a.data)).toMatchObject({ ...body, fileRecordId: null, checksum: null, storageProvider: null, productionQuantity: 1 });
    const pairs=memory.prepare('select a.id, l.role, a.file_key, a.file_record_id from assets a join asset_links l on a.id=l.asset_id join quote_attachments q on q.id=a.id').all();
    expect(pairs).toHaveLength(2);expect(pairs[0].id).not.toEqual(pairs[1].id);expect(pairs[0]).toMatchObject({role:'primary',file_key:null,file_record_id:null});
    const {removeQuoteArtwork}=await import('../operations/quoteArtwork');
    const remove=removeQuoteArtwork(true,async()=>{}); registry.register(remove);
    await registry.execute(remove.id,actor,{...target,attachmentId:pairs[0].id},tx);
    expect(memory.prepare('select id from assets').all()).toEqual([{id:pairs[1].id}]);
    expect(memory.prepare('select asset_id from asset_links').all()).toEqual([{asset_id:pairs[1].id}]);
    expect(network).not.toHaveBeenCalled();
  } finally { memory.exec('rollback'); network.mockRestore(); }
  expect(count()).toBe(0);
});
test('foreign quote, wrong line, locked quote and substitution for a selected original are rejected', async () => {
  for (const [scope, status] of [[{quoteId:'foreign'},404],[{quoteId:'q',lineItemId:'elsewhere'},404],[{quoteId:'locked'},409]] as const) {
    await expect(operation.recordNativeQuoteLink(registry,actor,scope,body,tx)).rejects.toMatchObject({status});
  }
  await expect(registry.execute(operation.quoteReferenceLink.id, { ...actor, sourceContext: { conversationId: 'c', activeAttachmentIds: ['original'] } }, { ...body, ...target }, tx)).rejects.toMatchObject({status:409});
  expect(count()).toBe(0);
});
test('no storage key, mixed source or content-policy bypass becomes a reference', async () => {
  for (const fileUrl of ['uploads/other/art.pdf','/objects/key','file:///tmp/a','https://elsewhere.invalid/objects/secret','data:text/plain,x','https://staff:secret@example.invalid/file']) {
    await expect(operation.recordNativeQuoteLink(registry,actor,target,{...body,fileUrl},tx)).rejects.toMatchObject({status:400});
  }
  for (const extra of [{uploadId:'upload'},{files:[]},{fileBuffer:'AQ=='},{sourceId:'current'},{organizationId:'other'},{lineItemId:'elsewhere'}]) {
    await expect(async () => operation.recordNativeQuoteLink(registry,actor,target,{...body,...extra},tx)).rejects.toMatchObject({status:400});
  }
  await expect(operation.recordNativeQuoteLink(registry,actor,target,{...body,originalFilename:'hidden.eps'},tx)).rejects.toMatchObject({status:400});
  expect(count()).toBe(0);
});

test('all three mounted POST adapters dispatch the same operation; ordinary gateway prepares link-only review', async () => {
  const app = express(), next = (_q:any,_r:any,n:any) => n();
  const {registerAttachmentRoutes} = await import('../routes/attachments.routes');
  const {registerQuoteLineItemFileRoutes} = await import('../routes/quoteLineItemFiles.routes');
  await registerAttachmentRoutes(app, {isAuthenticated:next,tenantContext:next,isAdmin:next,platformIsAdmin:next});
  registerQuoteLineItemFileRoutes(app,{isAuthenticated:next,tenantContext:next});
  const ops = staffOperationsFor(app);
  const dispatch = jest.spyOn(ops,'execute');
  const fetch = jest.spyOn(globalThis,'fetch').mockImplementation(async()=> {throw Error('Forbidden network access');});
  memory.exec('begin');
  try {
    for (const { path } of operation.quoteReferenceLink.transports) {
      const handler = (app as any)._router.stack.find((l:any)=>l.route?.path === path && l.route.methods.post).route.stack.at(-1).handle;
      const req = { organizationId: 'org', user: {id:'user'}, orgRole:'employee', get:()=>undefined, body, params: path.includes(':id/') ? {id:'q'} : path.includes(':lineItemId') ? target : {quoteId:'q'} };
      const res = {status:jest.fn().mockReturnThis(),json:jest.fn()};
      await handler(req,res);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({success:true,data:expect.objectContaining({fileUrl:body.fileUrl,fileRecordId:null})}));
      expect(dispatch.mock.lastCall?.[0]).toBe(operation.quoteReferenceLink.id);
    }
    const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
    const gateway = createCleanCapabilityGateway({staffOperations:ops,vision:false});
    const result = await gateway.execute({toolName:'application.dispatch',arguments:{operation:operation.quoteReferenceLink.id,arguments:{...body,...target}},context:{scope:{organizationId:'org',userId:'user'},actor,permissions:['assistant.internal_staff'],conversationId:'c',correlationId:'turn',goal:'Record the reference',context:{route:'/'}} as any});
    expect(JSON.stringify(result)).toContain('external_link_only');
    expect(dispatch).toHaveBeenCalledTimes(3);
    expect(count()).toBe(3);
    memory.prepare('insert into quote_attachments(id,organization_id,quote_id,file_url,file_name) values(?,?,?,?,?)').run('existing','org','q',body.fileUrl,'old.pdf');
    const route=(path:string)=>(app as any)._router.stack.find((l:any)=>l.route?.path===path&&l.route.methods.get).route.stack.at(-1).handle;
    const req={organizationId:'org',orgRole:'employee',user:{id:'user'},params:{quoteId:'q',attachmentId:'existing'},query:{},get:()=>undefined};
    const res={json:jest.fn(),status:jest.fn().mockReturnThis(),redirect:jest.fn(),setHeader:jest.fn()};
    await route('/api/quotes/:quoteId/attachments/:attachmentId/download/proxy')(req,res);
    expect(res.redirect).toHaveBeenCalledWith(body.fileUrl);
    await route('/api/quotes/:quoteId/attachments')(req,res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({data:expect.arrayContaining([expect.objectContaining({id:'existing',sourceKind:'external_link_only',downloadUrl:body.fileUrl})])}));
    const documents=await ops.read('documents.quoteAttachments',actor,{quoteId:'q'});
    expect(documents).toContainEqual(expect.objectContaining({attachmentId:'existing',referenceUrl:body.fileUrl,authenticatedUrl:null}));
    await route('/api/quotes/:quoteId/attachments.zip')(req,res);
    expect(res.status).toHaveBeenCalledWith(404);
    expect(await ops.read('documents.quoteArtworkArchive',actor,{quoteId:'q'})).toMatchObject({authenticatedUrl:null,excluded:4});
    expect(fetch).not.toHaveBeenCalled();
  } finally { memory.exec('rollback'); fetch.mockRestore(); dispatch.mockRestore(); }
});

test('staff legacy /objects input reuses exactly one owned record; no canonical bytes created, no mismatch or ambiguous binding',async()=>{
  memory.exec('begin');
  try {
    memory.exec(`insert into file_records(id,organization_id,lifecycle_state,original_filename,mime_type,size_bytes) values('original','org','stored_hot','proof.pdf','application/pdf',10);
      insert into storage_provider_configs(id,organization_id,status) values('provider','org','validated');
      insert into storage_placements(id,file_record_id,provider_config_id,placement_role,placement_state,object_key) values('p','original','provider','canonical','active','stored/proof.pdf');`);
    const request={...body,fileUrl:'/objects/stored/proof.pdf'};
    const row=await operation.recordNativeQuoteLink(registry,actor,{quoteId:'q'},request,tx);
    expect(row).toMatchObject({fileRecordId:'original',fileName:'proof.pdf',sizeBytes:10});
    await expect(operation.recordNativeQuoteLink(registry,actor,{quoteId:'q'},{...request,fileSize:11},tx)).rejects.toMatchObject({status:409});
    memory.exec("insert into storage_placements(id,file_record_id,provider_config_id,placement_role,placement_state,object_key) values('dup','original','provider','canonical','active','stored/proof.pdf')");
    await expect(operation.recordNativeQuoteLink(registry,actor,{quoteId:'q'},request,tx)).rejects.toMatchObject({status:400});
    expect(count()).toBe(1); expect(memory.prepare('select count(*) n from file_records').get().n).toBe(1);
  } finally {memory.exec('rollback');}
});

test('ID dispatch checks current membership and a unique usable placement at both preview and execute',async()=>{
  const input={quoteId:'q',originalId:'original',fileName:'proof.pdf'}, op=operation.linkStoredQuoteOriginal.id;
  const deny=async(status:number)=>{await expect(registry.preview(op,actor,input,tx)).rejects.toMatchObject({status});await expect(registry.execute(op,actor,input,tx)).rejects.toMatchObject({status});expect(count()).toBe(0);};
  memory.exec('begin');
  try {
    memory.exec(`insert into file_records(id,organization_id,lifecycle_state,original_filename,mime_type,size_bytes) values('original','org','stored_hot','proof.pdf','application/pdf',7);
      insert into storage_provider_configs(id,organization_id,status) values('provider','org','configured');`);
    await deny(404);
    memory.exec("insert into storage_placements(id,file_record_id,provider_config_id,placement_role,placement_state,object_key) values('p','original','provider','canonical','superseded','test')");await deny(404);
    memory.exec("update storage_placements set placement_state='active';update storage_provider_configs set status='disabled'");await deny(404);
    memory.exec("update storage_provider_configs set status='configured',organization_id='other'");await deny(404);
    memory.exec("update storage_provider_configs set organization_id='org';update user_organizations set is_active=0");await deny(403);
    memory.exec("update user_organizations set is_active=1");const ready=await registry.preview(op,actor,input,tx);
    memory.exec("insert into storage_placements(id,file_record_id,provider_config_id,placement_role,placement_state,object_key) values('dup','original','provider','canonical','active','different')");await deny(404);
    memory.exec("delete from storage_placements where id='p'");expect((await registry.preview(op,actor,input,tx)).revision).not.toBe(ready.revision);
  } finally {memory.exec('rollback');}
});
