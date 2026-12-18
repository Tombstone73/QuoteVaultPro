import { beforeAll, expect, jest, test } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { staffOperationsFor } from '../operations';

const row = { id: 'cust', companyName: 'Print Shop', paymentTerms: 'net_30', creditLimit: '80.00', currentBalance: '10.00' };
const getCustomerById = jest.fn(async (org: string, id: string) => org === 'north' && id === row.id ? row : undefined);
const getCustomersPaged = jest.fn(async () => ({ items: [row], page: 1, pageSize: 10, total: 1, totalPages: 1 }));
const exposures = jest.fn(async () => new Map([[row.id, { availableCreditCents: 7000 }]]));
jest.unstable_mockModule('../storage', () => ({ storage: { getCustomersPaged, getCustomerById, getAllCustomers: async () => [row],
  getContactWithRelations: async () => ({ id: 'contact', customer: null }) } }));
const select = jest.fn((fields?: Record<string, unknown>) => ({ from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => [fields
  ? Object.fromEntries(Object.keys(fields).map(k => [k, k])) : { marginPercentage: 50, carrierAccountNumber: 'private' }] }) }) }) }));
jest.unstable_mockModule('../db', () => ({ db: { select } }));
jest.unstable_mockModule('../services/customerCreditExposureService', () => ({ getListCustomerCreditExposures: exposures, getCustomerCreditExposure: async () => ({ availableCreditCents: 7000 }) }));
const app = express();
const member = { userId: 'employee', organizationId: 'north', organizationRole: 'member', permissions: [] };
const mw = (_req: any, _res: any, next: any) => next();
app.use((req, _res, next) => { req.user = { id: member.userId }; req.organizationId = member.organizationId; req.orgRole = member.organizationRole; next(); });
const middleware = { isAuthenticated: mw, tenantContext: mw, isAdmin: mw };
beforeAll(async () => {
  (await import('../routes/customers.routes')).registerCustomerRoutes(app, middleware);
  (await import('../routes/customerRelations.routes')).registerCustomerRelationsRoutes(app, middleware);
});
const ops = staffOperationsFor(app);

test('contact activity queries select only the fields rendered by each panel', async () => {
  const { body } = await request(app).get('/api/contacts/contact').expect(200);
  const common = ['id', 'displayNumber', 'numberCore', 'status', 'createdAt'];
  expect(Object.keys(body.recentOrders[0]).sort()).toEqual([...common, 'orderNumber', 'total'].sort());
  expect(Object.keys(body.recentQuotes[0]).sort()).toEqual([...common, 'quoteNumber', 'totalPrice'].sort());
});

test('member list and detail have different native projections and retain paged versus legacy envelopes', async () => {
  const { customerList, customerDetail } = await import('../operations/customers');
  expect((await request(app).get('/api/customers').expect(200)).body).toEqual([{ id: 'cust', companyName: 'Print Shop' }]);
  const page = (await request(app).get('/api/customers?pageSize=10').expect(200)).body;
  expect(page.data.customers).toEqual([{ id: 'cust', companyName: 'Print Shop' }]);
  expect(page).toEqual(await ops.read(customerList.id, member, { pageSize: 10 }));
  expect(exposures).not.toHaveBeenCalled();
  const detail = (await request(app).get('/api/customers/cust').expect(200)).body;
  expect(detail).toEqual({ ...row, availableCreditCents: 7000 });
  expect(await ops.read(customerDetail.id, member, { customerId: row.id })).toEqual(detail);
  await expect(ops.read(customerDetail.id, { ...member, organizationId: 'south' }, { customerId: row.id })).rejects.toMatchObject({ status: 404 });
});

test('commercial values and filters on list and protected commercial discovery follow native owner/admin authority', async () => {
  const { customerCommercial, customerList } = await import('../operations/customers');
  await request(app).get('/api/customers?terms=net_30').expect(403);
  await expect(ops.read(customerList.id, member, { creditLimit: 'greater_than_zero' })).rejects.toMatchObject({ status: 403 });
  expect((await ops.discover(member)).map(op => op.id)).not.toContain(customerCommercial.id);
  await expect(ops.preview(customerCommercial.id, member, { update: { operation: 'set_credit_limit', customerIds: ['cust'], creditLimit: 5 } })).rejects.toMatchObject({ status: 404 });
  const owner = { ...member, organizationRole: 'owner' };
  expect((await ops.discover(owner)).map(op => op.id)).toContain(customerCommercial.id);
  expect(await ops.read(customerList.id, owner, {})).toEqual([{ ...row, availableCreditCents: 7000 }]);
});

test('profile edits cannot hide a commercial or relationship edit, and contact archive cannot execute as a read', async () => {
  const { customerProfile, contactProfile, contactArchive } = await import('../operations/customers');
  await expect(ops.preview(customerProfile.id, member, { customerId: 'cust', patch: { phone: '1', paymentTerms: 'custom' } })).rejects.toMatchObject({ status: 400 });
  await expect(ops.preview(contactProfile.id, member, { contactId: 'c', patch: { title: 'title', portalAccessRole: 'admin' } })).rejects.toMatchObject({ status: 400 });
  await expect(ops.read(contactArchive.id, member, { contactId: 'c' })).rejects.toThrow('not a read');
});
