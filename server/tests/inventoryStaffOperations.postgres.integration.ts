import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { eq } from 'drizzle-orm';
import { expect, jest, test } from '@jest/globals';
import { organizations, materials, inventoryAdjustments, inventoryReservations, users, userOrganizations, organizationAiSettings, customers, orders, products, orderLineItems } from '@shared/schema';
import { materialCsvSources, materialFamilies, materialFamilyVariantDimensions, materialVariantValues, materialReorderRequests, purchaseOrders, purchaseOrderPayments, purchaseOrderLineItems, vendors } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { registerOrganizationRoutes } from '../routes/organization.routes';
import { registerMaterialsImportExportRoutes } from '../routes/materialsImportExport.routes';
import { db } from '../db';
import { staffOperationsFor } from '../operations';
import { hasCurrentStaffMembership } from '../operations/currentStaffMembership';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerAssistantExecutionRoutes } from '../routes/assistantExecution.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { dispatchNativeGoFixture } from './helpers/nativeGoFixture';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';
import { tenantContext } from '../tenantContext';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || url !== process.env.DATABASE_URL || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable loopback PostgreSQL required');

const editorCsvHeader = [
  'Material ID', 'Name', 'SKU', 'Material Form', 'Category', 'Inventory Unit', 'Vendor Cost Unit', 'Consumption Unit',
  'Width', 'Height', 'Thickness', 'Thickness Unit', 'Color', 'Cost Per Unit', 'Stock Quantity', 'Min Stock Alert',
  'Is Active', 'Preferred Vendor ID', 'Vendor SKU', 'Vendor Cost Per Unit', 'Roll Length Ft', 'Cost Per Roll',
  'Edge Waste In Per Side', 'Lead Waste Ft', 'Tail Waste Ft',
].join(',');

async function inventoryAdministrationFixture() {
  const organizationId = randomUUID(), foreignOrg = randomUUID(), userId = randomUUID(), memberId = randomUUID(), otherAdmin = randomUUID();
  await db.insert(organizations).values([organizationId, foreignOrg].map(id => ({ id, slug: id, name: 'Inventory administration fixture' })));
  await db.insert(users).values([
    { id: userId, role: 'admin', lastActiveOrgId: organizationId },
    { id: memberId, role: 'employee' },
    { id: otherAdmin, role: 'admin' },
  ]);
  await db.insert(userOrganizations).values([
    { userId, organizationId, role: 'admin' }, { userId, organizationId: foreignOrg, role: 'owner' },
    { userId: memberId, organizationId, role: 'member' }, { userId: otherAdmin, organizationId, role: 'admin' },
  ]);
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });

  const authenticate: express.RequestHandler = (req, res, next) => {
    const profile = req.get('x-fixture-actor');
    if (profile === 'anonymous') return res.sendStatus(401);
    Object.assign(req, { user: { id: profile === 'member' ? memberId : profile === 'other-admin' ? otherAdmin : userId, role: profile === 'member' ? 'employee' : 'admin' } });
    next();
  };
  const adminOnly: express.RequestHandler = (req, res, next) => {
    if (!hasAdminOrOwnerOperationalRole(req.orgRole ?? '')) return res.sendStatus(403);
    next();
  };
  const app = express();
  app.use(express.json());
  const registry = staffOperationsFor(app);
  registry.useMembershipCheck(hasCurrentStaffMembership);
  const get = jest.spyOn(app, 'get'), post = jest.spyOn(app, 'post'), register = jest.spyOn(registry, 'register');
  const middleware = { isAuthenticated: authenticate, tenantContext, isAdmin: adminOnly };
  try {
    await registerOrderRoutes(app, { ...middleware, isAdminOrOwner: adminOnly });
    registerMaterialsImportExportRoutes(app, middleware);
    registerAssistantExecutionRoutes(app, middleware);
    const getMounts = get.mock.calls.filter(([path]) => typeof path === 'string' && path.startsWith('/api/materials/'));
    const importMounts = post.mock.calls.filter(([path]) => path === '/api/materials/import');
    const operationMounts = register.mock.calls.map(([operation]) => operation.id);
    return { app, registry, organizationId, foreignOrg, memberId, getMounts, importMounts, operationMounts, middleware,
      actor: { organizationId, userId, organizationRole: 'admin', permissions: ['assistant.internal_staff'] } };
  } finally {
    get.mockRestore();
    post.mockRestore();
    register.mockRestore();
  }
}

const boxMaterial = {
  materialForm: 'each' as const, type: 'each', inventoryUnit: 'each', consumptionUnit: 'each',
  costPerUnit: '2.5', stockQuantity: '3',
};

async function manualReservationFixture() {
  const fixture = await inventoryAdministrationFixture();
  const { app, registry, actor, organizationId, foreignOrg } = fixture;
  registerOrganizationRoutes(app, { ...fixture.middleware, requireOrgOwnerAdmin: fixture.middleware.isAdmin });
  const [customer, foreignCustomer] = await db.insert(customers).values([
    { organizationId, companyName: 'Reservation buyer' },
    { organizationId: foreignOrg, companyName: 'Foreign reservation buyer' },
  ]).returning();
  const [order, foreignOrder, otherOrder] = await db.insert(orders).values([customer, foreignCustomer, customer].map(buyer => ({
    organizationId: buyer.organizationId, customerId: buyer.id, createdByUserId: actor.userId, orderNumber: randomUUID(),
  }))).returning();
  const [roll, foreignRoll] = await db.insert(materials).values([organizationId, foreignOrg].map(org => ({
    organizationId: org, name: 'Reservation film', sku: 'RES-FILM', type: 'roll', materialForm: 'roll' as const,
    inventoryUnit: 'square_foot', consumptionUnit: 'linear_foot', width: '54', rollLengthFt: '150',
    edgeWasteInPerSide: '2', costPerUnit: '1', stockQuantity: '3',
  }))).returning();
  return {
    ...fixture, order, foreignOrder, otherOrder, roll, foreignRoll,
    path: `/api/orders/${order.id}/manual-reservations`,
    gateway: createCleanCapabilityGateway({ vision: false, staffOperations: registry }),
    policy: (mode: 'off' | 'enforced') => request(app).patch('/api/organization/preferences/inventory-policy').send({ mode }),
    reservations: () => db.select().from(inventoryReservations).where(eq(inventoryReservations.orderId, order.id)),
    assertInventoryUnchanged: async () => {
      expect(await db.select().from(materials).where(eq(materials.id, roll.id))).toEqual([roll]);
      expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, roll.id))).toEqual([]);
    },
  };
}

