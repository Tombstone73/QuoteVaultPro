import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import express, { type Request, type RequestHandler } from 'express';
import http from 'supertest';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import * as schema from '@shared/schema';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { createPbv2BannerProductTreeJson } from '@shared/pbv2/starterTree';
import { COROPLAST_FLUTE_KEY, COROPLAST_PRINT_MODE_KEY, withBlankCoroplastPricing } from '@shared/blankCoroplast';
import { PORTAL_ARTWORK_DEFAULT_MAX_BYTES } from '@shared/portalArtworkUpload';
import { hashArtworkFile, writeSyntheticArtworkPdf, writeSyntheticArtworkTiff } from './helpers/portalArtworkFixtures';

// Database evidence is opt-in. The guard rejects shared/production targets;
// ordinary unit-test runs without TEST_DATABASE_URL skip this suite.
const testUrl = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
const databaseTest = testUrl ? test : test.skip;
const url = testUrl ?? 'postgresql://localhost:1/storefront_unconfigured_test';
const target = new URL(url);
if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) {
  throw new Error('Storefront transaction tests require loopback PostgreSQL.');
}
const pool = new Pool({ connectionString: url });
const db = drizzle({ client: pool, schema });
jest.unstable_mockModule('../db', () => ({
  db, pool,
  hasPageCountStatusColumn: () => true,
  hasQuoteAttachmentPagesTable: () => true,
  probeDatabaseSchema: async () => {},
}));

let checkout: typeof import('../services/portalStorefrontCheckout.service');
let storefront: typeof import('../services/portalStorefront.service');
let orderingOperations: import('../operations').StaffOperationRegistry;
const organizationId = randomUUID();
const customerId = randomUUID();
const userId = randomUUID();
const accessId = randomUUID();
const productId = randomUUID();
const treeId = randomUUID();
let customer: Record<string, unknown>;
let submittedOrderId: string;
let submittedKey: string;
let submittedToken: string;
const createdUserIds = [userId];
const operator = { organizationId, userId, organizationRole: 'admin', permissions: [] };

function validSelections() {
  const selections: Record<string, string | number | boolean> = {};
  const tree = createPbv2BannerProductTreeJson();
  for (let pass = 0; pass < 4; pass++) {
    const projected = storefront.projectStorefrontOptions(tree as never, selections);
    let added = false;
    for (const option of projected.options) {
      if (!option.required || option.key in selections) continue;
      const choice = option.choices[0];
      if (choice) { selections[option.key] = choice.value; added = true; }
    }
    if (!added) break;
  }
  return selections;
}

function request(body: Record<string, unknown> = {}, actor: {
  accessId?: string; userId?: string; role?: string; staffPreview?: boolean;
} = {}) {
  const actorAccessId = actor.accessId ?? accessId;
  const actorUserId = actor.userId ?? userId;
  return { organizationId, portalCustomerId: customerId, portalCustomer: customer,
    portalAccess: { id: actorAccessId, userId: actorUserId, organizationId, customerId, contactId: null,
      status: 'ACTIVE', accessRole: actor.role ?? 'BUYER' },
    ...(actor.staffPreview ? { staffPortalPreview: { actorUserId } } : {}),
    user: { id: actorUserId }, body, query: {}, headers: {}, ip: '127.0.0.1', get: (_name: string) => undefined } as unknown as Request;
}

