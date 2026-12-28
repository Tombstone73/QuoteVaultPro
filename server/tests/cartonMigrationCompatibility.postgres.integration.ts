import { afterAll, expect, test } from '@jest/globals';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { pool as applicationPool } from '../db';

const migrationsFolder = path.resolve('server/db/migrations_v2');
const fixtureUrl = new URL(process.env.TEST_DATABASE_URL ?? '');
if (fixtureUrl.hostname !== '127.0.0.1' || fixtureUrl.pathname !== '/printershero_inbound_test' ||
    fixtureUrl.username !== 'inbound_test_admin') {
  throw new Error('Carton migration replay requires the owned loopback PostgreSQL fixture.');
}
const freshDatabase = new Pool({ connectionString: fixtureUrl.href });
const journalFile = 'meta/_journal.json';
type Entry = { idx: number; tag: string; when: number };
const journal: { entries: Entry[] } = JSON.parse(readFileSync(path.join(migrationsFolder, journalFile), 'utf8'));
function entry(tag: string): Entry {
  const result = journal.entries.find(item => item.tag === tag);
  if (!result) throw new Error(`Missing migration ${tag}`);
  return result;
}

const original = entry('0302_carton_studio');
const creditLocks = entry('0304_customer_credit_summary_write_locks');
const bridge = entry('0305_carton_studio_release');
const auditedFrontier = entry('0306_inbound_sender_exception');
const migrationOptions = { migrationsSchema: 'public', migrationsTable: '__drizzle_migrations_v2' };
const tables = [
  'carton_design_links', 'carton_design_revisions', 'carton_designs',
  'carton_favorites', 'carton_material_profiles', 'carton_settings',
];

async function ledger(db: Pool) {
  return (await db.query('select id, hash, created_at from public.__drizzle_migrations_v2 order by id')).rows;
}

async function cartonObjects(db: Pool) {
  return (await db.query(`
    select c.oid::text, c.relname from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind='r' and c.relname=any($1::text[]) order by c.relname`, [tables])).rows;
}

async function cartonDefinitions(db: Pool) {
  const { rows } = await db.query(`
    with carton as (select oid, relname from pg_class where relnamespace='public'::regnamespace and relname=any($1::text[]))
    select relname, 'column' as kind, a.attnum::text || ':' || a.attname || ':' ||
      format_type(a.atttypid,a.atttypmod) || ':' || a.attnotnull || ':' || coalesce(pg_get_expr(d.adbin,d.adrelid),'') as definition
    from carton join pg_attribute a on a.attrelid=carton.oid
    left join pg_attrdef d on d.adrelid=a.attrelid and d.adnum=a.attnum
    where a.attnum>0 and not a.attisdropped
    union all
    select relname, 'constraint', c.conname || ':' || pg_get_constraintdef(c.oid) || ':' || c.convalidated
    from carton join pg_constraint c on c.conrelid=carton.oid
    union all
    select relname, 'index', pg_get_indexdef(i.indexrelid) || ':' || i.indisvalid
    from carton join pg_index i on i.indrelid=carton.oid
    union all
    select relname, 'trigger', pg_get_triggerdef(t.oid) || ':' || t.tgenabled::text || ':' || p.prosrc
    from carton join pg_trigger t on t.tgrelid=carton.oid join pg_proc p on p.oid=t.tgfoid
    where not t.tgisinternal
    order by 1, 2, 3`, [tables]);
  return rows;
}

async function saveDesign(db: Pool) {
  await db.query(`
    insert into users(id) values ('carton-migration-operator');
    insert into carton_designs(organization_id,id,number,created_by)
      values ('inbound-bootstrap-test','11111111-1111-4111-8111-111111111111',1,'carton-migration-operator');
    insert into carton_design_revisions(organization_id,design_id,revision,snapshot,thumbnail,modified_by)
      values ('inbound-bootstrap-test','11111111-1111-4111-8111-111111111111',1,'{"test":"saved revision"}','fixture','carton-migration-operator');
    insert into carton_favorites(organization_id,user_id,design_id)
      values ('inbound-bootstrap-test','carton-migration-operator','11111111-1111-4111-8111-111111111111');
  `);
}

async function savedDesign(db: Pool) {
  return (await db.query(`
    select to_jsonb(d) as design, to_jsonb(r) as revision, to_jsonb(f) as favorite
    from carton_designs d join carton_design_revisions r
      on (r.organization_id,r.design_id,r.revision)=(d.organization_id,d.id,d.revision)
    join carton_favorites f on (f.organization_id,f.design_id)=(d.organization_id,d.id)
    where d.organization_id='inbound-bootstrap-test'`)).rows;
}

async function saveStorefrontCart(db: Pool) {
  await db.query(`
    insert into users (id) values ('ordering-migration-buyer');
    insert into customers (id, organization_id, company_name) values ('ordering-migration-customer', 'inbound-bootstrap-test', 'Ordering migration fixture');
    insert into customer_portal_company_settings (organization_id, customer_id, state)
      values ('inbound-bootstrap-test', 'ordering-migration-customer', 'enabled');
    insert into customer_portal_access (id, organization_id, customer_id, user_id, email, status, access_role)
      values ('ordering-migration-access', 'inbound-bootstrap-test', 'ordering-migration-customer', 'ordering-migration-buyer', 'ordering-migration@example.invalid', 'ACTIVE', 'BUYER');
    insert into products (id, organization_id, name, description, storefront_visible, portal_orderable)
      values ('ordering-migration-product', 'inbound-bootstrap-test', 'Ordering migration product', 'Fixture', true, true);
    insert into portal_storefront_carts (id, organization_id, customer_id, access_id, lines, version)
      values ('ordering-migration-cart', 'inbound-bootstrap-test', 'ordering-migration-customer', 'ordering-migration-access',
        '[{"productId":"ordering-migration-product","quantity":2}]', 3);
  `);
}