test('manual reservation HTTP and gateway share precise conversions, gate, and tenant scope without deducting stock', async () => {
  const f = await manualReservationFixture();
  const { app, registry, actor, order, roll, foreignOrder, foreignRoll, path } = f;
  const quantity = { materialId: roll.id, quantity: '10' };
  expect(f.operationMounts.filter(id => ['inventory.manualReservations', 'inventory.reserveManual', 'inventory.deleteManual'].includes(id)))
    .toEqual(['inventory.manualReservations', 'inventory.reserveManual', 'inventory.deleteManual']);
  await request(app).post(path).set('x-fixture-actor', 'anonymous').send(quantity).expect(401);
  await request(app).post(path).send(quantity).expect(409, {
    success: false, message: 'Inventory reservations are disabled for this organization.',
  });
  await f.policy('enforced').expect(200);
  await request(app).get(path).set('x-fixture-actor', 'member').expect(200, { success: true, data: [] });
  await request(app).post(path).set('x-fixture-actor', 'member').send(quantity).expect(403);
  await expect(registry.preview('inventory.reserveManual', { ...actor, userId: f.memberId, organizationRole: 'member' }, { ...quantity, orderId: order.id }))
    .rejects.toMatchObject({ status: 404, message: 'Staff operation unavailable' });
  await request(app).get(`/api/orders/${foreignOrder.id}/manual-reservations`).expect(404, { message: 'Order not found' });
  await request(app).post(path).send({ ...quantity, materialId: foreignRoll.id }).expect(404, { message: 'Material not found' });
  await expect(registry.preview('inventory.reserveManual', actor, { ...quantity, orderId: foreignOrder.id }))
    .rejects.toMatchObject({ status: 404, message: 'Order not found' });
  await request(app).post(path).send({ ...quantity, inputUom: 'each' }).expect(400, {
    message: 'This material does not have a configured conversion for those units.',
  });

  const review = await registry.preview('inventory.reserveManual', actor, { ...quantity, orderId: order.id });
  expect(review.preview.details).toMatchObject({
    before: '0.000000', after: '41.666667', reservationId: null,
    conversion: { baseUom: 'square_foot', inputUom: 'linear_foot', convertedQty: 41.666667 },
  });
  // The enforced gate currently allows a manual reservation even above on-hand stock.
  const { body } = await request(app).post(path).send(quantity).expect(200);
  expect(body.data).toMatchObject({ qty: '41.666667', uom: 'square_foot', sourceType: 'MANUAL', status: 'RESERVED', materialName: roll.name });
  expect(await registry.read('inventory.manualReservations', actor, { orderId: order.id }))
    .toEqual([{ ...body.data, createdAt: new Date(body.data.createdAt), updatedAt: new Date(body.data.updatedAt) }]);
  await request(app).get(path).expect(200, { success: true, data: [body.data] });
  await request(app).delete(`${path}/${body.data.id}`).set('x-fixture-actor', 'member').expect(403);
  await request(app).delete(`/api/orders/${f.otherOrder.id}/manual-reservations/${body.data.id}`).expect(404, { message: 'Manual reservation not found' });
  await db.update(orders).set({ canceledAt: new Date().toISOString() }).where(eq(orders.id, f.otherOrder.id));
  await request(app).post(`/api/orders/${f.otherOrder.id}/manual-reservations`).send(quantity)
    .expect(409, { message: 'Cannot reserve inventory for a canceled order.' });
  await f.assertInventoryUnchanged();
});

test('manual reservations serialize native writes and reject stale reviewed increments and repeated effects', async () => {
  const f = await manualReservationFixture();
  const { app, gateway, actor, order, roll, path } = f;
  await f.policy('enforced').expect(200);
  const input = { materialId: roll.id, quantity: 1, inputUom: 'sqft' };
  const stale = await dispatchNativeGoFixture(app, gateway, actor, 'inventory.reserveManual', { ...input, orderId: order.id });
  const [first, second] = await Promise.all([
    request(app).post(path).send(input).expect(200),
    request(app).post(path).send({ ...input, quantity: 2 }).expect(200),
  ]);
  expect(first.body.data.id).toBe(second.body.data.id);
  const id = first.body.data.id;
  expect(await f.reservations()).toMatchObject([{ id, qty: '3.000000', createdByUserId: actor.userId }]);
  await stale.go().expect(409);

  const confirmed = await dispatchNativeGoFixture(app, gateway, actor, 'inventory.reserveManual', { ...input, orderId: order.id });
  const responses = await Promise.all([confirmed.go(), confirmed.go()]);
  expect(responses.some(response => response.status === 200)).toBe(true);
  expect(responses.every(response => [200, 409].includes(response.status))).toBe(true);
  expect(await f.reservations()).toMatchObject([{ id, qty: '4.000000', createdByUserId: actor.userId }]);
  const remove = await dispatchNativeGoFixture(app, gateway, actor, 'inventory.deleteManual', { orderId: order.id, reservationId: id });
  await remove.go().expect(200);
  expect([200, 409]).toContain((await remove.go()).status);
  await request(app).delete(`${path}/${id}`).expect(404, { message: 'Manual reservation not found' });
  expect(await f.reservations()).toEqual([]);
  await f.assertInventoryUnchanged();
});

