import { beforeAll, beforeEach, describe, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
const update = jest.fn<any>();
const audit = jest.fn<any>();
const invoice = { id: 'invoice', organizationId: 'tenant-from-session', invoiceNumber: 123, status: 'draft' };
const transaction = { select: () => ({ from: () => ({ where: () => ({ for: async () => [invoice] }) }) }),
  execute: async () => ({ rows: [{ id: 'event' }] }), insert: () => ({ values: audit }),
  update: () => ({ set: () => ({ where: () => ({ returning: async () => [invoice] }) }) }) };
const checkCustomerChange = jest.fn<any>();
jest.unstable_mockModule('../services/orders/canonicalOrderOperations', () => ({
  CanonicalOrderOperationError: Error,
  canonicalOrderOperations: { updateEditableHeader: update, checkCustomerChange },
}));
jest.unstable_mockModule('../db', () => ({ db: { transaction: (fn: any) => fn(transaction) } }));
jest.unstable_mockModule('../services/invoicePaymentSession.service', () => ({ lockInvoicePaymentContext: jest.fn() }));
jest.unstable_mockModule('../tenantContext', () => ({ getRequestOrganizationId: (req: any) => req.organizationId }));
let app: express.Express;
beforeAll(async () => {
  const { registerBillingOwnershipRoutes } = await import('../routes/billingOwnership.routes');
  app = express(); app.use(express.json());
  registerBillingOwnershipRoutes(app, {
    isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: 'staff', isAdmin: true }; next(); },
    tenantContext: (req: any, _res: any, next: any) => { req.organizationId = 'tenant-from-session'; req.actorOrgRole = req.headers['x-test-role'] || 'employee'; next(); },
  });
});
beforeEach(() => { update.mockReset().mockResolvedValue({ id: 'order' }); audit.mockReset(); });
const body = { customerId: null, contactId: 'janet', invoiceId: 'invoice', invoiceVersion: 3, orderUpdatedAt: '2026-09-28T17:00:00.000Z', reason: 'Correct billing identity.', confirmed: true };
describe('billing ownership override HTTP boundary', () => {
  test('global admin flags and forged body roles cannot bypass organization membership', async () => {
    expect((await request(app).post('/api/orders/order/billing-ownership-override').send({ ...body, actorOrgRole: 'owner' })).status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });
  test.each(['admin', 'owner'])('%s uses the existing canonical transaction with session tenant/actor', async role => {
    expect((await request(app).post('/api/orders/order/billing-ownership-override').set('x-test-role', role).send(body)).status).toBe(200);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'tenant-from-session', actorUserId: 'staff', actorOrgRole: role,
      changes: { customerId: null, contactId: 'janet' }, billingOwnershipOverride: expect.objectContaining({ confirmed: true, reason: body.reason }) }),transaction);
  });
  test.each([{ confirmed: false }, { reason: ' ' }, { total: '0' }, { organizationId: 'other-tenant' }, { invoiceVersion: 0 }])('rejects invalid or additional fields %j', async patch => {
    expect((await request(app).post('/api/orders/order/billing-ownership-override').set('x-test-role', 'admin').send({ ...body, ...patch })).status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });
  test('acknowledgment requires organization role, explicit confirmation, and a note', async () => {
    const path = '/api/invoices/invoice/billing-ownership-review/resolve';
    expect((await request(app).post(path).send({ overrideId: 'event', reason: 'Corrected', confirmed: true })).status).toBe(403);
    expect((await request(app).post(path).set('x-test-role', 'admin').send({ overrideId: 'event', reason: '', confirmed: true })).status).toBe(400);
    expect((await request(app).post(path).set('x-test-role', 'admin').send({ overrideId: 'event', reason: 'Corrected in QB', confirmed: true })).status).toBe(200);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 'tenant-from-session', newValues: expect.objectContaining({ overrideId: 'event' }), userId: 'staff' }));
  });
});

test("checks a Customer change through the canonical service with the session tenant and no header write", async () => {
  const path = "/api/orders/order/customer-transfer/requirement";
  checkCustomerChange.mockResolvedValueOnce({ reviewRequired: true, reason: "Invoice was sent." });
  const response = await request(app).post(path).send({ customerId: "destination" }).expect(200);
  expect(response.body.data).toEqual({ reviewRequired: true, reason: "Invoice was sent." });
  expect(checkCustomerChange).toHaveBeenCalledWith({
    organizationId: "tenant-from-session", actorUserId: "staff", actorOrgRole: "employee",
    orderId: "order", customerId: "destination",
  });
  await request(app).post(path).send({ customerId: "destination", organizationId: "other-tenant" }).expect(400);
  expect(checkCustomerChange).toHaveBeenCalledTimes(1);
  expect(update).not.toHaveBeenCalled();
});
