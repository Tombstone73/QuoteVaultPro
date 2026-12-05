import express from 'express';
import request from 'supertest';
import { expect, jest, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';

const select = jest.fn<any>(() => ({ from: () => ({ where: async () => [] }) }));
const execute = jest.fn(async () => ({rows:[{assignments:null}]}));
jest.unstable_mockModule('../db', () => ({ db: { select, execute }, pool: {}, hasPageCountStatusColumn: () => false, hasQuoteAttachmentPagesTable: () => false, probeDatabaseSchema: jest.fn() }));
const { registerMvpInvoicingRoutes } = await import('../routes/mvpInvoicing.routes');
const app = express();
const auth = (req: any, _res: any, next: any) => { req.user = { id: 'u' }; req.organizationId = 'org'; req.orgRole = 'employee'; next(); };
await registerMvpInvoicingRoutes(app, { isAuthenticated: auth, tenantContext: auth });
const registry = staffOperationsFor(app);

test('invoice bulk permissions come from the native actor, not operation arguments', async () => {
  const actor = {organizationId:'org',userId:'u',organizationRole:'employee',permissions:['assistant.internal_staff']};
  const response = await request(app).get('/api/invoices/bulk-action-permissions').expect(200);
  expect(response.body.data).toEqual({send:false,markSent:false,approve:false,payment:false});
  expect(await registry.read('invoices.bulkActionPermissions',actor,{})).toEqual(response.body.data);
  expect(await registry.read('invoices.bulkActionPermissions',{...actor,organizationRole:'manager'},{})).toMatchObject({payment:true,approve:false});
  await expect(registry.read('invoices.bulkActionPermissions',actor,{organizationRole:'owner'})).rejects.toMatchObject({status:400});
});

test('normal detail route dispatches the scoped operation and preserves an opaque 404', async () => {
  const invoked = jest.spyOn(registry, 'read');
  await request(app).get('/api/invoices/missing').expect(404, { error: 'Invoice not found' });
  expect(invoked).toHaveBeenCalledWith('invoices.detail', expect.objectContaining({ organizationId: 'org' }), { invoiceId: 'missing' });
  expect(select).toHaveBeenCalled();
});

test('normal list route validates financial filters before any query; employee cannot dispatch owner queue reads', async () => {
  select.mockClear();
  await request(app).get('/api/invoices?totalMin=-1').expect(400);
  await request(app).get('/api/invoices/reminder-preview').expect(404);
  await request(app).get('/api/invoices/email-queue').expect(404);
  expect(select).not.toHaveBeenCalled();
});
