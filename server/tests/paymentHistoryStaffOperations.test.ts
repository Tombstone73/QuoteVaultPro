import { expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { staffOperationsFor } from '../operations';

const list = jest.fn<any>().mockResolvedValue({ rows: [] });
const receipt = jest.fn<any>().mockResolvedValue(null);
const invoice = jest.fn<any>().mockResolvedValue({ invoice: { organizationId: 'other' } });
jest.unstable_mockModule('../services/paymentReceiptHistoryService', () => ({ listPaymentReceipts: list, readPaymentReceipt: receipt, readInvoicePaymentReceiptLinks: jest.fn() }));
jest.unstable_mockModule('../invoicesService', () => ({ getInvoiceWithRelations: invoice }));
jest.unstable_mockModule('../db', () => ({ db: {} }));
const { registerPaymentHistoryRoutes } = await import('../routes/paymentHistory.routes');
const app = express();
registerPaymentHistoryRoutes(app, {
  isAuthenticated: (req: any, _res, next) => { req.user = { id: 'staff' }; next(); },
  tenantContext: (req, _res, next) => { req.organizationId = 'org'; req.orgRole = 'employee'; next(); },
  getRequestOrganizationId: req => req.organizationId,
});
const registry = staffOperationsFor(app);
const actor = { organizationId: 'org', userId: 'staff', organizationRole: 'employee', permissions: [] };

test('normal route invokes the registry with trusted tenant and bounded pagination', async () => {
  const invoked = jest.spyOn(registry, 'read');
  await request(app).get('/api/payments?pageSize=9999&organizationId=other&method=cash').expect(200);
  expect(invoked).toHaveBeenCalledWith('payments.listReceipts', expect.objectContaining({ organizationId: 'org' }), expect.objectContaining({ pageSize: 200 }));
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'org', method: 'cash', pageSize: 200 }));
  await expect(registry.read('payments.listReceipts', actor, { organizationId: 'other' })).rejects.toMatchObject({ status: 400 });
  await expect(registry.read('payments.listReceipts', { ...actor, organizationRole: null }, {})).rejects.toMatchObject({ status: 403 });
  expect(list).toHaveBeenCalledTimes(1);
});

test('receipt and invoice reads preserve opaque tenant misses and input checks', async () => {
  await request(app).get('/api/payments/receipts/invalid').expect(404);
  expect(receipt).not.toHaveBeenCalled();
  await request(app).get('/api/payments/receipts/payment-one?invoiceId=i').expect('Cache-Control', 'private, no-store').expect(404);
  expect(receipt).toHaveBeenCalledWith('org', 'payment-one', 'i');
  await request(app).get('/api/invoices/foreign/payments').expect(404);
  expect(invoice).toHaveBeenCalledWith('foreign', 'org');
});
