import { jest, expect, test } from '@jest/globals';
import type { Request } from 'express';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { StaffOperationRegistry } from '../operations';

const actor = { userId: 'staff', organizationId: 'tenant', organizationRole: 'owner', permissions: ['assistant.internal_staff'] };
const customer = { id: 'customer', organizationId: 'tenant', companyName: 'Example', email: null };
const predicates: unknown[][] = [];
let customerRow: typeof customer | null = customer;
let paymentAuthority = { isPlatformDeveloper:false, membershipActive:true, deleteState:'active', isArchived:false };
const query = { from: () => query, innerJoin: () => query, leftJoin: () => query,
  where: (sql: SQL) => { predicates.push(new PgDialect().sqlToQuery(sql).params); return query; },
  limit: () => customerRow ? [customerRow] : [], orderBy: () => [] };
jest.unstable_mockModule('../db', () => ({ db: { select: (columns?: Record<string,unknown>) => {
  if (!columns?.isPlatformDeveloper) return query;
  const authority = {from:()=>authority,innerJoin:()=>authority,where:()=>authority,limit:()=>[paymentAuthority]}; return authority;
} }, pool: {}, hasQuoteAttachmentPagesTable: () => false, hasPageCountStatusColumn: () => false, probeDatabaseSchema: jest.fn() }));
async function fixture() {
  const { buildStaffPortalPreviewSession } = await import('../services/staffPortalPreviewService');
  const { bindPreviewReads } = await import('../services/staffPreviewReadAuthority');
  const { mountPortalPreviewReads } = await import('../operations/portalPreviewReads');
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const preview = buildStaffPortalPreviewSession({ actorUserId: actor.userId, organizationId: actor.organizationId, customerId: customer.id, customerName: customer.companyName });
  const session = { staffPortalPreview: preview, passport:{user:actor.userId} }, stored = { ...session };
  const req = { user: { id: 'staff', role: 'employee' }, organizationId: 'tenant', sessionID: 'existing', session,
    sessionStore: { get: (sid: string, cb: Function) => cb(null, sid === 'existing' ? stored : null) } } as unknown as Request;
  const ops = new StaffOperationRegistry(); const browser = mountPortalPreviewReads(ops);
  const previewReads = bindPreviewReads(req)!;
  const context = { actor: { ...actor, previewReads }, permissions: actor.permissions, scope: { organizationId: 'tenant', userId: 'staff' } };
  const historyChecks: import('@shared/assistantOperatorEvidence').NativeHistoryCheck[] = [];
  const gateway = createCleanCapabilityGateway({ staffOperations: ops, vision: false, recordHistoryCheck: c => historyChecks.push(c) });
  const dispatch = (operation: string, args = {}) => gateway.execute({toolName: 'application.dispatch', arguments: {operation, arguments: args}, context: context as any});
  return { req, ops, browser, previewReads, preview, stored, dispatch, bindPreviewReads,historyChecks };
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
    expect((await ops.discover(candidate)).map(op=>op.id)).toEqual(['portal.preview.start_handoff']);
    await expect(ops.inspect('portal.preview.orders', candidate)).rejects.toMatchObject({status:404});
    await expect(ops.read('portal.preview.orders', candidate, {})).rejects.toMatchObject({status:404});
  }
  const catalog = await ops.discover({...actor,previewReads});
  expect(catalog.length).toBeGreaterThan(15);
  expect(catalog.every(op => op.kind === 'read')).toBe(true);
  for (const name of ['start','end','payment_intent','cart','approve_quote','update_profile']) expect(ops.kindOf(`portal.preview.${name}`)).toBeUndefined();
});

