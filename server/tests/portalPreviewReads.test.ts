import { jest, expect, test } from '@jest/globals';
import type { Request } from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { StaffOperationRegistry } from '../operations';

const actor = { userId: 'staff', organizationId: 'tenant', organizationRole: 'owner', permissions: ['assistant.internal_staff'] };
const customer = { id: 'customer', organizationId: 'tenant', companyName: 'Example', email: null };
const predicates: unknown[][] = [];
let customerRow: typeof customer | null = customer;
const query = { from: () => query, innerJoin: () => query, leftJoin: () => query,
  where: (sql: SQL) => { predicates.push(new PgDialect().sqlToQuery(sql).params); return query; },
  limit: () => customerRow ? [customerRow] : [], orderBy: () => [] };
jest.unstable_mockModule('../db', () => ({ db: { select: () => query }, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false, probeDatabaseSchema: jest.fn() }));
async function fixture() {
  const { buildStaffPortalPreviewSession } = await import('../services/staffPortalPreviewService');
  const { bindPreviewReads } = await import('../services/staffPreviewReadAuthority');
  const { mountPortalPreviewReads } = await import('../operations/portalPreviewReads');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const preview = buildStaffPortalPreviewSession({ actorUserId: actor.userId, organizationId: actor.organizationId, customerId: customer.id, customerName: customer.companyName });
  const session = { staffPortalPreview: preview }, stored = { ...session };
  const req = { user: { id: 'staff', role: 'employee' }, organizationId: 'tenant', sessionID: 'existing', session,
    sessionStore: { get: (sid: string, cb: Function) => cb(null, sid === 'existing' ? stored : null) } } as unknown as Request;
  const ops = new StaffOperationRegistry(); const browser = mountPortalPreviewReads(ops);
  const previewReads = bindPreviewReads(req)!;
  const context = { actor: { ...actor, previewReads }, permissions: actor.permissions, scope: { organizationId: 'tenant', userId: 'staff' } };
  const gateway = createCleanCapabilityGateway({ staffOperations: ops, vision: false });
  const dispatch = (operation: string, args = {}) => gateway.execute({toolName: 'application.dispatch', arguments: {operation, arguments: args}, context: context as any});
  return { req, ops, browser, previewReads, preview, stored, dispatch, bindPreviewReads };
}

test('ordinary dispatcher uses the same preview projection and tenant/customer predicates as the browser', async () => {
  const { browser, dispatch, req, previewReads } = await fixture();
  const bound = await previewReads.resolve(actor);
  expect(predicates.at(-1)).toEqual(expect.arrayContaining(['tenant','customer','staff','active']));
  expect(bound.user).toBe(req.user);
  expect(bound.portalAccess).toBeNull();
  expect(await browser.listPortalProofs(bound)).toEqual([]);
  const expected = predicates.at(-1);
  expect(expected).toEqual(expect.arrayContaining(['tenant','customer']));
  expect(await dispatch('portal.preview.proofs')).toMatchObject({ status: 'succeeded', result: {data: []} });
  expect(predicates.at(-1)).toEqual(expected);
  expect(await dispatch('portal.preview.proof', {id:'foreign-proof'})).toMatchObject({status:'rejected'});
  expect(predicates.at(-1)).toEqual(expect.arrayContaining(['tenant','customer','foreign-proof']));
  expect(await dispatch('portal.preview.proofs',{customerId:'other'})).toMatchObject({status:'rejected'});
});

test('role alone cannot discover, inspect or dispatch a projection; a preview exposes reads only', async () => {
  const { ops, previewReads } = await fixture();
  for (const candidate of [actor, {...actor, previewReads, userId:'other'}, {...actor, previewReads, organizationId:'other'}]) {
    expect(await ops.discover(candidate)).toEqual([]);
    await expect(ops.inspect('portal.preview.orders', candidate)).rejects.toMatchObject({status:404});
    await expect(ops.read('portal.preview.orders', candidate, {})).rejects.toMatchObject({status:404});
  }
  const catalog = await ops.discover({...actor,previewReads});
  expect(catalog.length).toBeGreaterThan(15);
  expect(catalog.every(op => op.kind === 'read')).toBe(true);
  for (const name of ['start','end','payment_intent','payment_configuration','order_file','cart','approve_quote','update_profile']) expect(ops.kindOf(`portal.preview.${name}`)).toBeUndefined();
});

test('missing, expired, replaced, impersonated and wrong-actor sessions fail closed before projection', async () => {
  const { req, stored, preview, dispatch, bindPreviewReads } = await fixture();
  for (const override of [{session:{}}, {user:{id:'staff',role:'customer'}}, {user:{id:'different'}}, {organizationId:'other'},
    {session:{staffPortalPreview:{...preview,expiresAt:new Date(0).toISOString()}}}, {session:{staffPortalPreview:preview,developerPortalImpersonation:{}}}]) {
    expect(bindPreviewReads({...req,...override} as Request)).toBeUndefined();
  }
  for (const wrong of [undefined, {...preview, actorUserId:'other'}, {...preview,customerId:'other'}, {...preview,organizationId:'other'}, {...preview,startedAt:'replacement'}, {...preview,expiresAt:'invalid'}]) {
    Object.assign(stored,{staffPortalPreview:wrong});
    const before = predicates.length;
    expect(await dispatch('portal.preview.orders')).toMatchObject({status:'permission_denied'});
    expect(predicates.length).toBe(before);
  }
  stored.staffPortalPreview = preview;
  try { customerRow = null; expect(await dispatch('portal.preview.orders')).toMatchObject({status:'permission_denied'}); }
  finally { customerRow = customer; }
});
