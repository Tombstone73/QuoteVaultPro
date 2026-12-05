import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';

const secret = 'sensitive-fixture-never-serialize';
const row = { id: 'settings', organizationId: 'shop', companyName: 'Print Shop', physicalAddress: { city: 'Dayton', credential: secret },
  invoiceLogoUrl: `https://private.invalid/image?signature=${secret}`, website: `https://user:${secret}@example.invalid`, taxId: secret, invoicePaymentInstructions: secret,
  providerConfig: { apiKey: secret } };
const variables = [{ id: 'prefix', name: 'invoice_number_prefix', value: 'INV-', isActive: true, description: secret },
  { id: 'custom', name: 'private_value', value: secret, isActive: true }];
jest.unstable_mockModule('../storage', () => ({ storage: { getCompanySettings: async (org: string) => org === 'shop' ? row : undefined,
  getAllGlobalVariables: async (org: string) => org === 'shop' ? variables : [] } }));
jest.unstable_mockModule('../db', () => ({ db: {} }));
const { productTypeOperations, numberingOperations, numberingProjection } = await import('../operations/catalogSettings');
const { companyOperations } = await import('../operations/companySettings');
const registry = staffOperationsFor(express());
for (const operation of [...Object.values(productTypeOperations), ...Object.values(numberingOperations), ...Object.values(companyOperations)]) registry.register(operation);
const admin = { organizationId: 'shop', userId: 'staff', organizationRole: 'admin', permissions: [] };

test('mounted role predicates use tenant roles, not a global admin flag', async () => {
  const member = { ...admin, organizationRole: 'member', isAdmin: true };
  const visible = (await registry.discover(member)).map(op => op.id);
  expect(visible.sort()).toEqual([numberingOperations.list.id, productTypeOperations.list.id].sort());
  await expect(registry.preview(productTypeOperations.create.id, member, { name: 'Banners' })).rejects.toMatchObject({ status: 404 });
  expect((await registry.discover({ ...admin, organizationRole: 'owner' })).map(op=>op.id)).toEqual(expect.arrayContaining([companyOperations.form.id,companyOperations.replaceLogo.id]));
});

test('numbering DTO rejects unknown names and invalid stored values, and never echoes arbitrary metadata', () => {
  const fixture = { id: 'var', value: secret, isActive: true, category: secret, description: secret };
  expect(numberingProjection({ ...fixture, name: 'api_key' })).toBeNull();
  expect(numberingProjection({ ...fixture, name: 'invoice_number_prefix' })).toEqual({ id: 'var', name: 'invoice_number_prefix', isActive: true, value: null });
  expect(numberingProjection({ ...fixture, name: 'next_job_number', value: '101' })).toEqual({ id: 'var', name: 'next_job_number', isActive: true, value: '101' });
});

test('native staff form can consume its private view without exposing it through the mounted registry', async () => {
  const { registerCatalogSettingsRoutes } = await import('../routes/catalogSettings.routes');
  const app = express();
  const staff: express.RequestHandler = (req, _res, next) => { Object.assign(req, { organizationId: 'shop', orgRole: 'admin', user: { id: 'staff' } }); next(); };
  registerCatalogSettingsRoutes(app, { isAuthenticated: staff, tenantContext: staff, isAdmin: staff, requireOrgOwnerAdmin: staff });
  const response = await request(app).get('/api/global-variables').expect(200);
  expect(response.body).toEqual(variables);
  const ops = staffOperationsFor(app);
  const safe = await ops.read(numberingOperations.list.id, admin, {});
  expect(safe).toEqual([{ id: 'prefix', name: 'invoice_number_prefix', value: 'INV-', isActive: true }]);
  expect(JSON.stringify(safe)).not.toContain(secret);
  expect(await ops.read(numberingOperations.list.id, { ...admin, organizationId: 'different' }, {})).toEqual([]);
});

test('private fields do not enter branding reads, preview, schema, or receipts', async () => {
  const op = companyOperations.update.id;
  const args = { id: row.id, companyDisplayName: 'New name' };
  const review = await registry.preview(op, admin, args);
  expect(await registry.preview(op, admin, args)).toEqual(review);
  expect(review.preview.details).toMatchObject({ before: { companyDisplayName: 'Print Shop', logoConfigured: true }, after: { companyDisplayName: 'New name' } });
  let saved: Record<string, unknown> | null = null;
  const tx = { execute: jest.fn(async () => {}), select: () => ({ from: () => ({ where: () => ({ limit: async () => [row] }) }) }),
    update: () => ({ set: (v: Record<string,unknown>) => { saved = v; return { where: () => ({ returning: async () => [{ ...row, ...v }] }) }; } }) };
  const receipt = await registry.execute(op, admin, args, tx as never);
  expect(saved).toEqual({ companyDisplayName: 'New name', companyName: 'New name' });
  const wire = JSON.stringify([review, receipt, await registry.read(companyOperations.get.id, admin, {}), await registry.inspect(op, admin)]);
  for (const privateField of [secret, 'taxId', 'invoiceLogoUrl', 'website', 'invoicePaymentInstructions', 'credential', 'providerConfig']) expect(wire).not.toContain(privateField);
  await expect(registry.preview(op, { ...admin, organizationId: 'other-shop' }, args)).rejects.toMatchObject({ status: 404 });
});

test.each([
  [companyOperations.update.id, { id: 'settings', invoiceLogoAssetId: 'foreign' }],
  [companyOperations.update.id, { id: 'settings', physicalAddress: { apiKey: secret } }],
  [companyOperations.save.id, { taxId: secret }],
  [productTypeOperations.create.id, { name: 'Vinyl', organizationId: 'foreign' }],
  [numberingOperations.create.id, { name: 'next_job_number', value: '1' }],
  [numberingOperations.create.id, { name: 'custom_secret', value: secret }],
  [numberingOperations.update.id, { id: 'var', value: '1', name: 'next_job_number' }],
] as const)('rejects unsupported fields or managed names for %s', async (op, input) => {
  await expect(registry.preview(op, admin, input)).rejects.toMatchObject({ status: 400 });
});