test('preview selects authenticated artifact handles; file delivery and the customer cart remain separate', async () => {
  const {ops,previewReads,dispatch,stored,preview} = await fixture();
  const bound = {...actor,previewReads};
  const catalog = (await ops.discover(bound)).map(op => op.id);
  for (const name of ['statement_pdf','invoice_pdf','invoice_file','order_file','quote_file','proof_file']) {
    expect(catalog).toContain(`portal.preview.${name}`);
    await expect(ops.inspect(`portal.preview.${name}`,actor)).rejects.toMatchObject({status:404});
  }
  const {getPortalStorefrontCart} = await import('../services/portalStorefrontCheckout.service');
  await expect(getPortalStorefrontCart(await previewReads.resolve(actor))).rejects.toThrow('Active customer portal access is required');
  expect(await dispatch('portal.preview.invoice_file',{id:'inv',fileId:'other'})).toMatchObject({status:'rejected'});
  expect(await dispatch('portal.preview.proof_file',{id:'foreign'})).toMatchObject({status:'rejected'});
  expect(predicates.at(-1)).toEqual(expect.arrayContaining(['tenant','customer','foreign']));
  const rows = jest.spyOn(query,'orderBy').mockReturnValue([{proofFileId:'attachment',proofFileUrl:'private/proof.pdf'}] as never);
  try {
    const {data,receipt} = await ops.readWithReceipt('portal.preview.proof_file',bound,{id:'proof'});
    expect(data).toEqual({browserOnly:true,customerId:'customer',href:'/api/portal/proofs/proof/file'});
    stored.staffPortalPreview = {...preview,customerId:'other'};
    await expect(ops.verifyReadReceipt('portal.preview.proof_file',bound,receipt)).rejects.toMatchObject({status:403});
  } finally { rows.mockRestore(); }
});

test('debug linkage uses the preview customer, original staff role and native nonproduction gate', async () => {
  const {ops,previewReads,req} = await fixture();
  const bound = {...actor,previewReads}, op = 'portal.diagnostics.customer_quotes';
  expect(await ops.inspect(op,bound)).toMatchObject({id:op});
  await expect(ops.read(op,bound,{customerId:'foreign'})).rejects.toMatchObject({status:400});
  const env = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    await expect(ops.inspect(op,bound)).rejects.toMatchObject({status:404});
  } finally { process.env.NODE_ENV = env; }
  Object.assign(req.user!,{role:'unsupported'});
  await expect(ops.inspect(op,bound)).rejects.toMatchObject({status:404});
});

test('history replay re-runs the read in the same preview only; another session, restart, target switch, expiry or changed projection is denied', async () => {
  const {ops,req,stored,preview,bindPreviewReads,previewReads,dispatch,historyChecks} = await fixture();
  const bound = {...actor,previewReads};
  const {receipt} = await ops.readWithReceipt('portal.preview.proofs',bound,{});
  expect(receipt?.projection.sealedPreview).toEqual(expect.any(String));
  const check = async (authority = bindPreviewReads(req)) => ops.verifyReadReceipt('portal.preview.proofs',{...actor,previewReads:authority},receipt);
  const { verifyNativeHistory } = await import('../services/assistant/nativeHistoryAuthority');
  await dispatch('portal.preview.proofs');
  expect(historyChecks).toEqual([{kind:'nativeRead',operation:'portal.preview.proofs',receipt:expect.any(Object)}]);
  const releaseHistory = () => verifyNativeHistory(historyChecks, {structuredCards:[]} as any, {...actor,previewReads:bindPreviewReads(req)}, 'conversation', ops);
  await expect(releaseHistory()).resolves.toBeUndefined();
  await expect(check()).resolves.toBeUndefined();
  const differentBrowser = bindPreviewReads({...req,sessionID:'another-session'} as Request);
  await expect(check(differentBrowser)).rejects.toMatchObject({status:403});
  await expect(ops.verifyReadReceipt('portal.preview.orders',bound,receipt)).rejects.toMatchObject({status:403});
  const changed = jest.spyOn(query,'orderBy').mockReturnValueOnce([{id:'new-proof'}] as never);
  try { await expect(check()).rejects.toMatchObject({status:403}); } finally { changed.mockRestore(); }
  for (const change of [{instanceId:'restarted'},{customerId:'other'},{expiresAt:new Date(0).toISOString()}]) {
    const switched = {...preview,...change}; req.session.staffPortalPreview = switched; stored.staffPortalPreview = switched;
    await expect(check()).rejects.toMatchObject({status:expect.any(Number)});
    await expect(check(previewReads)).rejects.toMatchObject({status:403});
    await expect(releaseHistory()).rejects.toThrow();
  }
});

