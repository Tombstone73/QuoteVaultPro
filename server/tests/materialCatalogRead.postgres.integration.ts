import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { assistantContextEnvelopeSchema } from '@shared/assistantContracts';
import {
  materialFamilies, materialFamilyVariantDimensions, materialProductLinks, materialVariantValues,
  materials, organizations, products, userOrganizations, users,
} from '@shared/schema';
import { db, pool } from '../db';
import { staffOperationsFor } from '../operations';
import { hasCurrentStaffMembership } from '../operations/currentStaffMembership';
import { registerOrderRoutes } from '../routes/orders.routes';
import { createCleanCapabilityGateway } from '../services/assistant/cleanCapabilityGateway';
import { tenantContext } from '../tenantContext';

const local = randomUUID();
const foreign = randomUUID();
const memberId = randomUUID();
const adminId = randomUUID();
const app = express();
const registry = staffOperationsFor(app);
const member = { organizationId: local, organizationRole: 'member', userId: memberId, permissions: ['assistant.internal_staff'] };
const read = (path = '/api/materials') => request(app).get(path).set('x-fixture-actor', 'member').set('x-organization-id', local);
let firstMaterialId: string;
let foreignMaterialId: string;
let familyId: string;
let productId: string;
let variantValues: Array<{ dimensionId: string; value: string }>;
let catalogMounts: unknown[][];

const authenticate: RequestHandler = (req, res, next) => {
  switch (req.get('x-fixture-actor')) {
    case 'member': Object.assign(req, { user: { id: memberId, role: 'employee' } }); break;
    case 'admin': Object.assign(req, { user: { id: adminId, role: 'admin' } }); break;
    case 'portal': Object.assign(req, { user: { id: memberId, role: 'customer', accountType: 'PORTAL_CUSTOMER' } }); break;
    default: return res.sendStatus(401);
  }
  next();
};
const adminOnly: RequestHandler = (req, res, next) => {
  if (req.orgRole !== 'admin') return res.sendStatus(403);
  next();
};

beforeAll(async () => {
  await db.insert(organizations).values([local, foreign].map(id => ({ id, name: 'Catalog fixture', slug: id })));
  await db.insert(users).values([{ id: memberId, role: 'employee' }, { id: adminId, role: 'admin' }]);
  await db.insert(userOrganizations).values([
    { userId: memberId, organizationId: local, role: 'member' },
    { userId: adminId, organizationId: local, role: 'admin' },
    { userId: adminId, organizationId: foreign, role: 'admin' },
  ]);
  const [family] = await db.insert(materialFamilies).values({ organizationId: local, name: 'Foam Board' }).returning();
  familyId = family.id;
  const [finish, thickness] = await db.insert(materialFamilyVariantDimensions).values([
    { organizationId: local, materialFamilyId: familyId, key: 'finish', displayName: 'Finish', sortOrder: 2 },
    { organizationId: local, materialFamilyId: familyId, key: 'thickness', displayName: 'Thickness', sortOrder: 1 },
  ]).returning();
  const defaults = { type: 'sheet', materialForm: 'sheet' as const, inventoryUnit: 'sheet', consumptionUnit: 'sheet', costPerUnit: '2.00' };
  const [first, foreignMaterial] = await db.insert(materials).values([
    { ...defaults, organizationId: local, materialFamilyId: familyId, name: 'Alpha Board', sku: 'ALPHA-01', vendorSku: 'SUPPLY-X5',
      stockQuantity: '2', minStockAlert: '10', width: '24', wholesaleBaseRate: '7.50' },
    { ...defaults, organizationId: foreign, name: 'Alpha Board', sku: 'FOREIGN-01' },
    { ...defaults, organizationId: local, name: 'Beta Board', sku: 'BETA-01' },
    { ...defaults, organizationId: local, name: 'Retired Board', sku: 'RETIRED-01', isActive: false },
    ...Array.from({ length: 22 }, (_, index) => {
      const number = String(index).padStart(2, '0');
      return { ...defaults, organizationId: local, name: `Limit sample ${number}`, sku: `LIMIT-${number}` };
    }),
  ]).returning();
  firstMaterialId = first.id;
  foreignMaterialId = foreignMaterial.id;
  variantValues = [{ dimensionId: thickness.id, value: '3 mm' }, { dimensionId: finish.id, value: 'Matte' }];
  await db.insert(materialVariantValues).values(variantValues.map(value => ({ ...value, organizationId: local, materialId: first.id })));
  const [activeProduct, removedProduct] = await db.insert(products).values(['Current', 'Removed'].map(name => ({
    organizationId: local, name, description: `${name} catalog fixture product`,
  }))).returning();
  productId = activeProduct.id;
  await db.insert(materialProductLinks).values([
    { organizationId: local, materialId: first.id, productId },
    { organizationId: local, materialId: first.id, productId: removedProduct.id, removedAt: new Date() },
  ]);

  registry.useMembershipCheck(hasCurrentStaffMembership);
  const mount = jest.spyOn(app, 'get');
  try {
    await registerOrderRoutes(app, { isAuthenticated: authenticate, tenantContext, isAdmin: adminOnly, isAdminOrOwner: adminOnly });
    catalogMounts = mount.mock.calls.filter(([path]) => typeof path === 'string' && /^\/api\/materials(?:$|\/)/.test(path));
  } finally { mount.mockRestore(); }
});

afterAll(async () => { await pool.end(); });

