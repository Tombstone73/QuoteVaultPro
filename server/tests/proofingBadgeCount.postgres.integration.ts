import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { Pool } from 'pg';

const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });

beforeAll(async () => {
  const identity = await pool.query('select current_database() as name, host(inet_server_addr()) as host');
  if (identity.rows[0]?.name !== 'cost_count_test' || !['127.0.0.1', '::1'].includes(identity.rows[0]?.host)) {
    throw new Error('Proofing count test database identity mismatch');
  }
  await pool.query(`
    create table orders (id varchar primary key, organization_id varchar not null, state varchar not null);
    create table order_line_items (id varchar primary key, order_id varchar not null, workflow_state varchar not null,
      requires_proof_approval boolean not null, approved_proof_version_id varchar);
    create table line_item_proof_versions (id varchar primary key, organization_id varchar not null,
      version_number integer not null, status varchar not null, created_at timestamptz not null);
    create table proof_version_line_items (proof_version_id varchar not null, line_item_id varchar not null);
    create table line_item_proof_approvals (proof_version_id varchar not null, organization_id varchar not null,
      decision varchar not null, responded_at timestamptz not null, created_at timestamptz not null);
  `);
  for (const [id, state, workflow, approved] of [
    ['none', 'open', 'needs_proof', null],
    ['draft', 'open', 'needs_proof', null],
    ['awaiting', 'open', 'needs_proof', null],
    ['latest-draft', 'open', 'needs_proof', null],
    ['latest-awaiting', 'open', 'needs_proof', null],
    ['revision', 'open', 'needs_proof', null],
    ['rejected', 'open', 'needs_proof', null],
    ['approved', 'open', 'needs_proof', 'approved-version'],
    ['bypass', 'open', 'no_production_required', null],
    ['closed', 'closed', 'needs_proof', null],
  ] as const) {
    await pool.query('insert into orders (id, organization_id, state) values ($1, $2, $3)', [`order-${id}`, 'tenant-a', state]);
    await pool.query(`insert into order_line_items (id, order_id, workflow_state, requires_proof_approval, approved_proof_version_id)
      values ($1, $2, $3, true, $4)`, [id, `order-${id}`, workflow, approved]);
  }
  await pool.query(`insert into orders (id, organization_id, state) values ('other-order', 'tenant-b', 'open')`);
  await pool.query(`insert into order_line_items (id, order_id, workflow_state, requires_proof_approval)
    values ('other-line', 'other-order', 'needs_proof', true)`);
  const version = async (id: string, line: string, number: number, status: string) => {
    await pool.query(`insert into line_item_proof_versions (id, organization_id, version_number, status, created_at)
      values ($1, 'tenant-a', $2, $3, '2026-01-01')`, [id, number, status]);
    await pool.query('insert into proof_version_line_items values ($1, $2)', [id, line]);
  };
  await version('draft-1', 'draft', 1, 'draft');
  await version('awaiting-1', 'awaiting', 1, 'awaiting_response');
  await version('latest-draft-old', 'latest-draft', 1, 'awaiting_response');
  await version('latest-draft-new', 'latest-draft', 2, 'draft');
  await version('latest-awaiting-old', 'latest-awaiting', 1, 'draft');
  await version('latest-awaiting-new', 'latest-awaiting', 2, 'awaiting_response');
  await version('revision-1', 'revision', 1, 'cancelled');
  await version('rejected-1', 'rejected', 1, 'cancelled');
  for (const [id, decision] of [['revision-1', 'revision_requested'], ['rejected-1', 'rejected']] as const) {
    await pool.query(`insert into line_item_proof_approvals values ($1, 'tenant-a', $2, '2026-01-02', '2026-01-02')`, [id, decision]);
  }
});

afterAll(async () => { await pool.end(); });

test('minimal SQL count matches proof queue status precedence and tenant scope', async () => {
  const { countProofingBadge } = await import('../services/proofingBadgeCount');
  // Awaiting Send (draft, latest-draft), Revision Requested (revision), and
  // No Active Proof (none) are the four actionable rows for tenant A.
  expect(await countProofingBadge('tenant-a')).toBe(4);
  expect(await countProofingBadge('tenant-b')).toBe(1);
  expect(await countProofingBadge('missing-tenant')).toBe(0);
});