test('manual reservation rollback and selective deletion preserve released and PBV2 history', async () => {
  const f = await manualReservationFixture();
  const { app, registry, actor, order, roll, path } = f;
  await f.policy('enforced').expect(200);
  const input = { orderId: order.id, materialId: roll.id, quantity: 1, inputUom: 'sqft' };
  await expect(db.transaction(async tx => {
    await registry.execute('inventory.reserveManual', actor, input, tx);
    throw new Error('abort manual reservation');
  })).rejects.toThrow('abort manual reservation');
  expect(await f.reservations()).toEqual([]);

  const core = { organizationId: actor.organizationId, orderId: order.id, sourceKey: roll.sku, uom: 'square_foot', qty: '1.000000' };
  const [released, derived] = await db.insert(inventoryReservations).values([
    { ...core, sourceType: 'MANUAL', status: 'RELEASED' },
    { ...core, sourceType: 'PBV2_MATERIAL', status: 'RESERVED' },
  ]).returning();
  const native = await request(app).post(path).send(input).expect(200);
  const reservationId = native.body.data.id;
  expect(reservationId).not.toBe(released.id);
  await request(app).delete(`${path}/${derived.id}`).expect(404);
  await expect(db.transaction(async tx => {
    await registry.execute('inventory.deleteManual', actor, { orderId: order.id, reservationId }, tx);
    throw new Error('abort manual deletion');
  })).rejects.toThrow('abort manual deletion');
  await request(app).get(path).expect(200).expect(({ body }) => {
    expect(body.data).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: released.id, status: 'RELEASED' }),
      expect.objectContaining({ id: reservationId, status: 'RESERVED' }),
    ]));
  });

  const [duplicate] = await db.insert(inventoryReservations).values({ ...core, sourceType: 'MANUAL', status: 'RESERVED' }).returning();
  await request(app).post(path).send(input).expect(409, { message: 'Ambiguous active manual reservation; reconcile existing rows first' });
  await request(app).delete(`${path}/${duplicate.id}`).expect(200, { success: true, deletedCount: 1 });
  await request(app).delete(`${path}/${reservationId}`).expect(200, { success: true, deletedCount: 1 });
  expect(await f.reservations()).toEqual(expect.arrayContaining([released, derived]));
  expect(await f.reservations()).toHaveLength(2);
  const next = await request(app).post(path).send(input).expect(200);
  await request(app).post(`/api/orders/${order.id}/inventory/release`).expect(200);
  const rows = await f.reservations();
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(expect.arrayContaining([
    released,
    expect.objectContaining({ id: derived.id, status: 'RELEASED', qty: '1.000000' }),
    expect.objectContaining({ id: next.body.data.id, status: 'RELEASED', qty: '1.000000' }),
  ]));
  await f.assertInventoryUnchanged();
});

test('Material editor CSV mounts once and preserves download bytes, admin permissions, and tenant scope', async () => {
  const { app, registry, actor, organizationId, foreignOrg, memberId, getMounts, importMounts, operationMounts, middleware } = await inventoryAdministrationFixture();
  const [box, foreign] = await db.insert(materials).values([
    { ...boxMaterial, organizationId, name: 'Box, "QA"', sku: 'QA-BOX', isActive: false },
    { ...boxMaterial, organizationId: foreignOrg, name: 'Foreign box', sku: 'QA-BOX' },
  ]).returning();
  const csvPaths = ['/api/materials/csv-template', '/api/materials/export'];
  expect(getMounts.filter(([path]) => csvPaths.includes(String(path)))).toEqual(csvPaths.map(path =>
    [path, middleware.isAuthenticated, middleware.tenantContext, middleware.isAdmin, expect.any(Function)]));
  expect(getMounts.map(([path]) => path).slice(0, 4)).toEqual([...csvPaths, '/api/materials/low-stock', '/api/materials/:id']);
  expect(importMounts).toEqual([['/api/materials/import', middleware.isAuthenticated, middleware.tenantContext, middleware.isAdmin, expect.any(Function)]]);
  for (const operationId of ['materials.csvTemplate', 'materials.exportLegacy', 'materials.importCsv']) {
    expect(operationMounts.filter(id => id === operationId)).toEqual([operationId]);
  }
  for (const path of csvPaths) {
    await request(app).get(path).set('x-fixture-actor', 'anonymous').expect(401);
    await request(app).get(path).set('x-fixture-actor', 'member').set('x-organization-id', organizationId).expect(403);
  }
  await request(app).post('/api/materials/import').set('x-fixture-actor', 'member').set('x-organization-id', organizationId).send({}).expect(403);
  await request(app).get(csvPaths[1]).set('x-fixture-actor', 'member').set('x-organization-id', foreignOrg).expect(403);
  await expect(registry.read('materials.exportLegacy', { ...actor, userId: memberId, organizationRole: 'member' }, {})).rejects.toThrow();
  const template = await request(app).get(csvPaths[0]).expect(200).expect('Content-Type', /text\/csv/)
    .expect('Content-Disposition', 'attachment; filename="material-import-template.csv"');
  expect(template.text).toBe(editorCsvHeader + '\r\n' + [
    '', '13oz Vinyl', 'VINYL-13OZ', 'roll', 'Vinyl', 'square_foot', 'square_foot', 'square_foot', '54', '', '', 'mil',
    'White', '0.2500', '0', '0', 'true', '', '', '', '150', '225.00', '0', '0', '0',
  ].join(','));
  expect(await registry.read('materials.csvTemplate', actor, {})).toBe(template.text);
  const exported = await request(app).get(csvPaths[1]).expect(200).expect('Content-Type', /text\/csv/)
    .expect('Content-Disposition', 'attachment; filename="materials.csv"');
  expect(exported.text).toBe(editorCsvHeader + '\r\n' + [
    box.id, '"Box, ""QA"""', 'QA-BOX', 'each', '', 'each', '', 'each', '', '', '', '', '',
    '2.5000', '3.000000', '0.00', 'false', '', '', '', '', '', '', '0.00', '0.00',
  ].join(','));
  expect(await registry.read('materials.exportLegacy', actor, {})).toBe(exported.text);
  const foreignExport = await request(app).get(csvPaths[1]).set('x-organization-id', foreignOrg).expect(200);
  expect(foreignExport.text).toContain(foreign.id);
  expect(foreignExport.text).not.toContain(box.id);
});