test('mounts the catalog once after auth and tenant guards and preserves static paths before material IDs', async () => {
  expect(catalogMounts.map(([path]) => path)).toEqual([
    '/api/materials', '/api/materials/csv-template', '/api/materials/export', '/api/materials/low-stock',
    '/api/materials/:id', '/api/materials/:id/adjustments', '/api/materials/:id/usage',
  ]);
  expect(catalogMounts[0].slice(1, 3)).toEqual([authenticate, tenantContext]);
  await read('/api/materials/csv-template').expect(403);
  await request(app).get('/api/materials/csv-template').set('x-fixture-actor', 'admin').set('x-organization-id', local)
    .expect('Content-Type', /text\/csv/).expect(200);
  const alerts = await read('/api/materials/low-stock').expect(200);
  expect(alerts.body.data).toContainEqual(expect.objectContaining({ id: firstMaterialId }));
  await read(`/api/materials/${firstMaterialId}`).expect(200);
  await read(`/api/materials/${foreignMaterialId}`).expect(404);
});

test('lists the tenant catalog with stable name order, metadata and compact limit semantics', async () => {
  const full = await read().expect(200);
  expect(full.body.success).toBe(true);
  expect(full.body.data).toHaveLength(24);
  expect(full.body.data.slice(0, 2).map((row: { name: string }) => row.name)).toEqual(['Alpha Board', 'Beta Board']);
  expect(full.body.data[0]).toMatchObject({ id: firstMaterialId, displayLabel: 'Foam Board / Alpha Board', familyName: 'Foam Board',
    width: '24.00', variantValues, linkedProductIds: [productId] });
  expect(full.body.data[0]).not.toHaveProperty('wholesaleBaseRate');
  expect(full.body.data.map((row: { id: string }) => row.id)).not.toContain(foreignMaterialId);
  for (const search of [' alpha board ', 'ALPHA-01', 'supply-x5']) {
    const result = await read().query({ search }).expect(200);
    expect(result.body.data.materials).toHaveLength(1);
    expect(result.body.data.materials[0]).toMatchObject({ id: firstMaterialId, linkedProductIds: [productId] });
    expect(result.body.data.materials[0]).not.toHaveProperty('costPerUnit');
  }
  const inactive = await read().query({ search: 'retired', includeInactive: 'TRUE' }).expect(200);
  expect(inactive.body.data.materials).toMatchObject([{ name: 'Retired Board', isActive: false }]);
  const fallback = await read().query({ search: 'limit sample', limit: 'invalid' }).expect(200);
  expect(fallback.body.data.materials).toHaveLength(20);
  const firstPage = await read().query({ search: 'limit sample', limit: 0, page: 2, offset: 1 }).expect(200);
  expect(firstPage.body.data.materials).toMatchObject([{ name: 'Limit sample 00' }]);
  const upperLimit = await read().query({ search: 'limit sample', limit: 500 }).expect(200);
  expect(upperLimit.body.data.materials).toHaveLength(22);
});

test('lookup takes its existing branch and honors staff identity and organization isolation', async () => {
  const args = { materialName: ' alpha board ', familyName: 'Foam Board' };
  const localResult = await read().query(args).expect(200);
  expect(localResult.body.data).toMatchObject({ material: { id: firstMaterialId, name: 'Alpha Board', materialFamilyId: familyId },
    family: { id: familyId, dimensions: [{ key: 'thickness' }, { key: 'finish' }], variants: [{ id: firstMaterialId }] } });
  const foreignResult = await request(app).get('/api/materials').set('x-fixture-actor', 'admin').set('x-organization-id', foreign).query(args).expect(200);
  expect(foreignResult.body.data).toEqual({ material: { id: foreignMaterialId, name: 'Alpha Board', materialFamilyId: null }, family: null });
  await read().query({ ...args, search: 'alpha' }).expect(400);
  await read().query({ ...args, organizationId: foreign }).expect(400);
  const headerDenied = await read().set('x-organization-id', foreign).query(args).expect(403);
  expect(headerDenied.body).toMatchObject({ message: 'Forbidden - No access to this organization' });
  await request(app).get('/api/materials').query(args).expect(401);
  await request(app).get('/api/materials').expect(401);
  await read().set('x-fixture-actor', 'portal').expect(403);
});

test('keeps list and exact lookup discoverable through the same native registry and gateway', async () => {
  const ids = ['materials.list', 'materials.lookup'];
  const coverage = registry.coverage().filter(entry => ids.includes(entry.id));
  expect(coverage).toEqual(['materials.lookup', 'materials.list'].map(id => ({ id, transports: [{ method: 'GET', path: '/api/materials' }] })));
  const discovered = await registry.discover(member, ids);
  expect(discovered.map(op => [op.id, op.kind])).toEqual(ids.map(id => [id, 'read']));
  expect(await registry.discover({ ...member, organizationId: foreign }, ids)).toEqual([]);
  const gateway = createCleanCapabilityGateway({ vision: false, staffOperations: registry });
  const context: Parameters<typeof gateway.execute>[0]['context'] = {
    scope: { organizationId: local, userId: memberId },
    actor: { userId: memberId, email: null, organizationRole: 'member' },
    permissions: member.permissions,
    context: assistantContextEnvelopeSchema.parse({ contextVersion: 'v1', route: '/materials', pageTitle: 'Materials',
      capturedAt: new Date().toISOString(), unsavedChanges: false }),
    conversationId: randomUUID(), correlationId: randomUUID(), goal: 'Read the synthetic Material catalog',
  };
  for (const [operation, args] of [['materials.list', { search: 'SUPPLY-X5', limit: 1 }], ['materials.lookup', { materialName: 'Alpha Board' }]] as const) {
    const http = await read().query(args).expect(200);
    const dispatched = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation, arguments: args }, context });
    expect(dispatched.result?.data).toEqual(http.body.data);
  }
});
