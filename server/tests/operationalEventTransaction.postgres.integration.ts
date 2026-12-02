import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { Pool } from 'pg';
import {
  recordOperationalDependency, subscribeToOperationalEvents, withOperationalEventScope,
} from '../services/operationalDependencyEvents';

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
const table = `b4_event_probe_${randomUUID().replaceAll('-', '')}`;
const organizationId = randomUUID();

beforeAll(async () => {
  await pool.query(`CREATE TABLE ${table} (id uuid PRIMARY KEY, state text NOT NULL)`);
});
afterAll(async () => {
  await pool.query(`DROP TABLE IF EXISTS ${table}`);
  await pool.end();
});

test('actual PostgreSQL commit is visible when the consolidated dependency publishes', async () => {
  const seen: Array<{ dependencies: readonly string[]; state: string }> = [];
  let delivered!: () => void;
  const delivery = new Promise<void>(resolve => { delivered = resolve; });
  const stop = subscribeToOperationalEvents(async event => {
    if (event.organizationId !== organizationId) return;
    const row = await pool.query(`SELECT state FROM ${table} WHERE id = $1`, [event.entityIds[0]]);
    seen.push({ dependencies: event.dependencies, state: row.rows[0]?.state });
    delivered();
  });
  const id = randomUUID();
  try {
    await withOperationalEventScope(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO ${table} (id, state) VALUES ($1, $2)`, [id, 'open']);
        recordOperationalDependency({ organizationId, entityId: id, dependencies: ['orders.open'], origin: 'staff' });
        await withOperationalEventScope(async () => {
          await client.query(`UPDATE ${table} SET state = $1 WHERE id = $2`, ['production_complete', id]);
          recordOperationalDependency({ organizationId, entityId: id, dependencies: ['fulfillment.queue'], origin: 'staff' });
        });
        expect(seen).toHaveLength(0);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    });
    await delivery;
    expect(seen).toEqual([{ dependencies: ['fulfillment.queue', 'orders.open'], state: 'production_complete' }]);
  } finally { stop(); }
});

test('actual PostgreSQL rollback publishes no dependency', async () => {
  const seen: string[] = [];
  const stop = subscribeToOperationalEvents(event => {
    if (event.organizationId === organizationId) seen.push(event.id);
  });
  const id = randomUUID();
  try {
    await expect(withOperationalEventScope(async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`INSERT INTO ${table} (id, state) VALUES ($1, $2)`, [id, 'open']);
        recordOperationalDependency({ organizationId, entityId: id, dependencies: ['orders.open'], origin: 'staff' });
        throw new Error('reject transaction');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    })).rejects.toThrow('reject transaction');
    const row = await pool.query(`SELECT id FROM ${table} WHERE id = $1`, [id]);
    expect(row.rows).toHaveLength(0);
    expect(seen).toHaveLength(0);
  } finally { stop(); }
});