test('Material editor CSV dry run and reviewed execution preserve row reports, savepoints, and family membership', async () => {
  const { app, registry, actor, organizationId, foreignOrg } = await inventoryAdministrationFixture();
  const [family] = await db.insert(materialFamilies).values({ organizationId, name: 'Packaging fixture' }).returning();
  const [box, foreign] = await db.insert(materials).values([
    { ...boxMaterial, organizationId, materialFamilyId: family.id, name: 'Existing box', sku: 'QA-EXISTING' },
    { ...boxMaterial, organizationId: foreignOrg, name: 'Foreign box', sku: 'QA-FOREIGN' },
  ]).returning();
  const csvData = [
    'Material ID,Name,SKU,Material Form,Inventory Unit,Consumption Unit,Cost Per Unit,Stock Quantity',
    `${box.id},Updated box,QA-EXISTING,each,each,each,4.25,8`,
    ',Duplicate SKU,QA-EXISTING,each,each,each,3,11',
    ',,QA-INVALID,each,each,each,3,11',
    `${foreign.id},Foreign overwrite,QA-FOREIGN,each,each,each,3,11`,
    ',Following valid row,QA-FOLLOW,each,each,each,1.75,6',
  ].join('\n');
  const response = await request(app).post('/api/admin/data/materials/import/source').send({ csvData, sourceFilename: 'material-editor.csv' }).expect(201);
  const sourceId = response.body.data.sourceId;
  const op = 'materials.importCsv';
  const localRows = () => db.select().from(materials).where(eq(materials.organizationId, organizationId)).orderBy(materials.sku);
  const messages = [
    { row: 4, message: 'Name, SKU, Material Form, Inventory Unit, and Consumption Unit are required.' },
    { row: 5, message: 'Material not found' },
  ];
  await request(app).post('/api/materials/import').set('x-organization-id', foreignOrg).send({ sourceId }).expect(404);
  await request(app).post('/api/materials/import').set('x-fixture-actor', 'other-admin').set('x-organization-id', organizationId).send({ sourceId }).expect(404);
  const dry = await request(app).post('/api/materials/import').send({ sourceId, dryRun: true }).expect(200);
  expect(dry.body).toEqual({ message: 'Material import validated', imported: { created: 2, updated: 1, skipped: 1 }, errors: messages });
  expect(await localRows()).toEqual([box]);

  const reviewed = await registry.preview(op, actor, { sourceId });
  expect(reviewed.preview.details).toMatchObject({ source: { sourceId, filename: 'material-editor.csv' },
    changes: [{ row: 2, materialId: box.id }, { row: 3, materialId: null }, { row: 6, materialId: null }], errors: messages, dryRun: false });
  await expect(db.transaction(async tx => {
    const result = await registry.execute(op, actor, { sourceId }, tx);
    expect(result).toMatchObject({ imported: { created: 1, updated: 1, skipped: 1 }, errors: [...messages, { row: 3, message: expect.any(String) }] });
    throw new Error('fixture rollback');
  })).rejects.toThrow('fixture rollback');
  expect(await localRows()).toEqual([box]);
  expect((await registry.preview(op, actor, { sourceId })).revision).toBe(reviewed.revision);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const approved = await dispatchNativeGoFixture(app, gateway, actor, op, { sourceId });
  await approved.go().expect(200);
  const saved = await localRows();
  expect(saved).toMatchObject([
    { id: box.id, name: 'Updated box', sku: 'QA-EXISTING', materialFamilyId: family.id, costPerUnit: '4.2500', stockQuantity: '8.000000' },
    { name: 'Following valid row', sku: 'QA-FOLLOW', materialFamilyId: null, costPerUnit: '1.7500', stockQuantity: '6.000000' },
  ]);
  expect(await db.select().from(materials).where(eq(materials.id, foreign.id))).toEqual([foreign]);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.organizationId, organizationId))).toEqual([]);
  await approved.go().expect(200);
  expect(await localRows()).toEqual(saved);
});

test('malformed Material editor CSV rolls back replacement of the staged original', async () => {
  const { app, actor, organizationId } = await inventoryAdministrationFixture();
  const valid = 'Name,SKU,Material Form,Inventory Unit,Consumption Unit,Cost Per Unit\nBox,QA-VALID,each,each,each,2';
  const source = await request(app).post('/api/admin/data/materials/import/source').send({ csvData: valid }).expect(201);
  const invalid = await request(app).post('/api/materials/import').send({ csvData: valid + '\n"Unterminated' }).expect(400);
  expect(invalid.body).toMatchObject({ error: 'CSV parsing failed', errors: expect.arrayContaining([expect.any(String)]) });
  expect(await db.select({ id: materialCsvSources.id, userId: materialCsvSources.userId, csvText: materialCsvSources.csvText })
    .from(materialCsvSources).where(eq(materialCsvSources.organizationId, organizationId)))
    .toEqual([{ id: source.body.data.sourceId, userId: actor.userId, csvText: valid }]);
  expect(await db.select().from(materials).where(eq(materials.organizationId, organizationId))).toEqual([]);
});

test('Material Family lifecycle and variant writes preserve tenant boundaries and concrete stock', async () => {
  const { app, registry, actor, organizationId, foreignOrg, operationMounts } = await inventoryAdministrationFixture();
  expect(operationMounts.filter(id => id.startsWith('materialFamilies.'))).toEqual([
    'materialFamilies.list', 'materialFamilies.get', 'materialFamilies.create', 'materialFamilies.createWithVariants',
    'materialFamilies.update', 'materialFamilies.addDimension', 'materialFamilies.updateDimension',
    'materialFamilies.removeDimension', 'materialFamilies.assign', 'materialFamilies.createVariant',
  ]);
  const familyPaths = app._router.stack.flatMap(({ route }: { route?: { path: string | string[]; methods: Record<string, boolean> } }) =>
    route && typeof route.path === 'string' && (route.path.startsWith('/api/material-families') || route.path === '/api/materials/:id/family')
      ? [Object.keys(route.methods).join(',') + ' ' + route.path] : []);
  expect(familyPaths).toEqual([
    'get /api/material-families', 'get /api/material-families/:id', 'post /api/material-families',
    'patch /api/material-families/:id', 'post /api/material-families/:id/dimensions',
    'patch /api/material-families/:familyId/dimensions/:dimensionId', 'delete /api/material-families/:familyId/dimensions/:dimensionId',
    'put /api/materials/:id/family', 'post /api/material-families/:id/variants',
  ]);
  const createFamily = () => request(app).post('/api/material-families').send({ name: 'Synthetic family' });
  await createFamily().set('x-fixture-actor', 'member').set('x-organization-id', organizationId).expect(403);
  const familyId = (await createFamily().expect(201)).body.data.id;
  await createFamily().expect(409);
  await request(app).patch(`/api/material-families/${familyId}`).set('x-organization-id', foreignOrg).send({ name: 'Foreign overwrite' }).expect(404);

  const dimensionPath = `/api/material-families/${familyId}/dimensions`;
  const addDimension = () => request(app).post(dimensionPath).send({ key: 'finish', displayName: 'Finish' });
  const dimensionId = (await addDimension().expect(201)).body.data.id;
  await addDimension().expect(409);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const rename = await dispatchNativeGoFixture(app, gateway, actor, 'materialFamilies.updateDimension', { familyId, dimensionId, displayName: 'Surface', sortOrder: 3 });
  await rename.go().expect(200);
  const [dimension] = await db.select().from(materialFamilyVariantDimensions).where(eq(materialFamilyVariantDimensions.id, dimensionId));
  expect(dimension).toMatchObject({ displayName: 'Surface', sortOrder: 3 });

  const material = { name: 'Synthetic sheet', sku: 'QA-FAMILY-01', materialForm: 'each', inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: 2.5, stockQuantity: 7 };
  const createVariant = (sku: string, value: string) => request(app).post(`/api/material-families/${familyId}/variants`)
    .send({ material: { ...material, sku }, values: [{ dimensionId, value }] });
  const variant = (await createVariant(material.sku, 'Matte').expect(201)).body.data.material;
  expect(variant).toMatchObject({ materialFamilyId: familyId, stockQuantity: '7.000000', costPerUnit: '2.5000' });
  const duplicate = await createVariant('QA-FAILED-01', ' matte ').expect(409);
  expect(duplicate.body.code).toBe('DUPLICATE_VARIANT');
  const inUse = await request(app).delete(`${dimensionPath}/${dimensionId}`).expect(409);
  expect(inUse.body.code).toBe('DIMENSION_IN_USE');
  const patchFamily = () => request(app).patch(`/api/material-families/${familyId}`);
  await patchFamily().send({ isActive: false }).expect(200);
  expect((await createVariant('QA-FAILED-02', 'Gloss').expect(409)).body.code).toBe('FAMILY_INACTIVE');
  const assignment = () => request(app).put(`/api/materials/${variant.id}/family`);
  await assignment().set('x-organization-id', foreignOrg).send({ familyId: null }).expect(404);
  expect((await request(app).get(`/api/material-families/${familyId}`).expect(200)).body.data).toMatchObject({ id: familyId, isActive: false });
  await assignment().send({ familyId: null }).expect(200);
  await request(app).delete(`${dimensionPath}/${dimensionId}`).expect(200);
  const saved = await db.select().from(materials).where(eq(materials.organizationId, organizationId));
  expect(saved).toMatchObject([{ id: variant.id, materialFamilyId: null, stockQuantity: '7.000000', costPerUnit: '2.5000' }]);
  expect(await db.select().from(materialVariantValues).where(eq(materialVariantValues.organizationId, organizationId))).toEqual([]);
  expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.organizationId, organizationId))).toEqual([]);
});

