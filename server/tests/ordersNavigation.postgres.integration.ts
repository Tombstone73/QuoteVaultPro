import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import express from 'express';
import supertest from 'supertest';
import { customers, fileDerivatives, fileRecords, orderAttachments, orders, orderStatusPills, organizations, users } from '@shared/schema';
import { db, pool } from '../db';
import { registerOrderRoutes } from '../routes/orders.routes';

const tenant = randomUUID();
const otherTenant = randomUUID();
const actor = randomUUID();
const customer = randomUUID();
const otherCustomer = randomUUID();
const active = randomUUID();
const second = randomUUID();
const retired = randomUUID();
const otherStatus = randomUUID();
const [firstOrder, secondOrder, retiredOrder, unassignedOrder, otherOrder] = Array.from({ length: 5 }, () => randomUUID());
const attachment = randomUUID();
const file = randomUUID();
const app = express();
const api = supertest(app);
const list = '/api/orders?page=1&pageSize=20&sortBy=orderNumber&sortDir=asc';
const ids = (page: { items: { id: string }[] }) => page.items.map(item => item.id);

beforeAll(async () => {
  await db.insert(organizations).values([tenant, otherTenant].map(id => ({ id, name: 'Orders filter fixture', slug: id })));
  await db.insert(users).values({ id: actor, email: actor + '@example.invalid' });
  await db.insert(customers).values([
    { id: customer, organizationId: tenant, companyName: 'Order filter customer' },
    { id: otherCustomer, organizationId: otherTenant, companyName: 'Other tenant customer' },
  ]);
  await db.insert(orderStatusPills).values([
    { id: active, organizationId: tenant, stateScope: 'open', key: 'ready', name: 'Ready' },
    { id: second, organizationId: tenant, stateScope: 'open', key: 'second', name: 'Second' },
    { id: retired, organizationId: tenant, stateScope: 'open', key: 'retired', name: 'Retired', isActive: false },
    { id: otherStatus, organizationId: otherTenant, stateScope: 'open', key: 'ready', name: 'Other tenant ready' },
  ]);
  await db.insert(orders).values([
    { id: firstOrder, orderNumber: '1', statusPillId: active },
    { id: secondOrder, orderNumber: '2', statusPillId: second },
    { id: retiredOrder, orderNumber: '3', statusPillId: retired },
    { id: unassignedOrder, orderNumber: '4', statusPillId: null },
  ].map(row => ({ ...row, organizationId: tenant, customerId: customer, createdByUserId: actor })));
  await db.insert(orders).values({
    id: otherOrder, orderNumber: '1', statusPillId: otherStatus, organizationId: otherTenant, customerId: otherCustomer, createdByUserId: actor,
  });
  await db.insert(fileRecords).values({
    id: file, organizationId: tenant, originalFilename: 'artwork.pdf', mimeType: 'application/pdf', sizeBytes: 1200, lifecycleState: 'stored_hot',
  });
  await db.insert(fileDerivatives).values({
    fileRecordId: file, derivativeType: 'preview', state: 'ready', objectKey: 'fixture/artwork.jpg', bucket: 'fixture',
  });
  await db.insert(orderAttachments).values({
    id: attachment, orderId: firstOrder, fileRecordId: file, fileName: 'artwork.pdf',
  });

  const staff: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, {
      organizationId: req.get('x-other-tenant') ? otherTenant : tenant,
      user: { id: actor, ...(req.get('x-portal') && { accountType: 'PORTAL_CUSTOMER' }) },
      orgRole: 'member',
    });
    next();
  };
  await registerOrderRoutes(app, { isAuthenticated: staff, tenantContext: staff, isAdmin: staff, isAdminOrOwner: staff });
});

afterAll(async () => { await pool.end(); });

test('saved status IDs are resolved against active tenant statuses before count and pagination', async () => {
  const subset = await api.get(list).query({ statusPillSelection: [active, retired, otherStatus].join(',') }).expect(200);
  expect(ids(subset.body)).toEqual([firstOrder]);
  expect(subset.body).toMatchObject({ totalCount: 1, effectiveStatusPillIds: [active] });

  for (const selection of ['', retired, otherStatus]) {
    const empty = await api.get(list + '&statusPillSelection=' + selection).expect(200);
    expect(empty.body).toMatchObject({ totalCount: 0, items: [], effectiveStatusPillIds: [] });
  }

  const all = await api.get(list).query({ statusPillSelection: [active, second, retired].join(',') }).expect(200);
  expect(ids(all.body)).toEqual([firstOrder, secondOrder, retiredOrder, unassignedOrder]);
  expect(all.body.effectiveStatusPillIds).toBeNull();
  expect(ids((await api.get(list).expect(200)).body)).toEqual(ids(all.body));

  const legacy = await api.get(list).query({ statusPillIds: [active, second, retired].join(',') }).expect(200);
  expect(ids(legacy.body)).toEqual([firstOrder, secondOrder, retiredOrder]);
  const switched = await api.get(list).query({ statusPillSelection: active }).set('x-other-tenant', '1').expect(200);
  expect(switched.body.items).toEqual([]);
});

test('optional list previews retain the legacy artwork identity without exposing another tenant', async () => {
  const core = await api.get(list).expect(200);
  expect(core.body.items[0].attachmentsSummary.previews).toEqual([]);
  const inline = await api.get(list).query({ includeThumbnails: 'true' }).expect(200);
  const path = '/api/orders/list-previews';
  const deferred = await api.get(path).query({ orderIds: [firstOrder, otherOrder].join(',') }).expect(200);
  expect(Object.keys(deferred.body)).toEqual([firstOrder]);
  expect(deferred.body[firstOrder].attachmentsSummary).toEqual(inline.body.items[0].attachmentsSummary);
  expect(deferred.body[firstOrder].attachmentsSummary.previews[0]).toMatchObject({
    id: attachment, fileRecordId: file, filename: 'artwork.pdf',
  });
  await api.get(path).query({ orderIds: firstOrder }).set('x-other-tenant', '1').expect(200, {});
  await api.get(path).query({ orderIds: firstOrder }).set('x-portal', '1').expect(403);
});
