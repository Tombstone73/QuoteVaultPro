import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import { createRequire } from 'node:module';
import { staffOperationsFor, type StaffOperationActor } from '../operations';

// Execute the actual parameterized SELECTs against isolated known-ID rows. No server or network DB.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite');
let db: InstanceType<typeof DatabaseSync>;
const query = jest.fn(async (sql: string, [org, user, role]: string[]) => ({ rows: db.prepare(sql).all({ $1: org, $2: user, $3: role }) }));
jest.unstable_mockModule('../db', () => ({ pool: { query } }));
const { registerDebugRoutes } = await import('../routes/debug.routes');
const originalEnv = process.env.NODE_ENV;
const id = 'organization.diagnostics.customer_linkage';
const actor: StaffOperationActor = { organizationId: 'A', userId: 'staff', organizationRole: 'owner', permissions: ['assistant.internal_staff', 'assistant.diagnostics.view'] };
const result = { credentialsIncluded: false, summary: { totalUsers: 2, totalCustomers: 3, usersWithLinkedCustomer: 1, usersNeedingLink: 1, quotesWithoutTenantCustomer: 1 } };
function mount() {
  const app = { get: jest.fn() };
  const guards = { isAuthenticated: jest.fn(), tenantContext: jest.fn() };
  registerDebugRoutes(app as any, guards as any);
  return { app, guards, ops: staffOperationsFor(app as any) };
}

beforeEach(() => {
  process.env.NODE_ENV = 'development';
  db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE organizations(id, delete_state, is_archived, status);
    CREATE TABLE user_organizations(organization_id, user_id, role, is_active);
    CREATE TABLE users(id, account_type, role, email);
    CREATE TABLE customers(id, organization_id, user_id, email);
    CREATE TABLE quotes(id, organization_id, customer_id);
    INSERT INTO organizations VALUES ('A','active',false,'active'),('B','active',false,'active');
    INSERT INTO users VALUES ('staff','INTERNAL_USER','employee','staff@test'),('local','INTERNAL_USER','employee','LOCAL@test'),('foreign','INTERNAL_USER','admin','foreign@test');
    INSERT INTO user_organizations VALUES ('A','staff','owner',true),('A','local','member',true),('B','foreign','owner',true),('A','foreign','owner',false);
    INSERT INTO customers VALUES ('local-linked','A','staff',null),('candidate','A',null,'local@test'),('bad-user-link','A','foreign',null),('foreign-customer','B','local',null);
    INSERT INTO quotes VALUES ('valid','A','local-linked'),('bad-customer-link','A','foreign-customer'),('foreign-quote','B',null);`);
});
afterEach(() => { db.close(); query.mockClear(); if (originalEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = originalEnv; });

test('authorized native dispatch counts only active local memberships and scoped customer and quote references', async () => {
  const { ops } = mount();
  expect((await ops.discover(actor)).map(op => op.id)).toEqual([id]);
  expect((await ops.readWithReceipt(id, actor, {})).data).toEqual(result);
  db.exec("UPDATE customers SET organization_id='B' WHERE id='candidate'");
  expect(await ops.read(id, actor, {})).toMatchObject({ summary: { usersNeedingLink: 0, totalCustomers: 2 } });
  for (const args of [{ customerId: 'foreign-customer' }, { quoteId: 'foreign-quote' }, { userId: 'foreign' }, { organizationId: 'B' }]) {
    await expect(ops.readWithReceipt(id, actor, args)).rejects.toMatchObject({ status: 400 });
  }
});

test.each([
  "UPDATE users SET account_type='PORTAL_CUSTOMER' WHERE id='staff'",
  "UPDATE users SET role='customer' WHERE id='staff'",
  "UPDATE user_organizations SET role='member' WHERE user_id='staff'",
  "UPDATE user_organizations SET role='admin' WHERE user_id='staff'",
  "UPDATE user_organizations SET is_active=false WHERE user_id='staff'",
  "DELETE FROM user_organizations WHERE user_id='staff'",
  "UPDATE organizations SET status='suspended' WHERE id='A'",
  "UPDATE organizations SET is_archived=true WHERE id='A'",
  "UPDATE organizations SET delete_state='pending_delete' WHERE id='A'",
])('discovery and direct dispatch recheck DB authority: %s', async change => {
  db.exec(change);
  const { ops } = mount();
  expect(await ops.discover(actor)).toEqual([]);
  await expect(ops.readWithReceipt(id, actor, {})).rejects.toMatchObject({ status: 404 });
});

test('overclaimed org, inactive foreign member and missing grants cannot dispatch', async () => {
  const { ops } = mount();
  for (const denied of [{ ...actor, organizationId: 'B' }, { ...actor, userId: 'foreign' }, { ...actor, permissions: ['assistant.internal_staff'] }]) {
    await expect(ops.readWithReceipt(id, denied, {})).rejects.toMatchObject({ status: 404 });
  }
});

test('mounted handler and registry share the result, and both remain development only', async () => {
  const { app, guards, ops } = mount();
  const [path, auth, tenant, handler] = app.get.mock.calls[0] as any[];
  expect([path, auth, tenant]).toEqual(['/api/debug/user-customer-linkage', guards.isAuthenticated, guards.tenantContext]);
  const res = { json: jest.fn(), status: jest.fn().mockReturnThis(), set: jest.fn().mockReturnThis() };
  const req = { organizationId: 'A', orgRole: 'owner', user: { id: 'staff' }, get: () => '', query: {} };
  await handler(req, res);
  expect(res.json).toHaveBeenCalledWith(result);
  process.env.NODE_ENV = 'production';
  const production = mount();
  expect(production.app.get).not.toHaveBeenCalled();
  expect(production.ops.coverage()).toEqual([]);
  expect(await ops.discover(actor)).toEqual([]);
  await expect(ops.readWithReceipt(id, actor, {})).rejects.toMatchObject({ status: 404 });
  await handler(req, res);
  expect(res.status).toHaveBeenCalledWith(404);
});