test('native adjustment, review revision and rollback use one stock ledger; foreign targets and staff writes denied', async () => {
  const organizationId = randomUUID(), other = randomUUID(), userId = randomUUID();
  await db.insert(organizations).values([organizationId, other].map(id => ({ id, slug: id, name: 'Inventory test' })));
  await db.insert(users).values({ id: userId, role: 'admin' });
  await db.insert(userOrganizations).values({ userId, organizationId, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const [local, foreign] = await db.insert(materials).values([organizationId, other].map(organizationId => ({ organizationId, name: 'Boxes', sku: 'boxes', type: 'each', materialForm: 'each' as const, inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: '1', stockQuantity: '10' }))).returning();
  const actor = { organizationId, userId, permissions: ['assistant.internal_staff'], organizationRole: 'admin' };
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, role: 'admin' } }); next(); };
  const app = express(); app.use(express.json());
  await registerOrderRoutes(app, { isAuthenticated: identity, tenantContext: identity, isAdmin: identity, isAdminOrOwner: identity });
  registerOrganizationRoutes(app, { isAuthenticated: identity, tenantContext: identity, requireOrgOwnerAdmin: identity });
  registerMaterialsImportExportRoutes(app, { isAuthenticated: identity, tenantContext: identity, isAdmin: identity });
  registerAssistantExecutionRoutes(app, { isAuthenticated: identity, tenantContext: identity });
  const registry = staffOperationsFor(app), adjustment = { adjustmentMode: 'set_quantity', quantity: 8, reason: 'miscount' };
  const args = { materialId: local.id, ...adjustment };
  await expect(registry.preview('inventory.adjust', { ...actor, organizationRole: 'employee' }, args)).rejects.toThrow();
  await expect(registry.preview('inventory.adjust', actor, { ...args, materialId: foreign.id })).rejects.toMatchObject({ status: 404 });
  const first = await registry.preview('inventory.adjust', actor, args);
  expect(first.preview.details).toMatchObject({ quantityBefore: 10, quantityAfter: 8, quantityDelta: -2 });
  expect(first.effects.length).toBe(2);
  await expect(db.transaction(async tx => { await registry.execute('inventory.adjust', actor, args, tx); throw new Error('rollback'); })).rejects.toThrow('rollback');
  const movements = () => db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, local.id));
  expect(await movements()).toHaveLength(0);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const stale = await dispatchNativeGoFixture(app, gateway, actor, 'inventory.adjust', args);
  const { body } = await request(app).post(`/api/materials/${local.id}/adjust`).send(adjustment).expect(200);
  expect(Number(body.data.quantityAfter)).toBe(8);
  expect(await movements()).toHaveLength(1);
  expect((await registry.preview('inventory.adjust', actor, args)).revision).not.toBe(first.revision);
  expect((await stale.go()).status).not.toBe(200);
  expect(await movements()).toHaveLength(1);
  const valid = await dispatchNativeGoFixture(app, gateway, actor, 'inventory.adjust', { ...args, quantity: 5 });
  await valid.go().expect(200); await valid.go();
  expect(await movements()).toHaveLength(2);
  const [saved] = await db.select().from(materials).where(eq(materials.id, local.id));
  expect(Number(saved.stockQuantity)).toBe(5);
  const family = await request(app).post('/api/material-families').send({ name: 'Boxes family', dimensions: [{ key: 'size', displayName: 'Size' }] }).expect(201);
  const renamed = await request(app).patch(`/api/material-families/${family.body.data.id}`).send({ name: 'Box sizes' }).expect(200);
  expect(renamed.body.data.name).toBe('Box sizes');
  const familyId = family.body.data.id, dimensionId = family.body.data.dimensions[0].id;
  const material = { name: 'Packaging', sku: 'PKG', materialForm: 'each', inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: 2.25, stockQuantity: 6 };
  const batchInput=(name:string)=>({name,dimensions:[{key:'size',displayName:'Size'}],variants:['Small','Small','Large'].map((value,i)=>({material:{...material,name:`${name} ${i}`,sku:`${name}-${i}`},values:[{dimensionKey:'size',value}]}))});
  const nativeBatch=await request(app).post('/api/material-families').send(batchInput('native')).expect(207);
  expect(nativeBatch.body.data).toMatchObject({status:'partially_failed',created:[{name:'native 0'}],failure:{row:2},notAttempted:1});
  const op='materialFamilies.createWithVariants',argsForGo=batchInput('chat');
  await expect(registry.preview(op,{...actor,organizationRole:'employee'},argsForGo)).rejects.toThrow();
  const rollbackBatch=batchInput('rollback');
  await expect(db.transaction(async tx=>{await registry.execute(op,actor,rollbackBatch,tx);throw new Error('abort batch');})).rejects.toThrow('abort batch');
  const approvedBatch=await dispatchNativeGoFixture(app,gateway,actor,op,argsForGo);
  const receipt=await approvedBatch.go().expect(200);
  expect(JSON.stringify(receipt.body)).toContain('1 of 3 variants');
  expect(JSON.stringify(receipt.body)).toContain('partially_failed');
  const replayBatch=await approvedBatch.go().expect(200);
  expect(JSON.stringify(replayBatch.body)).toContain('1 of 3 variants');
  const badToken=await approvedBatch.go({confirmationToken:'invalid-but-not-a-replay-token'});
  expect(badToken.status).not.toBe(200);
  const complete=batchInput('complete'); complete.variants.splice(1,1);
  const all=await dispatchNativeGoFixture(app,gateway,actor,op,complete);
  expect(JSON.stringify((await all.go().expect(200)).body)).toContain('2 of 2 variants');
  const savedBatchRows=await db.select().from(materials).where(eq(materials.organizationId,organizationId));
  expect(savedBatchRows.filter(m=>/^(native|chat|rollback) /.test(m.name)).map(m=>m.name).sort()).toEqual(['chat 0','native 0']);
  const offerings=(await gateway.listAuthorized(actor)).entries.map(e=>e.name);
  expect(offerings).not.toContain('materials.prepare_action');
  expect(offerings).toEqual(expect.arrayContaining(['materials.create','materialFamilies.create','materialFamilies.createVariant','materialFamilies.assign',op]));
  const goMaterial={name:'Ink',sku:'NATIVE-INK',materialForm:'liquid',purchaseUnit:'liter',vendorCostPerUnit:130,stockQuantity:10};
  const createInk=await dispatchNativeGoFixture(app,gateway,actor,'materials.create',{material:goMaterial});
  await createInk.go().expect(200);
  const getLocal=()=>db.select().from(materials).where(eq(materials.organizationId,organizationId));
  const ink=(await getLocal()).find(m=>m.sku==='NATIVE-INK')!;
  expect(Number(ink.costPerUnit)).toBeCloseTo(.13);
  const goVariant=await dispatchNativeGoFixture(app,gateway,actor,'materialFamilies.createVariant',{familyId,values:[{dimensionId,value:'GO'}],material:{...material,sku:'GO-VAR',name:'GO variant'}});
  await goVariant.go().expect(200);
  const goAssign=await dispatchNativeGoFixture(app,gateway,actor,'materialFamilies.assign',{familyId,materialId:ink.id,values:[{dimensionId,value:'Ink'}]});
  await goAssign.go().expect(200);
  expect((await getLocal()).find(m=>m.id===ink.id)?.materialFamilyId).toBe(familyId);
  // A v1 saved confirmation still rebuilds the legacy shape, not a new native review.
  const {createMaterialActionExecutionCommand}=await import('../services/assistant/execution/materialActionsCommands');
  const historical=createMaterialActionExecutionCommand('materials.create_family');
  const scope={...actor,environment:'test',permissions:['assistant.materials.create_family']};
  const oldInput={action:'materials.create_family',family:{name:'old saved family',dimensions:[{key:'size',displayName:'Size'}]},variants:[]};
  const legacyReview=await historical.buildPreview({scope,arguments:oldInput,context:approvedBatch.context});
  const oldPlan={sanitizedArguments:legacyReview.arguments,id:randomUUID(),correlationId:randomUUID(),idempotencyKey:randomUUID()} as Parameters<typeof historical.execute>[0]['plan'];
  expect(await historical.revalidate({scope,plan:oldPlan})).toMatchObject({valid:true});
  expect(await historical.execute({scope,plan:oldPlan})).toMatchObject({status:'succeeded'});
  await request(app).put(`/api/materials/${ink.id}/family`).send({familyId:null}).expect(200);
  const addedVariant=(await getLocal()).find(m=>m.sku==='GO-VAR')!;
  await request(app).put(`/api/materials/${addedVariant.id}/family`).send({familyId:null}).expect(200);
  const create = await registry.preview('materials.create', actor, { material });
  expect(create.preview.details).toMatchObject({ action: 'create', fields: { stockQuantity: 6, costPerUnit: 2.25 } });
  const newMaterial = await request(app).post('/api/materials').send(material).expect(200);
  const edit = await request(app).patch(`/api/materials/${newMaterial.body.data.id}`).send({ costPerUnit: 3.5 }).expect(200);
  expect(Number(edit.body.data.costPerUnit)).toBe(3.5);
  const variant = await request(app).post(`/api/material-families/${familyId}/variants`).send({ material: { ...material, name: 'Small package', sku: 'PKG-S' }, values: [{ dimensionId, value: 'Small' }] }).expect(201);
  expect(Number(variant.body.data.material.stockQuantity)).toBe(6);
  await request(app).put(`/api/materials/${variant.body.data.material.id}/family`).send({ familyId: null }).expect(200);
  await request(app).put(`/api/materials/${local.id}/family`).send({ familyId, values: [{ dimensionId, value: 'Large' }] }).expect(200);
  await request(app).delete(`/api/material-families/${familyId}/dimensions/${dimensionId}`).expect(409);
  await request(app).put(`/api/materials/${local.id}/family`).send({ familyId: null }).expect(200);
  await request(app).delete(`/api/material-families/${familyId}/dimensions/${dimensionId}`).expect(200);
  const copy = await request(app).post(`/api/materials/${local.id}/duplicate`).expect(200);
  expect(Number(copy.body.data.stockQuantity)).toBe(0);
  const reorder = await request(app).post(`/api/materials/${local.id}/reorder-requests`).send({ requestedQuantity: 4 }).expect(200);
  await request(app).post(`/api/material-reorder-requests/${reorder.body.data.id}/mark-ordered`).expect(200);
  await request(app).post(`/api/material-reorder-requests/${reorder.body.data.id}/cancel`).expect(200);
  const [customer] = await db.insert(customers).values({ organizationId, companyName: 'Boxes buyer' }).returning();
  const [order] = await db.insert(orders).values({ organizationId, customerId: customer.id, createdByUserId: userId, orderNumber: randomUUID() }).returning();
  await request(app).patch('/api/organization/preferences/inventory-policy').send({ mode: 'advisory' }).expect(200);
  await request(app).post(`/api/orders/${order.id}/inventory/reserve`).expect(200);
  const reserved = await request(app).post(`/api/orders/${order.id}/manual-reservations`).send({ materialId: local.id, quantity: 2 }).expect(200);
  expect(Number(reserved.body.data.qty)).toBe(2);
  await request(app).delete(`/api/orders/${order.id}/manual-reservations/${reserved.body.data.id}`).expect(200);
  const [product] = await db.insert(products).values({ organizationId, name: 'Box printing', description: 'QA', requiresProductionJob: true, workflowIntent: 'standard_production', isActive: true }).returning();
  await db.insert(orderLineItems).values({ orderId: order.id, productId: product.id, materialId: local.id, requiresInventory: true, description: 'Box print', quantity: 2, unitPrice: '1', totalPrice: '2' });
  const deduction = await registry.preview('inventory.deductOrder', actor, { orderId: order.id });
  expect(deduction.preview.details).toMatchObject({ steps: [{ quantity: 2, stockBefore: '5.000000', stockAfter: '3.00' }] });
  const applied = await request(app).post(`/api/orders/${order.id}/deduct-inventory`).expect(200); expect(applied.body.deductionResult.deductedCount).toBe(1);
  const repeated = await request(app).post(`/api/orders/${order.id}/deduct-inventory`).expect(200); expect(repeated.body.deductionResult.deductedCount).toBe(0);
  const [afterDeduction] = await db.select().from(materials).where(eq(materials.id, local.id)); expect(Number(afterDeduction.stockQuantity)).toBe(3);
  await request(app).delete(`/api/materials/${newMaterial.body.data.id}`).expect(200);
  const legacy = 'Name,SKU,Material Form,Inventory Unit,Consumption Unit,Cost Per Unit,Stock Quantity\nLegacy Box,LEG,each,each,each,2,4';
  const legacyWrite = jest.spyOn(registry, 'execute'), legacyRead = jest.spyOn(registry, 'read');
  const dry = await request(app).post('/api/materials/import').send({ csvData: legacy, dryRun: true }).expect(200); expect(dry.body.imported.created).toBe(1);
  expect((await db.select().from(materials).where(eq(materials.organizationId, organizationId))).some(m => m.sku === 'LEG')).toBe(false);
  const direct = await request(app).post('/api/materials/import').send({ csvData: legacy }).expect(200); expect(direct.body.imported.created).toBe(1);
  expect(legacyWrite.mock.calls.map(([id]) => id)).toEqual(['materials.importCsv', 'materials.importCsv']);
  expect((await request(app).get('/api/materials/export').expect(200)).text).toContain('Legacy Box');
  await request(app).get('/api/materials/csv-template').expect(200);
  expect(legacyRead.mock.calls.map(([id]) => id)).toEqual(['materials.exportLegacy', 'materials.csvTemplate']);
});