async function additionalAccess(role: 'BUYER' | 'COMPANY_ADMIN' | 'VIEWER' | 'BILLING' = 'BUYER') {
  const nextUserId = randomUUID();
  const nextAccessId = randomUUID();
  createdUserIds.push(nextUserId);
  await pool.query('insert into users (id) values ($1)', [nextUserId]);
  await pool.query(`insert into customer_portal_access
    (id, organization_id, customer_id, user_id, email, status, access_role)
    values ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
  [nextAccessId, organizationId, customerId, nextUserId, `${nextUserId}@example.invalid`, role]);
  return (body: Record<string, unknown> = {}) => request(body, {
    accessId: nextAccessId, userId: nextUserId, role,
  });
}

async function saveTestOrderDetails(makeRequest: (body?: Record<string, unknown>) => Request) {
  const cart = await checkout.getPortalStorefrontCart(makeRequest());
  await checkout.updatePortalStorefrontOrderDetails(makeRequest({
    cartId: cart.id, version: cart.version, lineTitles: {},
    orderDetails: { label: 'Synthetic storefront job', poNumber: null, requestedDate: null },
  }));
}

async function prepareOneLineCart(makeRequest: (body?: Record<string, unknown>) => Request) {
  await checkout.addPortalStorefrontCartLine(makeRequest({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }));
  await saveTestOrderDetails(makeRequest);
  return checkout.reviewPortalStorefrontCart(makeRequest());
}

async function orderCounts() {
  const result = await pool.query(`select
    (select count(*)::int from orders where organization_id = $1) as orders,
    (select count(*)::int from invoices where organization_id = $1) as invoices,
    (select count(*)::int from portal_follow_up_items where organization_id = $1
      and event_type = 'ORDER_SUBMITTED') as intake`, [organizationId]);
  return result.rows[0] as { orders: number; invoices: number; intake: number };
}

function setOrdering(target: 'organization' | 'customer', enabled: boolean, tx?: import('../operations').StaffOperationTransaction) {
  const input = { enabled, expectedEnabled: !enabled, ...(target === 'customer' ? { customerId } : {}) };
  const apply = (runner: import('../operations').StaffOperationTransaction) =>
    orderingOperations.execute(`portal.set_${target}_ordering`, operator, input, runner);
  return tx ? apply(tx) : db.transaction(apply);
}

async function expectWaitFor(blockerPid: number) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const { rows } = await pool.query("select exists(select 1 from pg_stat_activity where datname = current_database() and $1::int = any(pg_blocking_pids(pid))) as blocked", [blockerPid]);
    if (rows[0].blocked) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('Expected a transaction to wait on the ordering permission lock.');
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => { resolve = fulfill; reject = fail; });
  return { promise, resolve, reject };
}

beforeAll(async () => {
  checkout = await import('../services/portalStorefrontCheckout.service');
  storefront = await import('../services/portalStorefront.service');
  const { StaffOperationRegistry } = await import('../operations');
  const { registerCustomerPortalOperations } = await import('../operations/customerPortal');
  orderingOperations = new StaffOperationRegistry();
  registerCustomerPortalOperations(orderingOperations);
  const identity = await pool.query(`select current_database() as name, host(inet_server_addr()) as host,
    to_regclass('public.portal_storefront_carts')::text as carts,
    to_regclass('public.portal_storefront_cart_files')::text as files`);
  expect(identity.rows[0]).toMatchObject({
    name: target.pathname.slice(1), host: '127.0.0.1',
    carts: 'portal_storefront_carts', files: 'portal_storefront_cart_files',
  });
  // Fresh schema projection lacks this migration-only canonical numbering key.
  await pool.query(`create unique index if not exists global_variables_org_name_unique_idx
    on public.global_variables (organization_id, name)`);
  await pool.query(`insert into organizations (id, name, slug, default_tax_rate, tax_enabled)
    values ($1, 'Storefront PostgreSQL QA', $2, '0.0700', true)`,
  [organizationId, `storefront-test-${organizationId}`]);
  await pool.query(`insert into stations (organization_id, key, name, sort, active) values
    ($1, 'design', 'Synthetic Design', 10, true), ($1, 'prepress', 'Synthetic Prepress', 20, true),
    ($1, 'roll', 'Synthetic Roll', 30, true)`, [organizationId]);
  await pool.query(`insert into users (id) values ($1)`, [userId]);
  await pool.query(`insert into customers (id, organization_id, company_name, email, credit_limit, credit_limit_configured_at)
    values ($1, $2, 'Synthetic buyer', 'buyer@example.invalid', 100000, now())`, [customerId, organizationId]);
  customer = (await db.select().from(schema.customers).where(eq(schema.customers.id, customerId)))[0]!;
  await pool.query(`insert into customer_portal_access
    (id, organization_id, customer_id, user_id, email, status, access_role)
    values ($1, $2, $3, $4, 'buyer@example.invalid', 'ACTIVE', 'BUYER')`,
  [accessId, organizationId, customerId, userId]);
  await pool.query(`insert into company_settings (organization_id, company_name, physical_address)
    values ($1, 'Synthetic shop', $2::jsonb)`, [organizationId, JSON.stringify({
      line1: '100 Test Lane', city: 'Indianapolis', state: 'IN', postalCode: '46201', country: 'US',
    })]);
  await pool.query(`insert into products
    (id, organization_id, name, description, is_active, storefront_visible, portal_orderable, is_taxable)
    values ($1, $2, 'Synthetic banner', 'Disposable product', true, true, true, true)`,
  [productId, organizationId]);
  const tree = createPbv2BannerProductTreeJson();
  await pool.query(`insert into pbv2_tree_versions
    (id, organization_id, product_id, status, schema_version, tree_json)
    values ($1, $2, $3, 'ACTIVE', 2, $4::jsonb)`,
  [treeId, organizationId, productId, JSON.stringify(tree)]);
  await pool.query(`update products set pbv2_active_tree_version_id = $1 where id = $2`, [treeId, productId]);
  await setOrdering('organization', true);
  await setOrdering('customer', true);
});

afterAll(async () => {
  try {
    await pool.query(`delete from storage_placements p using file_records f where p.file_record_id = f.id and f.organization_id = $1`, [organizationId]);
    await pool.query('delete from organizations where id = $1', [organizationId]);
    await pool.query('delete from users where id = any($1::varchar[])', [createdUserIds]);
  }
  finally { await pool.end(); }
});

databaseTest('storefront service rejects portal mutations without active scoped access before writes', async () => {
  const otherOrganizationId = randomUUID();
  const req = { organizationId: otherOrganizationId, portalCustomerId: randomUUID(), portalCustomer: {
    id: randomUUID(), organizationId: otherOrganizationId,
  }, user: { id: randomUUID() }, body: {} };
  await expect(checkout.submitPortalStorefrontCart(req as never)).rejects.toMatchObject({ statusCode: 403 });
});

databaseTest('organization and customer permission independently gate checkout', async () => {
  const portal = await import('../services/portal.service');
  const input = { productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18, selections: validSelections() };
  await setOrdering('organization', false);
  try {
    expect(await portal.getPortalSession(request())).toMatchObject({ permissions: { canPlaceOrders: false, canRespondToQuotes: true, canPayInvoices: true, canRespondToProofs: true, canUploadFiles: true, canViewOrders: true } });
    await expect(checkout.addPortalStorefrontCartLine(request(input))).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('paused') });
  } finally { await setOrdering('organization', true); }
  await setOrdering('customer', false);
  try {
    await expect(checkout.addPortalStorefrontCartLine(request(input))).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('not enabled for your company') });
  } finally { await setOrdering('customer', true); }
  expect(await portal.getPortalSession(request())).toMatchObject({ permissions: { canPlaceOrders: true } });
  expect(await checkout.getPortalStorefrontCart(request())).toMatchObject({ id: null, canOrder: true });
  const [other] = await db.insert(schema.customers).values({ organizationId, companyName: 'Non-participating company' }).returning();
  const otherUser = randomUUID();
  createdUserIds.push(otherUser);
  await db.insert(schema.users).values({ id: otherUser });
  const [otherAccess] = await db.insert(schema.customerPortalAccess).values({ organizationId, customerId: other.id,
    userId: otherUser, email: `${otherUser}@example.invalid`, status: 'ACTIVE', accessRole: 'BUYER' }).returning();
  const otherRequest = Object.assign(request(input), {
    portalCustomerId: other.id, portalCustomer: other, portalAccess: otherAccess, user: { id: otherUser },
  });
  await expect(checkout.addPortalStorefrontCartLine(otherRequest)).rejects.toMatchObject({ statusCode: 403, message: expect.stringContaining('not enabled for your company') });
  for (const role of ['BILLING', 'VIEWER'] as const) {
    const contact = await additionalAccess(role);
    await expect(checkout.addPortalStorefrontCartLine(contact(input))).rejects.toMatchObject({ statusCode: 403 });
  }
  const companyAdmin = await additionalAccess('COMPANY_ADMIN');
  expect(await checkout.getPortalStorefrontCart(companyAdmin())).toMatchObject({ canOrder: true });
  const original = request(input);
  await pool.query("update customer_portal_access set status = 'SUSPENDED' where id = $1", [accessId]);
  try {
    await expect(checkout.addPortalStorefrontCartLine(original)).rejects.toMatchObject({ statusCode: 403 });
  } finally { await pool.query("update customer_portal_access set status = 'ACTIVE' where id = $1", [accessId]); }
});

databaseTest.each(['organization', 'customer'] as const)('%s permission changes after review preserve the cart and block all writes', async (target) => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const cart = await checkout.getPortalStorefrontCart(buyer());
  const line = cart.lines[0];
  const before = await orderCounts();
  await setOrdering(target, false);
  try {
    await expect(checkout.addPortalStorefrontCartLine(buyer())).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.updatePortalStorefrontCartLine(buyer(), line.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.removePortalStorefrontCartLine(buyer(), line.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.uploadPortalStorefrontCartFile(buyer(), line.id)).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.removePortalStorefrontCartFile(buyer(), randomUUID())).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(await orderCounts()).toEqual(before);
    expect(await checkout.getPortalStorefrontCart(buyer())).toMatchObject({ id: cart.id, version: cart.version, lines: cart.lines, canOrder: false });
    const portal = await import('../services/portal.service');
    expect((await storefront.listPortalStorefrontProducts(buyer())).items).toEqual(expect.arrayContaining([expect.objectContaining({ id: productId })]));
    expect(await storefront.pricePortalStorefrontConfiguration(buyer(), productId, line)).toMatchObject({ priceAvailable: true });
    expect(await portal.listPortalOrders(buyer())).toBeInstanceOf(Array);
    expect(await portal.listPortalInvoices(buyer())).toBeInstanceOf(Array);
    expect(await portal.listPortalProofs(buyer())).toBeInstanceOf(Array);
  } finally { await setOrdering(target, true); }
  expect(await checkout.getPortalStorefrontCart(buyer())).toMatchObject({ id: cart.id, version: cart.version, canOrder: true });
});

databaseTest.each(['organization', 'customer'] as const)('submission waits for an in-flight %s permission change', async (target) => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  const entered = deferred<number>();
  const finish = deferred<void>();
  const change = db.transaction(async tx => {
    await setOrdering(target, false, tx);
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    entered.resolve(rows[0].pid);
    await finish.promise;
  });
  void change.catch(entered.reject);
  try {
    const pid = await entered.promise;
    const submission = checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() }));
    const denied = expect(submission).rejects.toMatchObject({ statusCode: 403 });
    void denied.catch(() => {});
    try { await expectWaitFor(pid); } finally { finish.resolve(); }
    await denied;
    expect(await orderCounts()).toEqual(before);
  } finally {
    finish.resolve();
    try { await change; } finally { await setOrdering(target, true); }
  }
});

databaseTest('submission serializes with a later administrative revocation and retries cannot reopen the cart', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  const entered = deferred<number>();
  const finish = deferred<void>();
  const { canonicalOrderOperations } = await import('../services/orders/canonicalOrderOperations');
  const original = canonicalOrderOperations.createInTransaction.bind(canonicalOrderOperations);
  const spy = jest.spyOn(canonicalOrderOperations, 'createInTransaction').mockImplementationOnce(async (tx, input) => {
    const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    entered.resolve(rows[0].pid);
    await finish.promise;
    return original(tx, input);
  });
  const payload = { reviewToken: review.reviewToken, submissionKey: randomUUID() };
  const submission = checkout.submitPortalStorefrontCart(buyer(payload));
  void submission.catch(entered.reject);
  let revocation: Promise<unknown> | undefined;
  try {
    const pid = await entered.promise;
    revocation = setOrdering('customer', false);
    void revocation.catch(() => {});
    try { await expectWaitFor(pid); } finally { finish.resolve(); }
    expect(await submission).toMatchObject({ status: 'placed' });
    await revocation;
    await expect(checkout.submitPortalStorefrontCart(buyer(payload))).rejects.toMatchObject({ statusCode: 403 });
    expect(await orderCounts()).toEqual({ orders: before.orders + 1, invoices: before.invoices + 1, intake: before.intake + 1 });
  } finally {
    finish.resolve();
    await Promise.allSettled([submission, revocation]);
    spy.mockRestore();
    await setOrdering('customer', true);
  }
});

databaseTest('canonical two-line checkout persists exactly one Order, linked Invoice, and staff intake', async () => {
  const detail = await storefront.getPortalStorefrontProduct(request(), productId);
  expect(detail?.orderable).toBe(true);
  const selections = validSelections();
  const cart = await checkout.addPortalStorefrontCartLine(request({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18, selections,
  }));
  expect(cart.lines).toHaveLength(1);
  await checkout.addPortalStorefrontCartLine(request({
    productId, treeVersionId: treeId, quantity: 2, widthIn: 36, heightIn: 24, selections,
  }));
  const readback = await checkout.getPortalStorefrontCart(request());
  expect(readback.lines).toHaveLength(2);
  expect(readback.lines.map(line => line.quantity)).toEqual([1, 2]);
  for (let index = 0; index < readback.lines.length; index++) {
    const line = readback.lines[index];
    const fileRecordId = randomUUID();
    await pool.query(`insert into file_records
      (id, organization_id, original_filename, mime_type, size_bytes)
      values ($1, $2, $3, 'image/png', 128)`,
    [fileRecordId, organizationId, `checkout-${index + 1}.png`]);
    await pool.query(`insert into portal_storefront_cart_files
      (organization_id, cart_id, line_id, file_record_id, original_filename, mime_type, size_bytes)
      values ($1, $2, $3, $4, $5, 'image/png', 128)`,
    [organizationId, readback.id, line.id, fileRecordId, `checkout-${index + 1}.png`]);
  }
  await pool.query(`update portal_storefront_carts set version = version + 1 where id = $1`, [readback.id]);
  await saveTestOrderDetails(request);
  const review = await checkout.reviewPortalStorefrontCart(request());
  expect(review).toMatchObject({ fulfillmentMethod: 'pickup', currency: 'USD' });
  expect(review.subtotalCents).toBeGreaterThan(0);
  expect(review.taxCents).toBeGreaterThan(0);
  submittedToken = review.reviewToken;
  submittedKey = randomUUID();
  const placed = await checkout.submitPortalStorefrontCart(request({
    reviewToken: submittedToken, submissionKey: submittedKey,
  }));
  expect(placed.status).toBe('placed');
  if (placed.status !== 'placed' || !placed.orderId) throw new Error('Expected a persisted storefront Order');
  submittedOrderId = placed.orderId;
  const result = await pool.query(`select o.id, o.subtotal as order_subtotal, o.tax_amount, o.total, o.shipping_method,
      i.id as invoice_id, i.subtotal_cents, i.tax_cents, i.total_cents,
      i.amount_paid, i.balance_due, i.customer_released_at, i.last_sent_at,
      c.status as cart_status, c.order_id as cart_order_id,
      (select count(*)::int from order_line_items where order_id = o.id) as line_count
    from orders o join invoices i on i.order_id = o.id
    join portal_storefront_carts c on c.order_id = o.id
    where o.id = $1 and o.organization_id = $2`, [submittedOrderId, organizationId]);
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({
    shipping_method: 'pickup',
    total_cents: review.totalCents, customer_released_at: null, last_sent_at: null,
    cart_status: 'submitted', cart_order_id: submittedOrderId, line_count: 2,
  });
  expect(Math.round(Number(result.rows[0].total) * 100)).toBe(review.totalCents);
  expect(Math.round(Number(result.rows[0].order_subtotal) * 100)).toBe(review.subtotalCents);
  expect(Math.round(Number(result.rows[0].tax_amount) * 100)).toBe(review.taxCents);
  expect(result.rows[0].subtotal_cents).toBe(review.subtotalCents);
  expect(result.rows[0].tax_cents).toBe(review.taxCents);
  expect(Number(result.rows[0].amount_paid)).toBe(0);
  expect(Math.round(Number(result.rows[0].balance_due) * 100)).toBe(review.totalCents);
  const savedLines = await pool.query(`select quantity, width, height, pbv2_tree_version_id,
      total_price, option_selections_json from order_line_items where order_id = $1 order by sort_order`,
  [submittedOrderId]);
  expect(savedLines.rows.map(row => row.quantity)).toEqual([1, 2]);
  expect(savedLines.rows.map(row => Number(row.width))).toEqual([24, 36]);
  expect(savedLines.rows.map(row => Number(row.height))).toEqual([18, 24]);
  expect(savedLines.rows.every(row => row.pbv2_tree_version_id === treeId)).toBe(true);
  expect(savedLines.rows.every(row => Number(row.total_price) > 0)).toBe(true);
  expect(savedLines.rows.every(row => row.option_selections_json != null)).toBe(true);
  const payments = await pool.query(`select count(*)::int as n from payments where invoice_id = $1`,
  [result.rows[0].invoice_id]);
  expect(payments.rows[0].n).toBe(0);
  const attachments = await pool.query(`select a.file_record_id, a.order_line_item_id,
      a.customer_upload_review_status, a.original_filename, f.line_id as cart_line_id,
      f.order_attachment_id
    from portal_storefront_cart_files f join order_attachments a on a.id = f.order_attachment_id
    where f.cart_id = $1 order by a.original_filename`, [readback.id]);
  expect(attachments.rows).toHaveLength(2);
  expect(attachments.rows.map(row => row.customer_upload_review_status)).toEqual(['pending_review', 'pending_review']);
  expect(new Set(attachments.rows.map(row => row.order_line_item_id)).size).toBe(2);
  const { reviewCustomerUpload } = await import('../services/customerUploadReview.service');
  const reviewInput = { organizationId, entityType: 'order', entityId: placed.orderId, attachmentId: attachments.rows[0].order_attachment_id,
    actorUserId: userId, actorUserName: 'Synthetic reviewer', status: 'accepted' } as const;
  await expect(reviewCustomerUpload({ ...reviewInput, organizationId: randomUUID() })).rejects.toMatchObject({ statusCode: 404 });
  expect(await reviewCustomerUpload(reviewInput)).toMatchObject({ orderLineItemId: attachments.rows[0].order_line_item_id,
    fileRecordId: attachments.rows[0].file_record_id, customerUploadReviewStatus: 'accepted', role: 'reference', isPrimary: false });
  await expect(reviewCustomerUpload(reviewInput)).rejects.toMatchObject({ statusCode: 409 });
  const [artworkReviewAudit] = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, reviewInput.attachmentId));
  expect(artworkReviewAudit).toMatchObject({ organizationId, actionType: 'customer_upload.reviewed', newValues: { reviewStatus: 'accepted', workflowStateChanged: false } });
  const intake = await pool.query(`select count(*)::int as n from portal_follow_up_items
    where organization_id = $1 and related_order_id = $2 and event_type = 'ORDER_SUBMITTED'`,
  [organizationId, submittedOrderId]);
  expect(intake.rows[0].n).toBe(1);
  const production = await pool.query(`select count(*)::int as n from production_jobs
    where order_id = $1`, [submittedOrderId]);
  expect(production.rows[0].n).toBe(0);
  const counts = await orderCounts();
  for (const retry of await Promise.all([
    checkout.submitPortalStorefrontCart(request({ reviewToken: submittedToken, submissionKey: submittedKey })),
    checkout.submitPortalStorefrontCart(request({ reviewToken: submittedToken, submissionKey: submittedKey })),
  ])) {
    expect(retry).toMatchObject({ status: 'placed', orderId: submittedOrderId,
      totalCents: review.totalCents });
  }
  expect(await orderCounts()).toEqual(counts);
});

databaseTest('blank Coroplast checkout persists its priced mode, flute, totals, and deferred Flatbed instructions without artwork', async () => {
  const buyer = await additionalAccess();
  const blankProductId = randomUUID();
  const blankTreeId = randomUUID();
  const { makeCoroplastGoldenTree } = await import('../services/pricing/tests/fixtures/pbv2GoldenPricing.fixtures');
  const baseTree = makeCoroplastGoldenTree();
  (baseTree.nodes.rate as { input: Record<string, unknown> }).input.valueType = 'ENUM';
  baseTree.rootNodeIds.push('thickness');
  (baseTree.nodes as Record<string, unknown>).thickness = { id: 'thickness', kind: 'question', label: 'Thickness',
    input: { type: 'select', valueType: 'ENUM', selectionKey: 'thickness', required: true },
    choices: [{ value: '4mm', label: '4mm', pricingImpact: [{ mode: 'addCents', cents: 700 }] },
      { value: '10mm', label: '10mm', pricingImpact: [{ mode: 'addCents', cents: 1200 }] }] };
  const blankTree = withBlankCoroplastPricing(baseTree as never, {
    unit: 'per_square_foot', minimumChargeCents: 0,
    optionRates: { selectionKey: 'thickness', choices: [{ value: '4mm', rateCents: 75 }, { value: '10mm', rateCents: 125 }] },
  });
  await pool.query(`insert into products
    (id, organization_id, name, description, is_active, storefront_visible, portal_orderable, is_taxable, requires_proof_approval, artwork_policy)
    values ($1, $2, '4mm and 10mm Coroplast checkout QA', 'Disposable blank Product', true, true, true, true, true, 'required')`,
  [blankProductId, organizationId]);
  await pool.query(`insert into pbv2_tree_versions
    (id, organization_id, product_id, status, schema_version, tree_json)
    values ($1, $2, $3, 'ACTIVE', 2, $4::jsonb)`,
  [blankTreeId, organizationId, blankProductId, JSON.stringify(blankTree)]);
  await pool.query('update products set pbv2_active_tree_version_id = $1 where id = $2', [blankTreeId, blankProductId]);

  const modeKey = storefront.projectStorefrontOptions(blankTree).options.find((option) => option.label === 'Print Mode')?.key;
  const fluteKey = storefront.projectStorefrontOptions(blankTree, { [COROPLAST_PRINT_MODE_KEY]: 'unprinted' })
    .options.find((option) => option.label === 'Flute Direction')?.key;
  expect(modeKey).toBeDefined();
  expect(fluteKey).toBeDefined();
  const thicknessKey = storefront.projectStorefrontOptions(blankTree, { [COROPLAST_PRINT_MODE_KEY]: 'unprinted' })
    .options.find((option) => option.label === 'Thickness')?.key;
  expect(thicknessKey).toBeDefined();
  const selections = { [modeKey!]: 'unprinted', [fluteKey!]: 'vertical' };
  await checkout.addPortalStorefrontCartLine(buyer({
    productId: blankProductId, treeVersionId: blankTreeId, quantity: 1, widthIn: 12, heightIn: 12,
    selections: { ...selections, [thicknessKey!]: '4mm' },
  }));
  await checkout.addPortalStorefrontCartLine(buyer({
    productId: blankProductId, treeVersionId: blankTreeId, quantity: 10, widthIn: 24, heightIn: 18,
    selections: { ...selections, [thicknessKey!]: '10mm' },
  }));
  const review = await prepareOneLineCart(buyer);
  await db.update(schema.customers).set({ alwaysRequireProof: true }).where(eq(schema.customers.id, customerId));
  const placed = await checkout.submitPortalStorefrontCart(buyer({
    reviewToken: review.reviewToken, submissionKey: randomUUID(),
  })).finally(() => db.update(schema.customers).set({ alwaysRequireProof: false }).where(eq(schema.customers.id, customerId)));
  expect(placed.status).toBe('placed');
  if (placed.status !== 'placed') throw new Error('Blank checkout was not placed');
  const persisted = await pool.query(`select l.product_id, l.option_selections_json, l.pbv2_snapshot_json, l.requires_prepress,
      l.requires_proof_approval, l.production_notes, l.total_price, i.total_cents,
      (select count(*)::int from production_jobs where order_id = $1) as jobs,
      (select count(*)::int from portal_follow_up_items where related_order_id = $1 and event_type = 'ORDER_SUBMITTED') as intake
    from order_line_items l join invoices i on i.order_id = l.order_id
    where l.order_id = $1 order by l.total_price`, [placed.orderId]);
  expect(persisted.rows).toHaveLength(3);
  expect(persisted.rows.find(line => line.product_id === productId)).toMatchObject({ requires_proof_approval: true });
  const blankLines = persisted.rows.filter(line => line.product_id === blankProductId);
  expect(blankLines.map(line => Math.round(Number(line.total_price) * 100))).toEqual([75, 3750]);
  blankLines.forEach((line, index) => {
    expect(line.option_selections_json).toMatchObject({ [COROPLAST_PRINT_MODE_KEY]: 'unprinted', [COROPLAST_FLUTE_KEY]: 'vertical', thickness: index ? '10mm' : '4mm' });
    expect(line.pbv2_snapshot_json.selections[COROPLAST_PRINT_MODE_KEY].value).toBe('unprinted');
    expect(line.pbv2_snapshot_json.treeJson.meta.blankCoroplastPricing.optionRates.choices).toEqual([{ value: '4mm', rateCents: 75 }, { value: '10mm', rateCents: 125 }]);
    expect(line).toMatchObject({ requires_prepress: false, requires_proof_approval: false, jobs: 0, intake: 1 });
    expect(line.production_notes).toMatch(/Unprinted Coroplast.*do not print/i);
    expect(line.total_cents).toBe(review.totalCents);
  });
});

databaseTest('printed storefront and native staff Orders share proof precedence and the physical release gate', async () => {
  const app = express();
  app.use(express.json());
  const staffId = randomUUID();
  createdUserIds.push(staffId);
  await db.insert(schema.users).values({ id: staffId, accountType: 'INTERNAL_USER', role: 'admin' });
  await db.insert(schema.userOrganizations).values({ organizationId, userId: staffId, role: 'admin' });
  const authenticate: RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId, orgRole: req.get('x-fixture-role') ?? 'admin',
      user: { id: staffId, accountType: 'INTERNAL_USER' } });
    next();
  };
  const { registerOrderRoutes } = await import('../routes/orders.routes');
  await registerOrderRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate,
    isAdmin: authenticate, isAdminOrOwner: authenticate });
  const { scheduleOrderLineItemsForProduction } = await import('../services/productionScheduling');
  const { routeLineItemToProduction } = await import('../services/productionRoutingService');
  const { resolveLineItemProofReleaseGate } = await import('../services/proofGateService');
  const { createLineItemProofVersion, recordProofResponse } = await import('../services/proofingService');
  const { approvePortalProof } = await import('../services/portal.service');
  const [productType] = await db.insert(schema.productTypes).values({ organizationId, name: 'Wide Roll',
    defaultStationKey: 'roll', requiresPrepressOverride: false }).returning();
  const readLine = async (orderId: string) => {
    const lines = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, orderId));
    expect(lines).toHaveLength(1);
    return lines[0];
  };
  const jobs = (lineId: string) => db.select().from(schema.productionJobs).where(eq(schema.productionJobs.lineItemId, lineId));
  const [originalOrganization] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, organizationId));
  const [originalCustomer] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
  try {
    await db.update(schema.customers).set({ creditLimit: '1000', creditLimitConfiguredAt: new Date() }).where(eq(schema.customers.id, customerId));
    for (const scenario of [
      { policy: 'automatic', product: false, customer: false, lock: false, expected: false },
      { policy: 'automatic', product: true, customer: false, lock: false, expected: true },
      { policy: 'manual_requested_only', product: true, customer: false, lock: true, expected: false },
      { policy: 'manual_requested_only', product: false, customer: true, lock: true, expected: true },
    ] as const) {
      await db.update(schema.organizations).set({ settings: { preferences: { proofing: {
        policy: scenario.policy, proofApprovalLockEnabled: scenario.lock,
      } } } }).where(eq(schema.organizations.id, organizationId));
      await db.update(schema.products).set({ productTypeId: productType.id, requiresProofApproval: scenario.product })
        .where(eq(schema.products.id, productId));
      await db.update(schema.customers).set({ alwaysRequireProof: scenario.customer }).where(eq(schema.customers.id, customerId));
      const buyer = await additionalAccess();
      const review = await prepareOneLineCart(buyer);
      const placed = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() }));
      if (placed.status !== 'placed') throw new Error('Expected a storefront Order');
      const storefrontLine = await readLine(placed.orderId);
      const staffResponse = await http(app).post('/api/orders').send({ label: 'Synthetic proof comparison', customerId,
        status: 'new', shippingMethod: 'pickup', routeAfterSave: 'save_only',
        lineItems: [{ productId, productType: 'Wide Roll', description: 'Synthetic printed banner', width: 24, height: 18, quantity: 1,
          unitPrice: Number(storefrontLine.unitPrice), totalPrice: Number(storefrontLine.totalPrice), requiresPrepress: false,
          pbv2TreeVersionId: treeId, pbv2SnapshotJson: storefrontLine.pbv2SnapshotJson }],
      });
      expect(staffResponse.body).toMatchObject({ success: true });
      const staffLine = await readLine(staffResponse.body.data.order.id);
      expect([storefrontLine, staffLine].map(line => line.requiresProofApproval)).toEqual([scenario.expected, scenario.expected]);
      if (!scenario.customer) continue;

      const proofPolicyPath = `/api/orders/${placed.orderId}/proof-policy`;
      const override = { policy: 'bypass', reason: 'Synthetic authorized exception' };
      const gateScope = { organizationId, lineItemId: storefrontLine.id };
      await http(app).patch(proofPolicyPath).set('x-fixture-role', 'employee').send(override).expect(404);
      expect(await resolveLineItemProofReleaseGate(db, gateScope)).toMatchObject({ allowed: false, bypassed: false });
      await http(app).patch(proofPolicyPath).send(override).expect(200);
      expect(await resolveLineItemProofReleaseGate(db, gateScope)).toMatchObject({ allowed: true, bypassed: true, approved: false });
      const audit = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.entityId, placed.orderId));
      expect(audit).toContainEqual(expect.objectContaining({ organizationId, userId: staffId,
        newValues: expect.objectContaining({ proofApprovalPolicyOverride: 'bypass', proofApprovalOverrideReason: override.reason }) }));
      await http(app).patch(proofPolicyPath).send({ policy: 'inherit_default' }).expect(200);

      for (const line of [staffLine, storefrontLine]) {
        const target = { organizationId, orderId: line.orderId, lineItemId: line.id, actorUserId: staffId };
        expect(await jobs(line.id)).toHaveLength(0);
        await expect(routeLineItemToProduction({ ...target, stationKey: 'roll', stepKey: 'queued', trigger: 'intake' }))
          .rejects.toMatchObject({ code: 'PROOF_APPROVAL_REQUIRED' });
        await expect(routeLineItemToProduction({ ...target, organizationId: randomUUID(), stationKey: 'roll', stepKey: 'queued', trigger: 'intake' }))
          .rejects.toMatchObject({ statusCode: 404 });
        const intake = await scheduleOrderLineItemsForProduction({ ...target, lineItemIds: [line.id] });
        expect(intake.success).toBe(true);
        expect(await readLine(line.orderId)).toMatchObject({ workflowState: 'awaiting_proof_approval', approvedProofVersionId: null });
        expect((await jobs(line.id)).filter(job => job.stationKey === 'roll')).toHaveLength(0);

        // Seed an issued synthetic PDF artifact; the deployed acceptance exercises upload and issue.
        const [attachment] = await db.insert(schema.orderAttachments).values({ orderId: line.orderId, orderLineItemId: line.id,
          role: 'proof', fileName: 'synthetic-proof.pdf', fileUrl: '/objects/synthetic-proof.pdf', mimeType: 'application/pdf' }).returning();
        const version = await db.transaction(tx => createLineItemProofVersion(tx, { ...target, proofFileId: attachment.id, createdByUserId: staffId }));
        await db.update(schema.lineItemProofVersions).set({ status: 'awaiting_response', sentAt: new Date() })
          .where(eq(schema.lineItemProofVersions.id, version.id));
        if (line.id === storefrontLine.id) {
          const viewer = await additionalAccess('VIEWER');
          await expect(approvePortalProof(viewer(), version.id)).rejects.toMatchObject({ statusCode: 403 });
          await setOrdering('customer', false);
          try {
            expect(await approvePortalProof(buyer(), version.id)).toMatchObject({ proof: { id: version.id, status: 'approved' } });
          } finally { await setOrdering('customer', true); }
        } else {
          await db.transaction(tx => recordProofResponse(tx, { organizationId, proofVersionId: version.id, actorUserId: staffId, decision: 'approved' }));
        }
        expect(await resolveLineItemProofReleaseGate(db, target)).toMatchObject({ allowed: true, approved: true, bypassed: false });
        expect(await readLine(line.orderId)).toMatchObject({ approvedProofVersionId: version.id, workflowState: 'ready_for_production' });
        expect((await jobs(line.id)).filter(job => job.stationKey === 'roll' && job.status === 'queued')).toHaveLength(1);
      }
    }
  } finally {
    await db.update(schema.organizations).set({ settings: originalOrganization.settings }).where(eq(schema.organizations.id, organizationId));
    await db.update(schema.products).set({ productTypeId: null, requiresProofApproval: false }).where(eq(schema.products.id, productId));
    await db.update(schema.customers).set({ alwaysRequireProof: false, creditLimit: originalCustomer.creditLimit,
      creditLimitConfiguredAt: originalCustomer.creditLimitConfiguredAt }).where(eq(schema.customers.id, customerId));
  }
});

databaseTest('production artwork resumes, links exactly once, and survives native checkout and Order review', async () => {
  const artwork = await import('../services/portalArtworkUploads');
  const sessions = await import('../services/chunkedUploads');
  const portal = await import('../services/portal.service');
  const { reviewCustomerUpload } = await import('../services/customerUploadReview.service');
  const { createLineItemProofVersionFromExistingAttachment } = await import('../services/proofingService');
  const { storageApplicationService } = await import('../services/storage/StorageApplicationService');
  const buyer = await additionalAccess();
  const otherBuyer = await additionalAccess();
  const viewer = await additionalAccess('VIEWER');
  const cache = await realpath('node_modules/.cache');
  const root = await mkdtemp(path.join(cache, 'portal-artwork-'));
  const storageRoot = process.env.FILE_STORAGE_ROOT;
  const stagingRoot = process.env.FILE_UPLOAD_TEMP_ROOT;
  const portalLimit = process.env.PORTAL_ARTWORK_MAX_BYTES;
  process.env.FILE_STORAGE_ROOT = path.join(root, 'originals');
  process.env.FILE_UPLOAD_TEMP_ROOT = path.join(root, 'staging');
  delete process.env.PORTAL_ARTWORK_MAX_BYTES;
  const makeRequest = (identity: typeof buyer, kind: 'cart' | 'order', targetId: string,
    body: Record<string, unknown> = {}, uploadId?: string) => Object.assign(identity(body), { params: { kind, targetId, uploadId } });

  async function sendChunk(req: Request, chunkIndex: number, source: NodeJS.ReadableStream, size: number) {
    return artwork.putPortalArtworkChunk(Object.assign(source, req, {
      params: { ...req.params, chunkIndex: String(chunkIndex) }, is: () => 'application/octet-stream',
      get: (name: string) => name === 'content-length' ? String(size) : undefined,
    }) as unknown as Request);
  }

  async function transfer(req: Request, filePath: string, size: number, session: { chunkSizeBytes: number; totalChunks: number }, startAt = 0) {
    for (let index = startAt; index < session.totalChunks; index++) {
      const start = index * session.chunkSizeBytes;
      const end = Math.min(size, start + session.chunkSizeBytes);
      await sendChunk(req, index, createReadStream(filePath, { start, end: end - 1 }), end - start);
    }
  }

  try {
    await db.update(schema.products).set({ artworkPolicy: 'required', requiresProofApproval: true }).where(eq(schema.products.id, productId));
    const cart = await checkout.addPortalStorefrontCartLine(buyer({ productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18, selections: validSelections() }));
    await saveTestOrderDetails(buyer);
    const lineId = cart.lines[0].id;
    const pdfPath = path.join(root, 'original.pdf');
    const tiffPath = path.join(root, 'original.tiff');
    await writeSyntheticArtworkPdf(pdfPath, PORTAL_ARTWORK_DEFAULT_MAX_BYTES - 4096);
    await writeSyntheticArtworkTiff(tiffPath, 8192, 8192);
    const pdfBytes = (await stat(pdfPath)).size;
    const tiffBytes = (await stat(tiffPath)).size;
    expect(pdfBytes).toBeGreaterThan(500_000_000);
    expect(tiffBytes).toBeGreaterThan(64_000_000);
    const pdf = { fileName: 'original.pdf', mimeType: 'application/pdf', sizeBytes: pdfBytes };
    await expect(artwork.startPortalArtworkUpload(makeRequest(viewer, 'cart', lineId, pdf))).rejects.toMatchObject({ statusCode: 403 });
    await expect(artwork.startPortalArtworkUpload(makeRequest(otherBuyer, 'cart', lineId, pdf))).rejects.toMatchObject({ statusCode: 404 });
    await expect(artwork.startPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, { ...pdf, sizeBytes: PORTAL_ARTWORK_DEFAULT_MAX_BYTES + 1 })))
      .rejects.toMatchObject({ statusCode: 413 });
    const provider = jest.spyOn(storageApplicationService, 'preflightCanonicalUpload');
    const supabase = { storageTarget: 'supabase' as const, maxCloudBytes: Number.MAX_SAFE_INTEGER, method: 'PUT' as const };
    try {
      provider.mockResolvedValueOnce(supabase);
      await expect(artwork.startPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, pdf)))
        .rejects.toMatchObject({ statusCode: 413, message: expect.stringContaining('52,428,800') });
      process.env.PORTAL_ARTWORK_MAX_BYTES = String(PORTAL_ARTWORK_DEFAULT_MAX_BYTES);
      provider.mockResolvedValueOnce(supabase);
      const approved = await artwork.startPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, pdf));
      expect(approved.maxUploadBytes).toBe(PORTAL_ARTWORK_DEFAULT_MAX_BYTES);
      await artwork.cancelPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, {}, approved.uploadId));
      provider.mockResolvedValueOnce({ ...supabase, maxUploadBytes: 50 * 1024 * 1024 });
      await expect(artwork.startPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, pdf))).rejects.toMatchObject({ statusCode: 413 });
    } finally {
      delete process.env.PORTAL_ARTWORK_MAX_BYTES;
      provider.mockRestore();
    }
    const upload = await artwork.startPortalArtworkUpload(makeRequest(buyer, 'cart', lineId, pdf));
    const scoped = makeRequest(buyer, 'cart', lineId, {}, upload.uploadId);
    await expect(sessions.loadOwnedUpload(upload.uploadId, organizationId, portal.getPortalScope(scoped).userId)).rejects.toMatchObject({ statusCode: 404 });
    await expect(artwork.getPortalArtworkUpload(makeRequest(buyer, 'cart', randomUUID(), {}, upload.uploadId))).rejects.toMatchObject({ statusCode: 404 });
    const crossOrg = makeRequest(buyer, 'cart', lineId, {}, upload.uploadId);
    crossOrg.organizationId = randomUUID();
    await expect(artwork.getPortalArtworkUpload(crossOrg)).rejects.toMatchObject({ statusCode: 403 });
    await expect(sendChunk(scoped, 0, Readable.from([Buffer.from('interrupted')]), upload.chunkSizeBytes)).rejects.toMatchObject({ statusCode: 400 });
    expect(await artwork.getPortalArtworkUpload(scoped)).toMatchObject({ receivedChunks: [] });
    for (let retry = 0; retry < 2; retry++) await sendChunk(scoped, 0, createReadStream(pdfPath, { end: upload.chunkSizeBytes - 1 }), upload.chunkSizeBytes);
    expect(await artwork.getPortalArtworkUpload(scoped)).toMatchObject({ receivedChunks: [0] });
    await expect(artwork.finishPortalArtworkUpload(scoped)).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('incomplete') });
    await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('requires artwork') });
    await transfer(scoped, pdfPath, pdfBytes, upload, 1);
    const staged = await artwork.finishPortalArtworkUpload(scoped);
    expect(staged).toMatchObject({ id: upload.uploadId, lineId, fileName: 'original.pdf' });
    expect(await artwork.finishPortalArtworkUpload(scoped)).toEqual(staged);
    expect((await checkout.getPortalStorefrontCart(buyer())).files).toHaveLength(1);

    const review = await checkout.reviewPortalStorefrontCart(buyer());
    const placed = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() }));
    if (placed.status !== 'placed' || !placed.orderId) throw new Error('Expected one native Order');
    const orderId = placed.orderId;
    const [line] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, orderId));
    expect(line.requiresProofApproval).toBe(true);
    const [pdfAttachment] = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.orderId, orderId));
    expect(pdfAttachment).toMatchObject({ orderLineItemId: line.id, sizeBytes: pdfBytes, originalFilename: 'original.pdf', customerUploadReviewStatus: 'pending_review' });
    const pdfDownload = await portal.getPortalOrderFileDownload(buyer(), orderId, pdfAttachment.id);
    expect(pdfDownload).toMatchObject({ handle: { kind: 'local_path' }, sizeBytes: pdfBytes });
    expect(await hashArtworkFile(pdfDownload!.handle!.value)).toBe(await hashArtworkFile(pdfPath));
    await expect(portal.getPortalOrderFileDownload(crossOrg, orderId, pdfAttachment.id)).rejects.toMatchObject({ statusCode: 403 });

    const tiff = { fileName: 'original.tiff', sizeBytes: tiffBytes, note: 'Second original' };
    await expect(artwork.startPortalArtworkUpload(makeRequest(buyer, 'order', orderId, { ...tiff, orderLineId: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 404 });
    await setOrdering('organization', false);
    try {
      const orderUpload = await artwork.startPortalArtworkUpload(makeRequest(buyer, 'order', orderId, { ...tiff, orderLineId: line.id }));
      const orderReq = makeRequest(buyer, 'order', orderId, {}, orderUpload.uploadId);
      await transfer(orderReq, tiffPath, tiffBytes, orderUpload);
      const posted = await artwork.finishPortalArtworkUpload(orderReq);
      expect(posted).toMatchObject({ id: orderUpload.uploadId, entityId: orderId });
      expect(await artwork.finishPortalArtworkUpload(orderReq)).toEqual(posted);
      const [tiffAttachment] = await db.select().from(schema.orderAttachments).where(eq(schema.orderAttachments.id, orderUpload.uploadId));
      expect(tiffAttachment).toMatchObject({ orderLineItemId: line.id, originalFilename: 'original.tiff', mimeType: 'image/tiff', sizeBytes: tiffBytes });
      const tiffDownload = await portal.getPortalOrderFileDownload(buyer(), orderId, tiffAttachment.id);
      expect(await hashArtworkFile(tiffDownload!.handle!.value)).toBe(await hashArtworkFile(tiffPath));
      expect(await reviewCustomerUpload({ organizationId, entityType: 'order', entityId: orderId, attachmentId: pdfAttachment.id,
        status: 'accepted', actorUserId: userId, actorUserName: 'Synthetic staff' })).toMatchObject({ customerUploadReviewStatus: 'accepted' });
      const proof = await db.transaction(tx => createLineItemProofVersionFromExistingAttachment(tx, {
        organizationId, lineItemId: line.id, attachmentId: pdfAttachment.id, createdByUserId: userId,
      }));
      expect(proof).toMatchObject({ status: 'draft', lineItemId: line.id });
      const canceled = await artwork.startPortalArtworkUpload(makeRequest(buyer, 'order', orderId, { ...tiff, orderLineId: line.id }));
      const canceledReq = makeRequest(buyer, 'order', orderId, {}, canceled.uploadId);
      await artwork.cancelPortalArtworkUpload(canceledReq);
      await expect(artwork.finishPortalArtworkUpload(canceledReq)).rejects.toMatchObject({ statusCode: 404 });
      const abandoned = await artwork.startPortalArtworkUpload(makeRequest(buyer, 'order', orderId, tiff));
      const meta = await sessions.loadUploadSessionMeta(abandoned.uploadId);
      await sessions.saveUploadSessionMeta(abandoned.uploadId, { ...meta, expiresAt: new Date(0).toISOString() });
      expect(await sessions.cleanupExpiredUploadSessions({ portalOnly: true, limit: 1 })).toMatchObject({ deleted: 1, errors: 0 });
      await expect(sessions.loadUploadSessionMeta(abandoned.uploadId)).rejects.toThrow();
    } finally { await setOrdering('organization', true); }
  } finally {
    await db.update(schema.products).set({ artworkPolicy: 'not_required', requiresProofApproval: false }).where(eq(schema.products.id, productId));
    if (storageRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = storageRoot;
    if (stagingRoot === undefined) delete process.env.FILE_UPLOAD_TEMP_ROOT; else process.env.FILE_UPLOAD_TEMP_ROOT = stagingRoot;
    if (portalLimit === undefined) delete process.env.PORTAL_ARTWORK_MAX_BYTES; else process.env.PORTAL_ARTWORK_MAX_BYTES = portalLimit;
    if (path.dirname(root) === cache && path.basename(root).startsWith('portal-artwork-')) await rm(root, { recursive: true, force: true });
  }
}, 240_000);

databaseTest('Order details inherit the canonical identifier policy and persist through Order, Invoice, and Traveler', async () => {
  const { getInvoiceOrderContext } = await import('../services/invoiceOrderContext');
  const { getOrderTravelerSource } = await import('../services/orderTravelerSourceService');
  const buyer = await additionalAccess();
  const otherAccess = await additionalAccess();
  const viewer = await additionalAccess('VIEWER');
  const product = { productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18, selections: validSelections() };
  await checkout.addPortalStorefrontCartLine(buyer(product));
  const cart = await checkout.addPortalStorefrontCartLine(buyer({ ...product, quantity: 2 }));
  const [first, second] = cart.lines;
  const baseDetails = { label: '  Summer event  ', poNumber: null, requestedDate: '2030-06-12' };
  const body = { cartId: cart.id, version: cart.version, orderDetails: baseDetails,
    lineTitles: { [first.id]: '  Main entrance  ', [second.id]: 'Service entrance' } };
  await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('Job Label or customer PO') });
  await expect(checkout.updatePortalStorefrontOrderDetails(otherAccess(body))).rejects.toMatchObject({ statusCode: 404 });
  await expect(checkout.updatePortalStorefrontOrderDetails(viewer(body))).rejects.toMatchObject({ statusCode: 403 });
  const crossTenant = Object.assign(buyer(body), { organizationId: randomUUID() });
  await expect(checkout.updatePortalStorefrontOrderDetails(crossTenant)).rejects.toMatchObject({ statusCode: 403 });
  await expect(checkout.updatePortalStorefrontOrderDetails(buyer({ ...body, lineTitles: { [randomUUID()]: 'foreign line' } })))
    .rejects.toMatchObject({ statusCode: 404 });
  await expect(checkout.updatePortalStorefrontOrderDetails(buyer({ ...body, orderDetails: { ...baseDetails, poNumber: 'P'.repeat(65) } })))
    .rejects.toMatchObject({ statusCode: 400 });
  await expect(checkout.updatePortalStorefrontOrderDetails(buyer({ ...body, orderDetails: { ...baseDetails, requestedDate: '2030-02-30' } })))
    .rejects.toMatchObject({ statusCode: 400 });
  const saved = await checkout.updatePortalStorefrontOrderDetails(buyer(body));
  expect(await checkout.getPortalStorefrontCart(buyer())).toMatchObject({ id: cart.id, version: saved.version,
    orderDetails: { label: 'Summer event', poNumber: null, requestedDate: '2030-06-12' },
    lines: [{ id: first.id, customTitle: 'Main entrance' }, { id: second.id, customTitle: 'Service entrance' }] });
  await expect(checkout.updatePortalStorefrontOrderDetails(buyer(body))).rejects.toMatchObject({ statusCode: 409 });
  const same = await checkout.updatePortalStorefrontOrderDetails(buyer({ ...body, version: saved.version }));
  expect(same.version).toBe(saved.version);
  await checkout.updatePortalStorefrontCartLine(buyer({ ...product, quantity: 3 }), first.id);
  const optionalReview = await checkout.reviewPortalStorefrontCart(buyer());
  expect(optionalReview).toMatchObject({ identifierPolicy: 'label_or_po',
    orderDetails: { label: 'Summer event', poNumber: null },
    lines: [{ customTitle: 'Main entrance', quantity: 3 }, { customTitle: 'Service entrance' }] });
  const [org] = await db.select({ settings: schema.organizations.settings }).from(schema.organizations)
    .where(eq(schema.organizations.id, organizationId));
  const setPolicy = (identifierPolicy: import('@shared/orderIntakePolicy').OrderIdentifierPolicy) =>
    db.update(schema.organizations).set({ settings: {
      ...org.settings, preferences: { ...org.settings?.preferences, orders: { ...org.settings?.preferences?.orders, identifierPolicy } },
    } }).where(eq(schema.organizations.id, organizationId));
  try {
    await setPolicy('po_required');
    expect((await checkout.getPortalStorefrontCart(buyer())).identifierPolicy).toBe('po_required');
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: optionalReview.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 409, message: 'Customer PO is required.' });
    const beforePo = await checkout.getPortalStorefrontCart(buyer());
    const poSaved = await checkout.updatePortalStorefrontOrderDetails(buyer({
      ...body, version: beforePo.version, orderDetails: { ...baseDetails, poNumber: '  PO-742/A  ' },
    }));
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: optionalReview.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 409 });
    const poReview = await checkout.reviewPortalStorefrontCart(buyer());
    const lineEdit = await checkout.updatePortalStorefrontOrderDetails(buyer({
      ...body, version: poSaved.version, orderDetails: poSaved.orderDetails, lineTitles: { [second.id]: 'Side entrance' },
    }));
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: poReview.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 409 });
    const review = await checkout.reviewPortalStorefrontCart(buyer());
    expect(review).toMatchObject({ cartVersion: lineEdit.version, orderDetails: { label: 'Summer event', poNumber: 'PO-742/A' },
      lines: [{ customTitle: 'Main entrance' }, { customTitle: 'Side entrance' }] });
    const before = await orderCounts();
    const submission = { reviewToken: review.reviewToken, submissionKey: randomUUID() };
    const placed = await checkout.submitPortalStorefrontCart(buyer(submission));
    expect(await checkout.submitPortalStorefrontCart(buyer(submission))).toMatchObject({ orderId: placed.status === 'placed' ? placed.orderId : null });
    expect(await orderCounts()).toEqual({ orders: before.orders + 1, invoices: before.invoices + 1, intake: before.intake + 1 });
    if (placed.status !== 'placed') throw new Error('Expected one native Order');
    const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, placed.orderId));
    expect(order).toMatchObject({ label: 'Summer event', poNumber: 'PO-742/A', dueDate: null, promisedDate: null,
      deadlineJson: { requested: { date: '2030-06-12', kind: 'date_only' }, accepted: null } });
    expect(order.requestedDueDate?.slice(0, 10)).toBe('2030-06-12');
    const rows = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, order.id)).orderBy(schema.orderLineItems.sortOrder);
    expect(rows).toMatchObject([
      { productId, specsJson: { customTitle: 'Main entrance' } },
      { productId, specsJson: { customTitle: 'Side entrance' } },
    ]);
    const [invoice] = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id));
    expect(await getInvoiceOrderContext({ organizationId, orderId: invoice.orderId })).toMatchObject({ poNumber: 'PO-742/A', jobLabel: 'Summer event' });
    const invoiceLines = await db.select().from(schema.invoiceLineItems).where(eq(schema.invoiceLineItems.invoiceId, invoice.id));
    expect(invoiceLines).toEqual(expect.arrayContaining([expect.objectContaining({ specsJson: expect.objectContaining({ customTitle: 'Side entrance' }) })]));
    expect(await getOrderTravelerSource(organizationId, order.id)).toMatchObject({ poNumber: 'PO-742/A', jobLabel: 'Summer event', dueDate: null,
      lineItems: [{ description: 'Main entrance' }, { description: 'Side entrance' }] });
    expect(await getOrderTravelerSource(randomUUID(), order.id)).toBeNull();
    await setPolicy('label_required');
    await checkout.addPortalStorefrontCartLine(buyer(product));
    const next = await checkout.getPortalStorefrontCart(buyer());
    await checkout.updatePortalStorefrontOrderDetails(buyer({ cartId: next.id, version: next.version,
      orderDetails: { label: null, poNumber: 'PO-ONLY', requestedDate: null }, lineTitles: {} }));
    await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 409, message: 'Job Label is required.' });
  } finally {
    await db.update(schema.organizations).set({ settings: org.settings }).where(eq(schema.organizations.id, organizationId));
  }
});

databaseTest('storefront shipping uses the approved charge and hands a blind destination to native Fulfillment', async () => {
  const { canonicalFulfillmentOperations } = await import('../services/fulfillment/canonicalFulfillmentOperations');
  const { resolveShipmentShippingContext } = await import('../services/fulfillment/shippingContext');
  const { calculateEditableOrderFinancialSnapshot } = await import('../services/orders/orderTaxCalculationService');
  const { generatePackingSlipHtmlForOrder } = await import('../services/packingSlipService');
  const buyer = await additionalAccess();
  const other = await additionalAccess();
  const viewer = await additionalAccess('VIEWER');
  const product = { productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18, selections: validSelections() };
  const [originalTree] = await db.select().from(schema.pbv2TreeVersions).where(eq(schema.pbv2TreeVersions.id, treeId));
  const [originalCustomer] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
  const [org] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, organizationId));
  const changePrice = (shippingCents: number | null, expectedShippingCents: number | null, target = customerId) =>
    db.transaction(tx => orderingOperations.execute('portal.set_customer_shipping_charge', operator, {
      customerId: target, shippingCents, expectedShippingCents,
    }, tx));
  const accountShipping = { method: 'ship', destination: { source: 'account' }, blindShipping: false };
  const address = { name: 'End recipient', company: null, address1: '300 Recipient Road', address2: null, city: 'Columbus',
    state: 'Ohio', postalCode: '43215', country: 'US', phone: null };
  const shipToRecipient = { method: 'ship', destination: { source: 'entered', address }, blindShipping: true };
  try {
    await db.update(schema.customers).set({
      shippingStreet1: '200 Account Road', shippingCity: 'Indianapolis', shippingState: 'IN', shippingCountry: 'US', shippingPostalCode: '46201',
      billingStreet1: '100 Alternate Street', billingCity: 'Indianapolis', billingState: 'IN', billingCountry: 'US', billingPostalCode: '46202',
      defaultMarkupPercent: '12.5',
    }).where(eq(schema.customers.id, customerId));
    const preferences = { ...org.settings?.preferences, defaultShipmentCarrier: 'UPS' };
    await db.update(schema.organizations).set({ settings: { ...org.settings, preferences } }).where(eq(schema.organizations.id, organizationId));
    await checkout.addPortalStorefrontCartLine(buyer(product));
    await saveTestOrderDetails(buyer);
    let cart = await checkout.getPortalStorefrontCart(buyer());
    const saveFulfillment = (fulfillment: unknown) => checkout.updatePortalStorefrontFulfillment(buyer({
      cartId: cart.id, version: cart.version, fulfillment,
    }));
    expect(cart.shipping).toBeNull();
    await expect(saveFulfillment(accountShipping)).rejects.toMatchObject({ statusCode: 409 });
    await expect(changePrice(1200, null, randomUUID())).rejects.toMatchObject({ status: 404 });
    await changePrice(1200, null);
    await expect(changePrice(1300, null)).rejects.toMatchObject({ status: 409 });
    const write = { cartId: cart.id, version: cart.version, fulfillment: accountShipping };
    await expect(checkout.updatePortalStorefrontFulfillment(other(write))).rejects.toMatchObject({ statusCode: 404 });
    await expect(checkout.updatePortalStorefrontFulfillment(viewer(write))).rejects.toMatchObject({ statusCode: 403 });
    await expect(checkout.updatePortalStorefrontFulfillment(Object.assign(buyer(write), { organizationId: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(saveFulfillment({ ...accountShipping, payer: 'third_party' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveFulfillment({ ...shipToRecipient, destination: { source: 'entered', address: { ...address, postalCode: 'bad' } } }))
      .rejects.toMatchObject({ statusCode: 400 });
    cart = await saveFulfillment(accountShipping);
    expect(cart.shipping?.accountAddress?.address1).toBe('200 Account Road');
    await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('not approved for online shipping') });
    const savedTree = originalTree.treeJson as import('@shared/optionTreeV2').OptionTreeV2;
    await db.update(schema.pbv2TreeVersions).set({
      treeJson: { ...savedTree, meta: { ...savedTree.meta, shippingConfig: { shippingPolicy: 'shippable_estimate', baseWeight: 1, weightUnit: 'lb' } } },
    }).where(eq(schema.pbv2TreeVersions.id, treeId));
    const accountReview = await checkout.reviewPortalStorefrontCart(buyer());
    expect(accountReview).toMatchObject({ fulfillmentMethod: 'ship', pickupLocation: null, shippingCents: 1200,
      shipping: { destination: { address1: '200 Account Road' }, blindShipping: false, carrier: 'UPS', payer: 'company' } });
    cart = await saveFulfillment(shipToRecipient);
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: accountReview.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 409 });
    const initial = await checkout.reviewPortalStorefrontCart(buyer());
    expect(initial).toMatchObject({ shipping: { destination: { name: 'End recipient', state: 'OH', email: null },
      blindShipping: true, blindSender: { address1: '100 Alternate Street', email: null } } });
    await changePrice(1600, 1200);
    const change = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: initial.reviewToken, submissionKey: randomUUID() }));
    if (change.status !== 'changed') throw new Error('The customer must accept the changed fixed charge');
    expect(change.review.shippingCents).toBe(1600);
    const counts = await orderCounts();
    const payload = { reviewToken: change.review.reviewToken, submissionKey: randomUUID() };
    const placed = await checkout.submitPortalStorefrontCart(buyer(payload));
    if (placed.status !== 'placed') throw new Error('Expected a native shipping Order');
    expect(await checkout.submitPortalStorefrontCart(buyer(payload))).toMatchObject({ orderId: placed.orderId, fulfillmentMethod: 'ship' });
    expect(await orderCounts()).toEqual({ orders: counts.orders + 1, invoices: counts.invoices + 1, intake: counts.intake + 1 });
    const [order] = await db.select().from(schema.orders).where(eq(schema.orders.id, placed.orderId));
    expect(order).toMatchObject({ shippingMethod: 'ship', shippingChargeDecision: 'manual', shippingCents: 1600, carrier: 'UPS',
      shipToName: 'End recipient', shipToAddress1: '300 Recipient Road', shipToEmail: null, blindShipping: true,
      blindShippingAddressSource: 'custom', blindShippingAddress: { address1: '100 Alternate Street' } });
    const [invoice] = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, order.id));
    expect(invoice).toMatchObject({ shippingCents: 1600, totalCents: change.review.totalCents, taxCents: change.review.taxCents });
    expect(invoice.totalCents).toBe(change.review.subtotalCents + change.review.taxCents + 1600);
    const financials = await calculateEditableOrderFinancialSnapshot(db, { organizationId, orderId: order.id });
    expect(Math.round((financials?.total ?? 0) * 100)).toBe(change.review.totalCents);
    expect(await resolveShipmentShippingContext(organizationId, [order.id])).toMatchObject({ source: 'order', blindShipping: true,
      destination: { address1: '300 Recipient Road' }, blindSender: { address1: '100 Alternate Street' } });
    expect(await canonicalFulfillmentOperations.previewShipmentDraft(organizationId, { scope: 'SINGLE_ORDER', orderIds: [order.id] }))
      .toMatchObject({ carrier: 'UPS', shippingContext: { destination: { address1: '300 Recipient Road' }, blindShipping: true } });
    await expect(generatePackingSlipHtmlForOrder(organizationId, order.id)).rejects.toMatchObject({ status: 409 });
    const [untouched] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    expect(untouched.shippingStreet1).toBe('200 Account Road');
    expect(await pool.query('select 1 from shipment_orders where order_id = $1', [order.id])).toMatchObject({ rowCount: 0 });

    await changePrice(0, 1600);
    await checkout.addPortalStorefrontCartLine(buyer(product));
    await saveTestOrderDetails(buyer);
    cart = await checkout.getPortalStorefrontCart(buyer());
    await saveFulfillment(accountShipping);
    const absorbed = await checkout.reviewPortalStorefrontCart(buyer());
    expect(absorbed).toMatchObject({ shippingCents: 0, fulfillmentMethod: 'ship' });
    await changePrice(null, 0);
    await expect(checkout.submitPortalStorefrontCart(buyer({ reviewToken: absorbed.reviewToken, submissionKey: randomUUID() })))
      .rejects.toMatchObject({ statusCode: 409 });
    await changePrice(0, null);
    const restored = await checkout.reviewPortalStorefrontCart(buyer());
    const freeOrder = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: restored.reviewToken, submissionKey: randomUUID() }));
    if (freeOrder.status !== 'placed') throw new Error('Expected an absorbed shipping Order');
    const [free] = await db.select().from(schema.orders).where(eq(schema.orders.id, freeOrder.orderId));
    expect(free).toMatchObject({ shippingMethod: 'ship', shippingChargeDecision: 'free', shippingCents: 0, blindShipping: false });
    const [freeInvoice] = await db.select().from(schema.invoices).where(eq(schema.invoices.orderId, free.id));
    expect(freeInvoice).toMatchObject({ shippingCents: 0, totalCents: restored.totalCents });
    const [sameOrder] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(sameOrder.shippingCents).toBe(1600);
  } finally {
    await db.update(schema.customerPortalCompanySettings).set({ portalShippingChargeCents: null })
      .where(eq(schema.customerPortalCompanySettings.customerId, customerId));
    await db.update(schema.pbv2TreeVersions).set({ treeJson: originalTree.treeJson }).where(eq(schema.pbv2TreeVersions.id, treeId));
    await db.update(schema.organizations).set({ settings: org.settings }).where(eq(schema.organizations.id, organizationId));
    await db.update(schema.customers).set({
      defaultMarkupPercent: originalCustomer.defaultMarkupPercent,
      shippingStreet1: originalCustomer.shippingStreet1, shippingCity: originalCustomer.shippingCity, shippingState: originalCustomer.shippingState,
      shippingCountry: originalCustomer.shippingCountry, shippingPostalCode: originalCustomer.shippingPostalCode,
      billingStreet1: originalCustomer.billingStreet1, billingCity: originalCustomer.billingCity, billingState: originalCustomer.billingState,
      billingCountry: originalCustomer.billingCountry, billingPostalCode: originalCustomer.billingPostalCode,
    }).where(eq(schema.customers.id, customerId));
  }
});

databaseTest('simultaneous same-key submissions commit one Order and Invoice', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const key = randomUUID();
  const before = await orderCounts();
  const attempts = await Promise.all([
    checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: key })),
    checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: key })),
  ]);
  expect(attempts[0]).toMatchObject({ status: 'placed' });
  expect(attempts[1]).toMatchObject({ status: 'placed', orderId: attempts[0].orderId });
  expect(await orderCounts()).toEqual({ orders: before.orders + 1,
    invoices: before.invoices + 1, intake: before.intake + 1 });
});

databaseTest('different keys racing the same reviewed cart do not create a second Order', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  const attempts = await Promise.allSettled([
    checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() })),
    checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey: randomUUID() })),
  ]);
  expect(attempts.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(attempts.filter(row => row.status === 'rejected')).toHaveLength(1);
  expect(await orderCounts()).toEqual({ orders: before.orders + 1,
    invoices: before.invoices + 1, intake: before.intake + 1 });
});

databaseTest('failure after canonical Order creation rolls back the real transaction and leaves the cart recoverable', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  const canonical = await import('../services/orders/canonicalOrderOperations');
  const original = canonical.canonicalOrderOperations.createInTransaction.bind(canonical.canonicalOrderOperations);
  const spy = jest.spyOn(canonical.canonicalOrderOperations, 'createInTransaction')
    .mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error('Synthetic post-Order transaction failure');
    });
  try {
    await expect(checkout.submitPortalStorefrontCart(buyer({
      reviewToken: review.reviewToken, submissionKey: randomUUID(),
    }))).rejects.toThrow('Synthetic post-Order transaction failure');
  } finally { spy.mockRestore(); }
  expect(await orderCounts()).toEqual(before);
  const cart = await checkout.getPortalStorefrontCart(buyer());
  expect(cart.lines).toHaveLength(1);
  const state = await pool.query(`select status, submission_key, order_id from portal_storefront_carts where id = $1`, [cart.id]);
  expect(state.rows[0]).toMatchObject({ status: 'open', submission_key: null, order_id: null });
});

databaseTest('review token is invalidated by a cart edit without submitting a different configuration', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  const cart = await checkout.getPortalStorefrontCart(buyer());
  await checkout.updatePortalStorefrontCartLine(buyer({
    productId, treeVersionId: treeId, quantity: 2, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }), cart.lines[0].id);
  await expect(checkout.submitPortalStorefrontCart(buyer({
    reviewToken: review.reviewToken, submissionKey: randomUUID(),
  }))).rejects.toMatchObject({ statusCode: 409 });
  expect(await orderCounts()).toEqual(before);
  expect((await checkout.getPortalStorefrontCart(buyer())).lines[0].quantity).toBe(2);
});

databaseTest('tax changes demand a new explicit review; lost-response retry returns the committed Order', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  await pool.query(`update organizations set default_tax_rate = '0.0900' where id = $1`, [organizationId]);
  try {
    const key = randomUUID();
    const changed = await checkout.submitPortalStorefrontCart(buyer({
      reviewToken: review.reviewToken, submissionKey: key,
    }));
    expect(changed.status).toBe('changed');
    if (changed.status !== 'changed') throw new Error('Changed review was not returned');
    expect(changed.review.taxCents).toBeGreaterThan(review.taxCents);
    expect(await orderCounts()).toEqual(before);
    const accepted = await checkout.submitPortalStorefrontCart(buyer({
      reviewToken: changed.review.reviewToken, submissionKey: key,
    }));
    expect(accepted.status).toBe('placed');
    const retry = await checkout.submitPortalStorefrontCart(buyer({
      reviewToken: changed.review.reviewToken, submissionKey: key,
    }));
    expect(retry).toMatchObject({ status: 'placed', orderId: accepted.orderId });
    expect(await orderCounts()).toEqual({ orders: before.orders + 1,
      invoices: before.invoices + 1, intake: before.intake + 1 });
  } finally {
    await pool.query(`update organizations set default_tax_rate = '0.0700' where id = $1`, [organizationId]);
  }
});

databaseTest('Product approval removal blocks a reviewed cart without partial checkout writes', async () => {
  const buyer = await additionalAccess();
  const review = await prepareOneLineCart(buyer);
  const before = await orderCounts();
  await pool.query('update products set portal_orderable = false where id = $1', [productId]);
  try {
    await expect(checkout.submitPortalStorefrontCart(buyer({
      reviewToken: review.reviewToken, submissionKey: randomUUID(),
    }))).rejects.toMatchObject({ statusCode: 409 });
    expect(await orderCounts()).toEqual(before);
    expect((await checkout.getPortalStorefrontCart(buyer())).lines).toHaveLength(1);
  } finally {
    await pool.query('update products set portal_orderable = true where id = $1', [productId]);
  }
});

databaseTest('per-access ownership, viewer role, preview, and price/cart tampering are rejected', async () => {
  const buyer = await additionalAccess();
  const viewer = await additionalAccess('VIEWER');
  const admin = await additionalAccess('COMPANY_ADMIN');
  const before = await orderCounts();
  const buyerCart = await checkout.addPortalStorefrontCartLine(buyer({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }));
  expect((await checkout.getPortalStorefrontCart(viewer())).lines).toHaveLength(0);
  await expect(checkout.addPortalStorefrontCartLine(viewer({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }))).rejects.toMatchObject({ statusCode: 403 });
  await expect(checkout.removePortalStorefrontCartLine(viewer(), buyerCart.lines[0].id))
    .rejects.toMatchObject({ statusCode: 403 });
  const fileRecordId = randomUUID();
  await pool.query(`insert into file_records (id, organization_id, original_filename, mime_type, size_bytes)
    values ($1, $2, 'private.png', 'image/png', 128)`, [fileRecordId, organizationId]);
  const staged = await pool.query(`insert into portal_storefront_cart_files
    (organization_id, cart_id, line_id, file_record_id, original_filename, mime_type, size_bytes)
    values ($1, $2, $3, $4, 'private.png', 'image/png', 128) returning id`,
  [organizationId, buyerCart.id, buyerCart.lines[0].id, fileRecordId]);
  await expect(checkout.removePortalStorefrontCartFile(admin(), staged.rows[0].id))
    .rejects.toMatchObject({ statusCode: 404 });
  const wrongCustomer = { ...buyer(), portalCustomerId: randomUUID() };
  await expect(checkout.getPortalStorefrontCart(wrongCustomer))
    .rejects.toMatchObject({ statusCode: 403 });
  const wrongTenant = { ...buyer(), organizationId: randomUUID() };
  await expect(checkout.getPortalStorefrontCart(wrongTenant))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(checkout.addPortalStorefrontCartLine(request({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }, { staffPreview: true }))).rejects.toMatchObject({ statusCode: 403 });
  for (const extra of [{ priceCents: 1 }, { customerId: randomUUID() }, { cartId: buyerCart.id }]) {
    await expect(checkout.addPortalStorefrontCartLine(buyer({
      productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
      selections: validSelections(), ...extra,
    }))).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(checkout.addPortalStorefrontCartLine(buyer({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: { option_999: 'forged' },
  }))).rejects.toMatchObject({ statusCode: 400 });
  const adminCart = await checkout.addPortalStorefrontCartLine(admin({
    productId, treeVersionId: treeId, quantity: 1, widthIn: 24, heightIn: 18,
    selections: validSelections(),
  }));
  expect(adminCart.lines).toHaveLength(1);
  expect((await checkout.getPortalStorefrontCart(buyer())).lines).toHaveLength(1);
  expect(await orderCounts()).toEqual(before);
});


databaseTest('published PBV2 account discounts and markups match staff pricing and persisted storefront lines', async () => {
  const app = express();
  app.use(express.json());
  const authenticate: RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, accountType: 'INTERNAL_USER' } });
    next();
  };
  const { registerQuoteRoutes } = await import('../routes/quotes.routes');
  registerQuoteRoutes(app, { isAuthenticated: authenticate, tenantContext: authenticate, isAdmin: authenticate });
  const product = { productId, treeVersionId: treeId, quantity: 10, widthIn: 24, heightIn: 18, selections: validSelections() };
  const input = { productId, quantity: product.quantity, width: 24, height: 18,
    optionSelectionsJson: storefront.decodeSelections(createPbv2BannerProductTreeJson() as never, product.selections) };
  const staffPrice = (account?: string) => http(app).post('/api/quotes/calculate').send({ ...input, customerId: account });
  const buyer = await additionalAccess();
  const changes = (patch: Partial<typeof schema.customers.$inferInsert>) =>
    db.update(schema.customers).set(patch).where(eq(schema.customers.id, customerId));
  const preview = async () => {
    const [row] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    return storefront.previewPortalStorefrontPrice(Object.assign(buyer(product), { portalCustomer: row }), productId);
  };
  try {
    const standard = (await staffPrice().expect(200)).body;
    expect((await preview())?.totalCents).toBe(Math.round(standard.linePrice * 100));
    const foreignId = randomUUID();
    const foreignOrg = randomUUID();
    await db.insert(schema.organizations).values({ id: foreignOrg, name: 'Foreign pricing fixture', slug: foreignOrg });
    try {
      await db.insert(schema.customers).values({ id: foreignId, organizationId: foreignOrg, companyName: 'Foreign fixture', defaultMarkupPercent: '80' });
      await staffPrice(foreignId).expect(404);
    } finally {
      await db.delete(schema.organizations).where(eq(schema.organizations.id, foreignOrg));
    }
    await changes({ defaultDiscountPercent: '10', taxRateOverride: '0.0125' });
    const discount = (await staffPrice(customerId).expect(200)).body;
    expect(discount.linePrice).toBeLessThan(standard.linePrice);
    expect((await preview())?.totalCents).toBe(Math.round(discount.linePrice * 100));
    await checkout.addPortalStorefrontCartLine(buyer(product));
    await saveTestOrderDetails(buyer);
    const review = await checkout.reviewPortalStorefrontCart(buyer());
    expect(review.subtotalCents).toBe(Math.round(discount.linePrice * 100));
    expect(review.taxCents).toBe(Math.round(review.subtotalCents * 0.0125));
    const before = await orderCounts();
    await changes({ defaultMarkupPercent: '20' });
    const markup = (await staffPrice(customerId).expect(200)).body;
    expect(markup.linePrice).toBe(Math.round(standard.linePrice * 120) / 100);
    expect((await preview())?.totalCents).toBe(Math.round(markup.linePrice * 100));
    const submissionKey = randomUUID();
    const changed = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: review.reviewToken, submissionKey }));
    if (changed.status !== 'changed') throw new Error('Expected changed price to require a fresh review');
    expect(await orderCounts()).toEqual(before);
    const placed = await checkout.submitPortalStorefrontCart(buyer({ reviewToken: changed.review.reviewToken, submissionKey }));
    if (placed.status !== 'placed') throw new Error('Expected one Order');
    const [line] = await db.select().from(schema.orderLineItems).where(eq(schema.orderLineItems.orderId, placed.orderId));
    expect(Number(line.totalPrice)).toBe(markup.linePrice);
    expect(line.pbv2SnapshotJson).toMatchObject({ treeVersionId: treeId,
      pricing: { totalCents: changed.review.subtotalCents, accountAdjustment: {
        rule: 'markup', publishedTotalCents: Math.round(standard.linePrice * 100), sellingTotalCents: changed.review.subtotalCents,
      } },
    });
  } finally {
    await changes({ defaultDiscountPercent: null, defaultMarkupPercent: null, taxRateOverride: null });
  }
});

databaseTest('customer credit and account terms are checked again before native Order and Invoice creation', async () => {
  const buyer = await additionalAccess();
  const before = await orderCounts();
  const review = await prepareOneLineCart(buyer);
  const submission = { reviewToken: review.reviewToken, submissionKey: randomUUID() };
  const setCommercial = (changes: Partial<typeof schema.customers.$inferInsert>) =>
    db.update(schema.customers).set(changes).where(eq(schema.customers.id, customerId));
  try {
    for (const changes of [
      { paymentTerms: 'custom' }, { paymentTerms: 'prepayment_required' },
      { paymentTerms: 'net_30', creditLimit: '0', creditLimitConfiguredAt: new Date() },
      { creditLimit: '100000', creditLimitConfiguredAt: null },
      { creditLimit: '0.01', creditLimitConfiguredAt: new Date() },
    ]) {
      await setCommercial(changes);
      await expect(checkout.submitPortalStorefrontCart(buyer(submission))).rejects.toMatchObject({
        statusCode: 409, message: expect.stringContaining('Quote'),
      });
      expect(await orderCounts()).toEqual(before);
    }
    await expect(checkout.reviewPortalStorefrontCart(buyer())).rejects.toMatchObject({ statusCode: 409 });
    await setCommercial({ creditLimit: '100000', paymentTerms: 'net_30', isTaxExempt: true });
    const changed = await checkout.submitPortalStorefrontCart(buyer(submission));
    if (changed.status !== 'changed') throw new Error('Expected a new review');
    expect(changed.review).toMatchObject({ paymentTerms: 'net_30', taxCents: 0 });
    expect(await orderCounts()).toEqual(before);
    const submitted = { ...submission, reviewToken: changed.review.reviewToken };
    const placed = await checkout.submitPortalStorefrontCart(buyer(submitted));
    if (placed.status !== 'placed') throw new Error('Expected placed Order');
    await setCommercial({ creditLimit: '0' });
    expect(await checkout.submitPortalStorefrontCart(buyer(submitted))).toMatchObject({ orderId: placed.orderId });
    expect(await orderCounts()).toEqual({ orders: before.orders + 1, invoices: before.invoices + 1, intake: before.intake + 1 });
    const saved = await pool.query(`select i.terms, i.due_date, i.terms_started_at, i.tax_cents,
      i.customer_released_at, i.accounting_approved_at, o.customer_id,
      (select count(*)::int from payments p where p.invoice_id = i.id) as payment_count
      from invoices i join orders o on o.id = i.order_id where o.id = $1`, [placed.orderId]);
    expect(saved.rows).toHaveLength(1);
    expect(saved.rows[0]).toMatchObject({ terms: 'net_30', due_date: null, terms_started_at: null,
      tax_cents: 0, customer_released_at: null, accounting_approved_at: null, customer_id: customerId, payment_count: 0 });
  } finally {
    await setCommercial({ paymentTerms: 'due_on_receipt', isTaxExempt: false, creditLimit: '100000', creditLimitConfiguredAt: new Date() });
  }
});

databaseTest('concurrent Buyers cannot both spend the same available account credit', async () => {
  const { getCustomerCreditExposure } = await import('../services/customerCreditExposureService');
  const first = await additionalAccess();
  const second = await additionalAccess();
  const [firstReview, secondReview] = await Promise.all([prepareOneLineCart(first), prepareOneLineCart(second)]);
  const [billingAccount] = await db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
  const { creditExposureCents } = await getCustomerCreditExposure(organizationId, billingAccount, db);
  const before = await orderCounts();
  const setLimit = (creditLimit: string) => db.update(schema.customers).set({ creditLimit }).where(eq(schema.customers.id, customerId));
  try {
    await setLimit(((creditExposureCents + firstReview.totalCents) / 100).toFixed(2));
    const results = await Promise.allSettled([
      checkout.submitPortalStorefrontCart(first({ reviewToken: firstReview.reviewToken, submissionKey: randomUUID() })),
      checkout.submitPortalStorefrontCart(second({ reviewToken: secondReview.reviewToken, submissionKey: randomUUID() })),
    ]);
    expect(results).toContainEqual(expect.objectContaining({ status: 'fulfilled', value: expect.objectContaining({ status: 'placed' }) }));
    expect(results).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({
      statusCode: 409, message: expect.stringContaining('available account credit'),
    }) }));
    expect(await orderCounts()).toEqual({ orders: before.orders + 1, invoices: before.invoices + 1, intake: before.intake + 1 });
  } finally {
    await setLimit(billingAccount.creditLimit!);
  }
});

databaseTest('unsupported account pricing fails closed without checkout writes', async () => {
  const buyer = await additionalAccess();
  for (const patch of [{ pricingTier: 'wholesale' }, { defaultDiscountPercent: '100' },
    { defaultMarginPercent: '25', defaultMarkupPercent: '10' }]) {
    const reviewed = await prepareOneLineCart(buyer);
    const before = await orderCounts();
    await db.update(schema.customers).set(patch).where(eq(schema.customers.id, customerId));
    const req = buyer({ reviewToken: reviewed.reviewToken, submissionKey: randomUUID() });
    await expect(checkout.submitPortalStorefrontCart(req)).rejects.toMatchObject({ code: 'ACCOUNT_PRICING_UNAVAILABLE' });
    expect(await orderCounts()).toEqual(before);
    await db.update(schema.customers).set({ pricingTier: 'default', defaultDiscountPercent: null, defaultMarkupPercent: null, defaultMarginPercent: null }).where(eq(schema.customers.id, customerId));
    // Retain the open cart and its evidence for deliberate staff resolution.
    const cart = await checkout.getPortalStorefrontCart(buyer());
    await checkout.removePortalStorefrontCartLine(buyer(), cart.lines[0].id);
  }
});

databaseTest('Viewer and Billing cannot convert a visible Quote; Buyer approval is duplicate-safe', async () => {
  const portal = await import('../services/portal.service');
  const [quote] = await db.insert(schema.quotes).values({ organizationId, userId, customerId,
    quoteNumber: 901234, status: 'active', visibleInCustomerPortal: true,
    subtotal: '30.00', taxableSubtotal: '30.00', taxAmount: '0', totalPrice: '30.00' }).returning();
  await db.insert(schema.quoteLineItems).values({ quoteId: quote.id, productId, productName: 'Synthetic banner',
    quantity: 1, width: '24', height: '18', linePrice: '30.00', selectedOptions: [],
    productType: 'wide_roll', requiresPrepress: true, pbv2SnapshotJson: {},
    priceBreakdown: { basePrice: 30, optionsPrice: 0, total: 30, formula: 'fixture' } });
  const before = await orderCounts();
  for (const role of ['VIEWER', 'BILLING'] as const) {
    const actor = await additionalAccess(role);
    await expect(portal.approvePortalQuote(actor(), quote.id)).rejects.toMatchObject({ statusCode: 403 });
    expect(await orderCounts()).toEqual(before);
    expect((await pool.query('select converted_to_order_id from quotes where id = $1', [quote.id])).rows[0].converted_to_order_id).toBeNull();
  }
  const buyer = await additionalAccess();
  const foreign = buyer();
  foreign.portalCustomerId = randomUUID();
  await expect(portal.approvePortalQuote(foreign, quote.id)).rejects.toMatchObject({ statusCode: 403 });
  await setOrdering('organization', false);
  await setOrdering('customer', false);
  const [approved, repeated] = await (async () => {
    try { return [await portal.approvePortalQuote(buyer(), quote.id), await portal.approvePortalQuote(buyer(), quote.id)]; }
    finally {
      await setOrdering('customer', true);
      await setOrdering('organization', true);
    }
  })();
  expect(approved?.order?.id).toBeTruthy();
  expect(repeated?.order?.id).toBe(approved?.order?.id);
  const after = await orderCounts();
  expect(after.orders).toBe(before.orders + 1);
  expect(after.invoices).toBe(before.invoices + 1);
  const approvalAudit = await pool.query(`select count(*)::int as count from audit_logs where organization_id = $1 and entity_id = $2 and action_type = 'PORTAL_QUOTE_APPROVE'`, [organizationId, quote.id]);
  expect(approvalAudit.rows[0].count).toBe(1);
  const linked = await pool.query(`select o.customer_id, i.terms, i.order_id from orders o
    join invoices i on i.order_id = o.id where o.id = $1`, [approved!.order!.id]);
  expect(linked.rows).toHaveLength(1);
  expect(linked.rows[0]).toMatchObject({ customer_id: customerId, terms: 'due_on_receipt', order_id: approved!.order!.id });
});


databaseTest('Company Admin profile updates persist; other roles and customer scope remain protected', async () => {
  const portal = await import('../services/portal.service');
  for (const role of ['VIEWER', 'BILLING', 'BUYER'] as const) {
    const actor = await additionalAccess(role);
    await expect(portal.updatePortalProfile(actor({ company: { phone: '555-0100' } }))).rejects.toMatchObject({ statusCode: 403 });
  }
  const admin = await additionalAccess('COMPANY_ADMIN');
  const updated = await portal.updatePortalProfile(admin({ company: { phone: '555-0101' } }));
  expect(updated.company.phone).toBe('555-0101');
  expect((await pool.query('select phone from customers where id = $1', [customerId])).rows[0].phone).toBe('555-0101');
  const audit = await pool.query(`select count(*)::int as count from audit_logs where organization_id = $1 and entity_id = $2 and action_type = 'CUSTOMER_PORTAL_PROFILE_UPDATE'`, [organizationId, customerId]);
  expect(audit.rows[0].count).toBe(1);
});
