import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import express from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import { getTableName } from 'drizzle-orm';
import { StaffOperationRegistry, staffOperationsFor } from '../operations';

// Run Drizzle's actual WHERE predicates against a private memory database. No
// sockets, provider credentials, uploads, filesystem fixtures or migrations.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const memory = new DatabaseSync(':memory:');
const dialect = new PgDialect();
const tx: any = {
  transaction: (work: (t: any) => Promise<any>) => work(tx),
  select: () => ({ from: (table: any) => ({ where: (condition: any) => ({ limit: () => {
    const { sql, params } = dialect.sqlToQuery(condition);
    const rows = memory.prepare(`select * from "${getTableName(table)}" where ${sql.replace(/\$\d+/g, '?')} limit 1`).all(...params);
    return Object.assign(Promise.resolve(rows), { for: () => Promise.resolve(rows) });
  } }) }) }),
  insert: (table: any) => ({ values: (row: any) => ({ returning: () => {
    expect(getTableName(table)).toBe('quote_attachments');
    memory.prepare('insert into saved(data) values(?)').run(JSON.stringify(row));
    return [{ ...row, id: 'new-link' }];
  } }) }),
};
jest.unstable_mockModule('../db', () => ({ db: tx, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false }));
const registry = new StaffOperationRegistry();
let operation: typeof import('../operations/quoteReferenceLink');
const actor = { organizationId: 'org', userId: 'user', organizationRole: 'employee', permissions: [] };
const target = { quoteId: 'q', lineItemId: 'line' };
const body = { fileUrl: 'https://print.example.invalid/proof.pdf', fileName: 'proof.pdf', mimeType: 'application/pdf', fileSize: 10 };
beforeAll(async () => {
  memory.exec(`create table quotes(id text, organization_id text, status text); insert into quotes values('q','org','draft'),('foreign','other','draft'),('locked','org','active');
    create table quote_line_items(id text,quote_id text); insert into quote_line_items values('line','q'),('elsewhere','foreign'); create table saved(data text);`);
  operation = await import('../operations/quoteReferenceLink'); registry.register(operation.quoteReferenceLink);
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
    await operation.recordNativeQuoteLink(registry, actor, target, body, tx);
    await registry.execute(operation.quoteReferenceLink.id, actor, input, tx);
    const [a,b] = memory.prepare('select data from saved').all();
    expect(a).toEqual(b); expect(JSON.parse(a.data)).toMatchObject({ ...body, fileRecordId: null, checksum: null, storageProvider: null, productionQuantity: 1 });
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
    expect(fetch).not.toHaveBeenCalled();
  } finally { memory.exec('rollback'); fetch.mockRestore(); dispatch.mockRestore(); }
});
