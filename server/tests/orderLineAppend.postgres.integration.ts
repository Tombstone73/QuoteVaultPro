import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { asc, eq } from 'drizzle-orm';
import { customers, insertOrderLineItemSchema, orderLineItems, orders, organizations, pbv2TreeVersions, products, users } from '@shared/schema';
import { db, pool } from '../db';
import { registerOrderRoutes } from '../routes/orders.routes';
import { OrdersRepository } from '../storage/orders.repo';

const organizationId = randomUUID();
const actorId = randomUUID();
const app = express();
let customerId: string;
let productId: string;

beforeAll(async () => {
  await db.insert(organizations).values({
    id: organizationId, slug: organizationId, name: 'Order append fixture',
    settings: { preferences: { proofing: { policy: 'manual_requested_only' } } },
  });
  await db.insert(users).values({ id: actorId, email: actorId + '@example.invalid', role: 'admin' });
  [{ id: customerId }] = await db.insert(customers).values({ organizationId, companyName: 'Fixture buyer' }).returning();
  [{ id: productId }] = await db.insert(products).values({
    organizationId, name: 'Fixture print', description: 'Fixture print', isActive: true,
    requiresProductionJob: true, requiresProofApproval: false, isTaxable: false,
  }).returning();
  const [tree] = await db.insert(pbv2TreeVersions).values({
    organizationId, productId, status: 'ACTIVE', schemaVersion: 2,
    treeJson: { schemaVersion: 2, status: 'ACTIVE', rootNodeIds: [], nodes: {}, edges: [], meta: { pricingV2: { base: { perPieceCents: 1000 } } } },
  }).returning();
  await db.update(products).set({ pbv2ActiveTreeVersionId: tree.id }).where(eq(products.id, productId));

  app.use(express.json());
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId, orgRole: 'admin', user: { id: actorId, accountType: 'STAFF' } });
    next();
  };
  await registerOrderRoutes(app, { isAuthenticated: auth, tenantContext: auth, isAdmin: auth, isAdminOrOwner: auth });
});

afterAll(async () => { await pool.end(); });

async function createOrder() {
  const [order] = await db.insert(orders).values({
    organizationId, customerId, createdByUserId: actorId, orderNumber: randomUUID(), label: 'Append regression',
    status: 'new', state: 'open',
  }).returning();
  return order.id;
}

function insertLine(orderId: string, sortOrder: number, status: 'new' | 'canceled' = 'new') {
  return db.insert(orderLineItems).values({
    orderId, productId, sortOrder, status, description: 'Saved line', quantity: 1,
    productType: 'flatbed', width: '10', height: '10', unitPrice: '10', totalPrice: '10',
  }).returning();
}

const requestKey = () => Date.now() + ':' + randomUUID();
function addLine(orderId: string, fields: Record<string, unknown> = {}, key = requestKey()) {
  return request(app).post('/api/order-line-items').set('Idempotency-Key', key).send({
    orderId, productId, description: 'Appended print', productType: 'flatbed', quantity: 1, width: 10, height: 10,
    unitPrice: 0, totalPrice: 0, ...fields,
  }).expect(200);
}

const positions = (orderId: string) => db.select({ id: orderLineItems.id, sortOrder: orderLineItems.sortOrder })
  .from(orderLineItems).where(eq(orderLineItems.orderId, orderId)).orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.id));

test('new root lines append after sparse, reordered positions without changing existing rows', async () => {
  const orderId = await createOrder();
  const original = await Promise.all([0, 1, 2, 3].map(position => insertLine(orderId, position)));
  const [deleted] = await insertLine(orderId, 11);
  await db.delete(orderLineItems).where(eq(orderLineItems.id, deleted.id));
  const [canceled] = await insertLine(orderId, 29, 'canceled');

  const moved = [original[3][0], original[0][0], original[1][0], original[2][0]];
  const reordered = moved.map((line, index) => ({ id: line.id, sortOrder: [0, 4, 8, 17][index] }));
  await request(app).patch('/api/orders/' + orderId + '/line-items/reorder').send({ items: reordered }).expect(200);
  const before = [...reordered, { id: canceled.id, sortOrder: 29 }];
  expect(await positions(orderId)).toEqual(before);

  const firstKey = requestKey();
  const secondKey = requestKey();
  const results = await Promise.all([
    addLine(orderId, { description: 'First concurrent addition' }, firstKey),
    addLine(orderId, { description: 'Second concurrent addition' }, secondKey),
  ]);
  const appended = results.map(({ body }) => ({ id: body.id, sortOrder: body.sortOrder }))
    .sort((a, b) => a.sortOrder - b.sortOrder);
  expect(appended.map(line => line.sortOrder)).toEqual([30, 31]);
  expect(await positions(orderId)).toEqual([...before, ...appended]);

  const retry = await addLine(orderId, { description: 'First concurrent addition' }, firstKey);
  expect(retry.body.id).toBe(results[0].body.id);
  expect(await positions(orderId)).toEqual([...before, ...appended]);
  const reopened = await request(app).get('/api/orders/' + orderId).expect(200);
  expect(reopened.body.lineItems.filter((line: { status: string }) => line.status !== 'canceled')
    .map((line: { id: string }) => line.id)).toEqual([...moved.map(line => line.id), ...appended.map(line => line.id)]);
});

test('an explicit position and a child still use their existing positioning rules', async () => {
  const orderId = await createOrder();
  const [parent] = await insertLine(orderId, 12);
  await db.update(orderLineItems).set({ lineItemRole: 'parent' }).where(eq(orderLineItems.id, parent.id));
  const explicit = await addLine(orderId, { sortOrder: 3 });
  expect(explicit.body.sortOrder).toBe(3);
  const child = await addLine(orderId, { parentLineItemId: parent.id, lineItemRole: 'child' });
  expect(child.body).toMatchObject({ parentLineItemId: parent.id, lineItemRole: 'child', sortOrder: 0 });
  const appended = await addLine(orderId);
  expect(await positions(orderId)).toEqual([
    { id: child.body.id, sortOrder: 0 },
    { id: explicit.body.id, sortOrder: 3 },
    { id: parent.id, sortOrder: 12 },
    { id: appended.body.id, sortOrder: 13 },
  ]);
});

test('the standalone repository starts at zero and serializes simultaneous appends', async () => {
  const orderId = await createOrder();
  const repository = new OrdersRepository();
  const line = insertOrderLineItemSchema.parse({ orderId, productId, description: 'Standalone append', quantity: 1, unitPrice: 10, totalPrice: 10 });
  await Promise.all([repository.createOrderLineItem(line), repository.createOrderLineItem(line)]);
  expect((await positions(orderId)).map(item => item.sortOrder)).toEqual([0, 1]);
});