test('lifecycle is navigation only; payment handoff and its history require fresh platform and membership flags', async () => {
  const {ops,previewReads,dispatch,stored,preview} = await fixture();
  const bound = {...actor,previewReads};
  expect(await ops.read('portal.preview.start_handoff',actor,{})).toMatchObject({browserOnly:true,href:'/customers'});
  expect(await dispatch('portal.preview.end_handoff')).toMatchObject({status:'succeeded',result:{data:{browserOnly:true,href:'/portal'}}});
  expect(stored.staffPortalPreview).toBe(preview);
  await expect(ops.read('portal.preview.payment_handoff',bound,{})).rejects.toMatchObject({status:404});
  try {
    paymentAuthority.isPlatformDeveloper = true;
    const {data,receipt} = await ops.readWithReceipt('portal.preview.payment_handoff',bound,{});
    expect(data).toMatchObject({browserOnly:true,href:'/portal/invoices'});
    await expect(ops.verifyReadReceipt('portal.preview.payment_handoff',bound,receipt)).resolves.toBeUndefined();
    for (const change of [{membershipActive:false},{deleteState:'pending'},{isArchived:true},{isPlatformDeveloper:false}]) {
      paymentAuthority = {membershipActive:true,deleteState:'active',isArchived:false,isPlatformDeveloper:true,...change};
      await expect(ops.verifyReadReceipt('portal.preview.payment_handoff',bound,receipt)).rejects.toMatchObject({status:404});
      expect(await dispatch('portal.preview.payment_handoff')).not.toMatchObject({status:'succeeded'});
    }
    paymentAuthority.isPlatformDeveloper = true;
    const {canExecuteStaffPortalPreviewPayment} = await import('../services/staffPortalPreviewService');
    const inFlight = await previewReads.resolve(actor);
    expect(await canExecuteStaffPortalPreviewPayment(inFlight)).toBe(true);
    stored.staffPortalPreview = {...preview,customerId:'switched'};
    expect(await canExecuteStaffPortalPreviewPayment(inFlight)).toBe(false);
    expect(await dispatch('portal.preview.payment_handoff')).not.toMatchObject({status:'succeeded'});
  } finally {paymentAuthority = {membershipActive:true,deleteState:'active',isArchived:false,isPlatformDeveloper:false};}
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

test('protected settlement is not a tenant grant; current login, developer privilege and exact preview are required', async () => {
  const {ops,previewReads,stored,preview,req,bindPreviewReads} = await fixture();
  const {registerPortalPreviewReconciliation} = await import('../operations/portalPreviewReconciliation');
  const {assertCustomerCheckoutAccess} = await import('../services/portalPaymentAvailability');
  registerPortalPreviewReconciliation(ops);
  const bound = {...actor,previewReads};
  for (const op of ['portal.preview.payment_confirm','portal.preview.grouped_confirm','portal.preview.grouped_recover','portal.preview.payment_validate','portal.preview.grouped_validate']) {
    const denied = () => expect(ops.preview(op,bound,{})).rejects.toMatchObject({status:404});
    try {
      await denied(); // Tenant owner without platform privilege.
      paymentAuthority.isPlatformDeveloper = true;
      expect(await ops.inspect(op,bound)).toMatchObject({kind:'protected'});
      await expect(ops.preview(op,bound,{authorized:true,card:'test'})).rejects.toMatchObject({status:400});
      await expect(assertCustomerCheckoutAccess(await previewReads.resolve(actor))).rejects.toMatchObject({statusCode:403});
      expect(bindPreviewReads({...req,sessionID:'another'} as Request)?.reviewBinding()).not.toBe(previewReads.reviewBinding());
      paymentAuthority.membershipActive = false;
      await denied(); paymentAuthority.membershipActive = true;
      stored.passport.user = 'different-login'; await denied(); stored.passport.user = actor.userId;
      for (const change of [{instanceId:'new-preview'}, {customerId:'other'}, {expiresAt:new Date(0).toISOString()}]) {
        stored.staffPortalPreview = {...preview,...change}; await denied();
      }
    } finally {
      stored.staffPortalPreview=preview; stored.passport.user=actor.userId;
      paymentAuthority.membershipActive=true; paymentAuthority.isPlatformDeveloper=false;
    }
  }
});
