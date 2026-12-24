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
let emptyFamilyId: string;
let foreignFamilyId: string;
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
  const [family, emptyFamily, foreignFamily] = await db.insert(materialFamilies).values([
    { organizationId: local, name: 'Foam Board' },
    { organizationId: local, name: 'Archived Family', isActive: false },
    { organizationId: foreign, name: 'Foreign Family' },
  ]).returning();
  familyId = family.id;
  emptyFamilyId = emptyFamily.id;
  foreignFamilyId = foreignFamily.id;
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
    catalogMounts = mount.mock.calls.filter(([path]) => typeof path === 'string' && /^\/api\/(materials|material-families)(?:$|\/)/.test(path));
  } finally { mount.mockRestore(); }
});

afterAll(async () => { await pool.end(); });

test('mounts the catalog once after auth and tenant guards and preserves static paths before material IDs', async () => {
  expect(catalogMounts.map(([path]) => path)).toEqual([
    '/api/materials', '/api/materials/csv-template', '/api/materials/export', '/api/materials/low-stock',
    '/api/materials/:id', '/api/materials/:id/adjustments', '/api/materials/:id/usage',
    '/api/material-families', '/api/material-families/:id',
  ]);
  for (const mount of catalogMounts) expect(mount.slice(1, 3)).toEqual([authenticate, tenantContext]);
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

test('returns Material detail, Family list and Family detail with their existing catalog projections', async () => {
  const detail = await read(`/api/materials/${firstMaterialId}`).expect(200);
  expect(detail.body).toMatchObject({ success: true, data: {
    id: firstMaterialId, materialFamilyId: familyId, width: '24.00', linkedProductIds: [productId],
  } });
  expect(detail.body.data).not.toHaveProperty('wholesaleBaseRate');

  const families = await read('/api/material-families').expect(200);
  const [emptyFamily, family] = families.body.data;
  expect(families.body.data.map((entry: { id: string }) => entry.id)).toEqual([emptyFamilyId, familyId]);
  expect(emptyFamily).toMatchObject({ id: emptyFamilyId, isActive: false, dimensions: [], variants: [] });
  expect(family).toMatchObject({ id: familyId, dimensions: [{ key: 'thickness' }, { key: 'finish' }],
    variants: [{ id: firstMaterialId, variantValues: expect.arrayContaining(variantValues.map(value => expect.objectContaining(value))) }],
  });
  expect(family.variants[0]).not.toHaveProperty('wholesaleBaseRate');
  expect((await read(`/api/material-families/${familyId}`).expect(200)).body).toEqual({ success: true, data: family });
  expect((await read(`/api/material-families/${emptyFamilyId}`).expect(200)).body).toEqual({ success: true, data: emptyFamily });
});

test('detail and Family reads preserve authentication, tenant guards and missing-ID responses', async () => {
  for (const path of [`/api/materials/${firstMaterialId}`, '/api/material-families', `/api/material-families/${familyId}`]) {
    await request(app).get(path).expect(401);
    await read(path).set('x-fixture-actor', 'portal').expect(403);
    await read(path).set('x-organization-id', foreign).expect(403);
  }

  // IDs are opaque strings. A nonempty unrecognized ID reaches the existing 404.
  for (const id of [foreignMaterialId, randomUUID(), 'unknown-material-id']) {
    await read(`/api/materials/${id}`).expect(404, { error: 'Material not found' });
  }
  for (const id of [foreignFamilyId, randomUUID(), 'unknown-family-id']) {
    await read(`/api/material-families/${id}`).expect(404, { error: 'Material family not found' });
  }
  await read('/api/materials/').expect(200);
  await read('/api/material-families/').expect(200);
  for (const [id, key] of [['materials.get', 'materialId'], ['materialFamilies.get', 'familyId']]) {
    await expect(registry.read(id, member, {})).rejects.toMatchObject({ status: 400 });
    await expect(registry.read(id, member, { [key]: '' })).rejects.toMatchObject({ status: 400 });
  }
});

test('registers one operation per catalog contract and returns the same results through HTTP and the gateway', async () => {
  const reads = [
    { id: 'materials.lookup', path: '/api/materials', url: '/api/materials', args: { materialName: 'Alpha Board' } },
    { id: 'materials.list', path: '/api/materials', url: '/api/materials', args: { search: 'SUPPLY-X5', limit: 1 } },
    { id: 'materials.get', path: '/api/materials/:id', url: `/api/materials/${firstMaterialId}`, args: { materialId: firstMaterialId } },
    { id: 'materialFamilies.list', path: '/api/material-families', url: '/api/material-families', args: {} },
    { id: 'materialFamilies.get', path: '/api/material-families/:id', url: `/api/material-families/${familyId}`, args: { familyId } },
  ];
  const ids = reads.map(item => item.id);
  const coverage = registry.coverage().filter(entry => ids.includes(entry.id));
  expect(coverage).toEqual(reads.map(({ id, path }) => ({ id, transports: [{ method: 'GET', path }] })));
  const discovered = await registry.discover(member, ids);
  expect(discovered.map(op => [op.id, op.kind])).toEqual(ids.sort((left, right) => left.localeCompare(right)).map(id => [id, 'read']));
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
  for (const { id, url, args } of reads) {
    const http = await read(url).query(url === '/api/materials' ? args : {}).expect(200);
    const dispatched = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: id, arguments: args }, context });
    expect(dispatched.status).toBe('succeeded');
    expect(JSON.parse(JSON.stringify(dispatched.result?.data))).toEqual(http.body.data);
  }
});
