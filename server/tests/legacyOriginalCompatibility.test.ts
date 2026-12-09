import { afterAll, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import { drizzle } from 'drizzle-orm/pg-proxy';

// Execute the actual bound predicates in memory. No HTTP server, database
// connection, provider, or filesystem storage is used by this suite.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
const fixture = new DatabaseSync(':memory:');
const database = drizzle(async (sql, params) => {
  const bindings:unknown[]=[];
  const statement = fixture.prepare(sql.replace(/\$(\d+)/g, (_:string,i:string)=>{bindings.push(params[Number(i)-1]);return '?';}));
  statement.setReturnArrays(true);
  return {rows:statement.all(...bindings)};
});
jest.unstable_mockModule('../db',()=>({db:database}));
const originalSecret=process.env.SESSION_SECRET;
afterAll(()=>{fixture.close(); if(originalSecret===undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET=originalSecret;});

test('legacy lookup selects exactly one current tenant-owned canonical placement, not a provider read',async()=>{
  const {legacyOriginalLocation}=await import('../services/storage/legacyOriginalLocation');
  fixture.exec(`create table file_records (id text, organization_id text, lifecycle_state text);
    create table storage_provider_configs (id text, organization_id text, status text);
    create table storage_placements (file_record_id text, provider_config_id text, placement_role text, placement_state text, bucket text, object_key text);
    insert into file_records values ('a','tenant','stored_hot'),('b','other','stored_hot'),('old','tenant','deleted');
    insert into storage_provider_configs values ('p','tenant','validated'),('x','other','validated');
    insert into storage_placements values ('a','p','canonical','active','bucket','quote/a.pdf'),('a','p','canonical','inactive','bucket','stale'),('old','p','canonical','active','bucket','deleted'),('b','p','canonical','active','bucket','foreign-record'),('a','x','canonical','active','bucket','foreign-provider');`);
  const query={key:'quote/a.pdf',bucket:'bucket',providerConfigId:'p',filename:'ignored.pdf'};
  fixture.exec(`alter table storage_provider_configs add column updated_at text; alter table storage_placements add column id text;
    alter table storage_placements add column local_path_ref text; alter table storage_placements add column checksum text; alter table storage_placements add column size_bytes integer;`);
  expect(await legacyOriginalLocation('tenant',query)).toBe('/api/artwork/file-records/a/content?variant=original&download=1');
  expect(await legacyOriginalLocation('other',query)).toBeNull();
  for(const key of ['stale','deleted','foreign-record','foreign-provider','other/a.pdf','quote/A.pdf','../quote/a.pdf','https://example.test']) expect(await legacyOriginalLocation('tenant',{key})).toBeNull();
  for(const patch of [{bucket:'other'},{providerConfigId:'x'},{handle:'mixed'},{key:['quote/a.pdf']}]) expect(await legacyOriginalLocation('tenant',{...query,...patch})).toBeNull();
  fixture.exec("insert into storage_placements(file_record_id,provider_config_id,placement_role,placement_state,bucket,object_key) values ('a','p','canonical','active','bucket','quote/a.pdf')");
  expect(await legacyOriginalLocation('tenant',query)).toBeNull();
});

test('fresh signer instances interoperate with the same secret; owner changes and secret rotation fail closed',async()=>{
  process.env.SESSION_SECRET='offline-first-secret';
  const actor={userId:'user',organizationId:'tenant',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const asset={id:'a',fileRecordId:'f',fileName:'a.pdf',mimeType:'application/pdf'};
  const manifest={selection:{parentType:'quote',parentId:'q'},files:[{id:'a',fileRecordId:'f',filename:'a.pdf'}]};
  const first=await import('../operations/staffFileTransfers');
  const firstTicket=first.assetTicket(actor,asset,'download',100);
  const url=(first.selectedOriginals.projectForDispatch!(actor,manifest) as {authenticatedUrl:string}).authenticatedUrl;
  jest.resetModules();
    const second=await import('../operations/staffFileTransfers');
    expect(second.assetTicket).not.toBe(first.assetTicket);
    expect(second.assetTicket(actor,asset,'download',100)).toBe(firstTicket);
    const handle=url.split('/').pop()!;
    expect(second.decodeSelection(actor,handle).revision).toBe(second.transferDigest(manifest.files));
    expect(()=>second.decodeSelection({...actor,userId:'foreign'},handle)).toThrow();
    process.env.SESSION_SECRET='offline-rotated-secret';
    expect(()=>second.decodeSelection(actor,handle)).toThrow();
    expect(second.assetTicket(actor,asset,'download',100)).not.toBe(firstTicket);
    delete process.env.SESSION_SECRET;
    expect(()=>second.assetTicket(actor,asset,'download',100)).toThrow();
    expect(second.assetTransfer.input.safeParse({assetId:'a',variant:'download',key:'quote/a.pdf'}).success).toBe(false);
});