async function savedStorefront(db: Pool) {
  return (await db.query(`
    select cart.lines, cart.version, cart.status, access.status as access_status, prefs.state, product.portal_orderable
    from portal_storefront_carts cart
    join customer_portal_access access on access.id=cart.access_id
    join customer_portal_company_settings prefs on (prefs.organization_id,prefs.customer_id)=(cart.organization_id,cart.customer_id)
    join products product on (product.organization_id,product.id)=(cart.organization_id,cart.lines->0->>'productId')
    where cart.id='ordering-migration-cart'`)).rows;
}

function expectedRecord(migration: Entry) {
  const hash = createHash('sha256')
    .update(readFileSync(path.join(migrationsFolder, `${migration.tag}.sql`))).digest('hex');
  return expect.objectContaining({ hash, created_at: String(migration.when) });
}

afterAll(async () => {
  await Promise.all([freshDatabase.end(), applicationPool.end()]);
});

test('fresh canonical install records 0302 and 0305 and establishes the Carton contract', async () => {
  expect(await ledger(freshDatabase)).toEqual(expect.arrayContaining([expectedRecord(original), expectedRecord(bridge)]));
  expect((await cartonObjects(freshDatabase)).map(row => row.relname)).toEqual(tables);
});

test.each([
  { name: 'development', hasOriginal: true },
  { name: 'production', hasOriginal: false },
])('reconciled migrations preserve the $name lineage and saved revisions', async ({ hasOriginal }) => {
  // setupInboundPostgres already verifies this loopback server's ownership marker.
  const url = new URL(fixtureUrl);
  const admin = new Pool({ connectionString: url.href });
  const name = `carton_lineage_test_${randomUUID().replaceAll('-', '')}`;
  url.pathname = `/${name}`;
  const db = new Pool({ connectionString: url.href });
  const fixture = path.join(process.cwd(), 'node_modules/.cache', process.env.PH_PG_FIXTURE_DIRECTORY ?? 'inbound-pg-validation');
  const priorFolder = mkdtempSync(path.join(fixture, 'carton-lineage-'));
  try {
    await admin.query(`create database ${name}`);
    await db.query(readFileSync(path.join(fixture, 'bootstrap.sql'), 'utf8'));
    cpSync(migrationsFolder, priorFolder, { recursive: true });
    const priorEntries = journal.entries.filter(item =>
      item.when <= auditedFrontier.when && (hasOriginal || item.idx !== original.idx));
    const applyPrior = async (entries: Entry[]) => {
      writeFileSync(path.join(priorFolder, journalFile), JSON.stringify({ ...journal, entries }));
      await migrate(drizzle(db), { ...migrationOptions, migrationsFolder: priorFolder });
    };
    await applyPrior(priorEntries.filter(item => item.when <= creditLocks.when));
    const preBridgeObjects = await cartonObjects(db);
    expect(preBridgeObjects).toHaveLength(hasOriginal ? tables.length : 0);
    if (hasOriginal) await saveDesign(db);
    const preBridgeDesign = hasOriginal ? await savedDesign(db) : null;

    await applyPrior(priorEntries);
    if (hasOriginal) {
      expect(await cartonObjects(db)).toEqual(preBridgeObjects);
      expect(await savedDesign(db)).toEqual(preBridgeDesign);
    } else {
      await saveDesign(db);
    }
    const before = await ledger(db);
    expect(before).toEqual(expect.arrayContaining([expectedRecord(bridge), expectedRecord(auditedFrontier)]));
    expect(before.filter(row => Number(row.created_at) === original.when)).toHaveLength(hasOriginal ? 1 : 0);
    const objects = await cartonObjects(db);
    const design = await savedDesign(db);
    expect(design).toHaveLength(1);
    await saveStorefrontCart(db);
    const storefront = await savedStorefront(db);
    expect(storefront).toHaveLength(1);

    await migrate(drizzle(db), { ...migrationOptions, migrationsFolder });
    const applied = journal.entries.filter(item => item.when > auditedFrontier.when);
    expect((await ledger(db)).slice(0, before.length)).toEqual(before);
    expect((await ledger(db)).slice(before.length)).toEqual(applied.map(expectedRecord));
    expect(await cartonObjects(db)).toEqual(objects);
    expect(await savedDesign(db)).toEqual(design);
    expect(await savedStorefront(db)).toEqual(storefront);
    expect((await db.query(`select o.portal_ordering_enabled as organization_enabled, s.portal_ordering_enabled as customer_enabled
      from organizations o join customer_portal_company_settings s on s.organization_id=o.id
      where s.customer_id='ordering-migration-customer'`)).rows).toEqual([{ organization_enabled: false, customer_enabled: false }]);
    expect(await cartonDefinitions(db)).toEqual(await cartonDefinitions(freshDatabase));
    await expect(db.query("update carton_design_revisions set thumbnail='changed'")).rejects.toThrow(
      'Carton revisions are immutable',
    );
  } finally {
    await db.end();
    try {
      await admin.query(`drop database if exists ${name}`);
    } finally {
      await admin.end();
      rmSync(priorFolder, { recursive: true, force: true });
    }
  }
}, 120_000);