test('reorder receipt compares native and confirmed stock movements without receiving or paying a PO', async () => {
  const organizationId = randomUUID(), userId = randomUUID();
  await db.insert(organizations).values({ id: organizationId, slug: organizationId, name: 'Receipt fixture' });
  await db.insert(users).values({ id: userId, role: 'admin' });
  await db.insert(userOrganizations).values({ userId, organizationId, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const actor = { organizationId, userId, permissions: ['assistant.internal_staff'], organizationRole: 'admin' };
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, role: 'admin' } }); next(); };
  const app = express(); app.use(express.json());
  await registerOrderRoutes(app, { isAuthenticated: identity, tenantContext: identity, isAdmin: identity, isAdminOrOwner: identity });
  registerAssistantExecutionRoutes(app, { isAuthenticated: identity, tenantContext: identity });
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const [vendor] = await db.insert(vendors).values({ organizationId, name: 'Receipt vendor' }).returning();
  const [po] = await db.insert(purchaseOrders).values({ organizationId, vendorId: vendor.id, status: 'sent', poNumber: 'PO-1', issueDate: new Date(), createdByUserId: userId }).returning();
  const op = 'inventory.receiveReorder';
  for (const transport of ['native', 'GO']) {
    const [material] = await db.insert(materials).values({ organizationId, name: transport, sku: transport, type: 'each', materialForm: 'each', inventoryUnit: 'each', consumptionUnit: 'each', costPerUnit: '1', stockQuantity: '10' }).returning();
    const [line] = await db.insert(purchaseOrderLineItems).values({ purchaseOrderId: po.id, materialId: material.id, description: transport, quantityOrdered: '8', unitCost: '1', lineTotal: '8' }).returning();
    const [reorder] = await db.insert(materialReorderRequests).values({ organizationId, materialId: material.id, requestedQuantity: '8', vendorId: vendor.id, notes: 'Original note' }).returning();
    const args = { requestId: reorder.id, receivedQuantity: 2.25 }, path = `/api/material-reorder-requests/${reorder.id}/receive`;
    if (transport === 'native') {
      await request(app).post(path).send({ receivedQuantity: 0 }).expect(400);
      const responses = await Promise.all([1, 2].map(() => request(app).post(path).send({ receivedQuantity: '2.25', extra: 'ignored' })));
      expect(responses.map(r => r.status).sort()).toEqual([200, 400]);
      expect(responses.find(r => r.status === 200)?.body).toMatchObject({ success: true, message: 'Reorder request received', data: { reorderRequest: { id: reorder.id }, adjustment: { reorderRequestId: reorder.id } } });
      expect(responses.find(r => r.status === 400)?.body).toEqual({ error: 'Only requested or ordered reorder requests can be received' });
    } else {
      await expect(registry.preview(op, { ...actor, organizationRole: 'employee' }, args)).rejects.toThrow();
      await expect(registry.preview(op, { ...actor, organizationId: randomUUID() }, args)).rejects.toMatchObject({ status: 404 });
      const staleRequest = await dispatchNativeGoFixture(app, gateway, actor, op, args);
      await request(app).post(`/api/material-reorder-requests/${reorder.id}/mark-ordered`).expect(200);
      await staleRequest.go().expect(409);
      const staleStock = await dispatchNativeGoFixture(app, gateway, actor, op, args);
      await db.update(materials).set({ stockQuantity: '11' }).where(eq(materials.id, material.id));
      await staleStock.go().expect(409);
      await db.update(materials).set({ stockQuantity: '10' }).where(eq(materials.id, material.id));
      const review = await dispatchNativeGoFixture(app, gateway, actor, op, args);
      expect((await review.go({ confirmationToken: 'not-the-reviewed-token' })).status).not.toBe(200);
      expect(await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.reorderRequestId, reorder.id))).toHaveLength(0);
      await review.go().expect(200); await review.go().expect(200);
    }
    const [saved] = await db.select().from(materialReorderRequests).where(eq(materialReorderRequests.id, reorder.id));
    expect(saved).toMatchObject({ status: 'received', requestedQuantity: '8.00', receivedQuantity: '2.25', receivedByUserId: userId, receivedAt: expect.any(Date), notes: 'Original note' });
    const ledger = await db.select().from(inventoryAdjustments).where(eq(inventoryAdjustments.materialId, material.id));
    expect(ledger).toMatchObject([{ userId, reorderRequestId: reorder.id, movementType: 'receipt', type: 'reorder_receipt', reason: 'reorder_received', notes: null, quantityChange: '2.250000', quantityBefore: '10.000000', quantityAfter: '12.250000' }]);
    const [stock] = await db.select().from(materials).where(eq(materials.id, material.id));
    expect(Number(stock.stockQuantity)).toBe(12.25);
    expect(await db.select().from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.id, line.id))).toEqual([line]);
  }
  expect(await db.select().from(purchaseOrders).where(eq(purchaseOrders.organizationId, organizationId))).toEqual([po]);
  expect(await db.select().from(purchaseOrderPayments).where(eq(purchaseOrderPayments.organizationId, organizationId))).toEqual([]);
});

