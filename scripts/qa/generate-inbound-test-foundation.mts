/** Synthetic, data-free prerequisite for the comment-only V2 baseline.
 * Never writes a migration ledger, modifies migration SQL, or connects to a DB.
 * The canonical runner subsequently executes EVERY journal entry.
 */
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import * as schema from '../../shared/schema.ts';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';

const folder = 'server/db/migrations_v2';
const fixture = process.argv[2] ?? 'inbound-pg-validation';
if (!['inbound-pg-validation', 'order-pg-validation', 'support-pg-validation', 'ink-pg-validation', 'material-pg-validation'].includes(fixture)) throw new Error('Invalid fixture directory');
const sql = readdirSync(folder).filter(file => file.endsWith('.sql'))
  .map(file => readFileSync(`${folder}/${file}`, 'utf8')).join('\n');
const snapshot = generateDrizzleJson(schema);
// Foundation contains only tables which predate the lineage. Stations retain
// the existing ORM varchar IDs; their migration-only default/link are supplied
// below. All other V2-created tables must be created by their actual migration.
const created = new Set([...sql.matchAll(/CREATE TABLE\s+(?:IF NOT EXISTS\s+)?(?:public\.)?"?(\w+)"?/gi)]
  .map(match => match[1]).filter(name => name !== 'stations'));
for (const [key, table] of Object.entries(snapshot.tables)) {
  if (created.has(table.name)) { delete snapshot.tables[key]; continue; }
  table.indexes = Object.fromEntries(Object.entries(table.indexes).filter(([, index]) => index.isUnique));
  table.checkConstraints = {};
  for (const statement of sql.split(';')) {
    const alter = statement.match(new RegExp(`ALTER TABLE(?:\\s+ONLY)?\\s+(?:public\\.)?"?${table.name}"?\\s+([\\s\\S]*)`, 'i'));
    if (!alter) continue;
    for (const match of alter[1].matchAll(/ADD COLUMN\s+(?!IF\b)"?(\w+)"?/gi)) delete table.columns[match[1]];
  }
  for (const [name, fk] of Object.entries(table.foreignKeys)) {
    if (created.has(fk.tableTo) || fk.columnsFrom.some(column => !table.columns[column])) delete table.foreignKeys[name];
  }
  for (const [name, constraint] of Object.entries(table.uniqueConstraints)) {
    if (constraint.columns.some(column => !table.columns[column])) delete table.uniqueConstraints[name];
  }
  for (const [name, index] of Object.entries(table.indexes)) {
    if (index.columns.some(column => !table.columns[column.expression])) delete table.indexes[name];
  }
}
for (const match of sql.matchAll(/^CREATE TYPE\s+(?:public\.)?"?(\w+)"?/gmi)) delete snapshot.enums[`public.${match[1]}`];
snapshot.tables['public.production_jobs'].columns.station_id = { name: 'station_id', type: 'varchar', primaryKey: false, notNull: false };
snapshot.tables['public.stations'].columns.id.default = 'gen_random_uuid()::text';
// 0247 introduces this composite FK target on the legacy Shipments table.
// Let the actual migration create it instead of precreating it in the foundation.
delete snapshot.tables['public.shipments'].indexes.shipments_org_identity_uidx;
// 0265 creates this index unconditionally for vendor documents.
delete snapshot.tables['public.purchase_orders'].indexes.purchase_orders_org_vendor_id_unique;
const statements = await generateMigration(generateDrizzleJson({}), snapshot);
// Unique indexes used by foreign keys must exist before ALTER TABLE ADD FK.
statements.sort((a, b) => Number(a.startsWith('ALTER TABLE')) - Number(b.startsWith('ALTER TABLE')));
// Legacy migration 0024 supplies this partial conflict target on existing installations.
const componentIndex=readFileSync('server/db/migrations/0024_order_line_item_components.sql','utf8').match(/CREATE UNIQUE INDEX IF NOT EXISTS order_line_item_components_pbv2_key_accepted_unique[^;]+;/)?.[0];
if(!componentIndex) throw new Error('Missing legacy component acceptance index');
statements.push(componentIndex);
writeFileSync(`node_modules/.cache/${fixture}/bootstrap.sql`, statements.join(';\n') +
  ";\nINSERT INTO organizations (id,name,slug) VALUES ('inbound-bootstrap-test','Synthetic migration fixture','inbound-bootstrap-test');");
console.log(`Generated synthetic foundation: ${Object.keys(snapshot.tables).length} tables, no customer data or migration ledger.`);