test('native material import source and batch commit bind original, costs, stock and replay', async () => {
  const organizationId = randomUUID(), other = randomUUID(), userId = randomUUID();
  await db.insert(organizations).values([organizationId, other].map(id => ({ id, slug: id, name: 'CSV test' })));
  await db.insert(users).values({ id: userId, role: 'admin' });
  await db.insert(userOrganizations).values({ userId, organizationId, role: 'admin' });
  await db.insert(organizationAiSettings).values({ orgId: organizationId, mode: 'printershero_managed', isEnabled: true, assistantEnabled: true });
  const actor = { organizationId, userId, permissions: ['assistant.internal_staff'], organizationRole: 'admin' };
  const identity: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, role: 'admin' } }); next(); };
  const app = express(); app.use(express.json());
  registerMaterialsImportExportRoutes(app, { isAuthenticated: identity, tenantContext: identity, isAdmin: identity });
  registerAssistantExecutionRoutes(app, { isAuthenticated: identity, tenantContext: identity });
  const registry = staffOperationsFor(app), gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const csvData = 'material_name,sku,material_form,inventory_unit,consumption_unit,cost_per_unit,stock_quantity\nImported Box,IMP,each,each,each,1.75,9';
  const source = await request(app).post('/api/admin/data/materials/import/source').send({ csvData, sourceFilename: 'boxes.csv' }).expect(201);
  const sourceId = source.body.data.sourceId;
  await expect(registry.preview('materials.stageImport', { ...actor, userId: randomUUID() }, { sourceId })).rejects.toMatchObject({ status: 404 });
  await expect(registry.preview('materials.stageImport', { ...actor, organizationId: other }, { sourceId })).rejects.toMatchObject({ status: 404 });
  const batch = await request(app).post('/api/admin/data/materials/import').send({ sourceId }).expect(201);
  const batchId = batch.body.data.batchId;
  const prepared = await registry.preview('materials.commitImport', actor, { batchId });
  expect(prepared.preview.details).toMatchObject({ changes: [{ after: { costPerUnit: '1.75', stockQuantity: '9' } }] });
  const approved = await dispatchNativeGoFixture(app, gateway, actor, 'materials.commitImport', { batchId });
  await approved.go().expect(200); expect([200, 409]).toContain((await approved.go()).status);
  expect((await db.select().from(materials).where(eq(materials.organizationId, organizationId))).map(m => [m.sku, Number(m.stockQuantity), Number(m.costPerUnit)])).toEqual([['IMP', 9, 1.75]]);
  const imported = await registry.read('materials.exportCsv', actor, {});
  expect(imported).toContain('Imported Box');
  const reads = jest.spyOn(registry, 'read'), writes = jest.spyOn(registry, 'execute');
  expect((await request(app).get('/api/admin/data/materials/export.csv').expect(200)).text).toBe(imported);
  for (const path of ['template.csv', 'demo.csv', 'field-guide.txt', 'imports', `imports/${batchId}`]) await request(app).get(`/api/admin/data/materials/${path}`).expect(200);
  expect(reads.mock.calls.map(([id]) => id)).toEqual(['materials.exportCsv', 'materials.importTemplate', 'materials.importDemo', 'materials.importFieldGuide', 'materials.listImports', 'materials.getImport']);
  const nextBatch = await request(app).post('/api/admin/data/materials/import').send({ csvData: csvData + '\nInvalid,,,,,,', sourceFilename: 'revised.csv' }).expect(201);
  await expect(registry.preview('materials.stageImport', actor, { sourceId })).rejects.toMatchObject({ status: 404 });
  const nextId = nextBatch.body.data.batchId;
  await request(app).post(`/api/admin/data/materials/imports/${nextId}/commit`).expect(422);
  const skip = await request(app).post(`/api/admin/data/materials/imports/${nextId}/skip-invalid`).expect(200); expect(skip.body.skippedCount).toBe(1);
  const outdated = await dispatchNativeGoFixture(app, gateway, actor, 'materials.commitImport', { batchId: nextId });
  await db.update(materials).set({ stockQuantity: '21' }).where(eq(materials.organizationId, organizationId));
  await outdated.go().expect(409);
  await request(app).post(`/api/admin/data/materials/imports/${nextId}/cancel`).expect(200);
  expect(writes.mock.calls.map(([id]) => id)).toEqual(expect.arrayContaining(['materials.stageImport', 'materials.commitImport', 'materials.skipInvalidImportRows', 'materials.cancelImport']));
});
