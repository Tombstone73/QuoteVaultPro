import express from 'express';
import request from 'supertest';
import { expect, test } from '@jest/globals';
import { staffOperationsFor } from '../operations';
import { registerOrderDocumentReads } from '../operations/orderDocuments';
import type { OrderTravelerSource } from '@shared/productionTicket';

test('staff document delivery keeps private native bodies out of operator reads and has no print effects', async () => {
  const app = express();
  const actor = { organizationId: 'org', userId: 'user', organizationRole: 'employee', permissions: [] };
  const auth: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, {user: { id: 'user', accountType: req.header('x-portal') ? 'PORTAL_CUSTOMER' : 'INTERNAL_USER' }, orgRole: 'employee', organizationId: 'org'});
    next();
  };
  const html = '<p>Private shipping address</p>';
  const visible = (org: string, id: string) => org === 'org' && id === 'order';
  const local = { id: 'order', orderNumber: '123', lineItems: [{ id: 'item', productId: 'product', quantity: 1 }], billToEmail: 'private@example.invalid' };
  const traveler = { orderId: 'order', orderNumber: '123', contactName: 'Private person', lineItems: [] } as unknown as OrderTravelerSource;
  const deliveries: string[] = [];
  registerOrderDocumentReads(app, auth, (_req, _res, next) => next(), {
    order: async (org, id) => visible(org, id) ? local : null,
    deliverPdf: async (org, order, req) => { deliveries.push(`${org}:${order.id}:${req.query.disposition}`); return Buffer.from('%PDF-local'); },
    traveler: async (org, id) => visible(org, id) ? traveler : null,
    packingSlip: async (org, id) => visible(org, id) ? html : null,
  });
  const ops = staffOperationsFor(app), target = { orderId: 'order' }, base = '/api/orders/order/';
  expect((await request(app).get(base+'traveler').expect(200)).body.data).toEqual(traveler);
  expect((await request(app).post(base+'packing-slip').expect(200)).body.data).toEqual({filename: 'packing-slip-order.html', html});
  expect((await ops.readWithReceipt('orders.traveler', actor, target)).data).toEqual({orderNumber:'123',lineCount:0,href:'/orders/order/traveler'});
  const packing = (await ops.readWithReceipt('orders.packingSlip', actor, target)).data as { href: string };
  expect(packing).toEqual({filename:'packing-slip-order.html',href:base+'packing-slip'});
  const delivered = await request(app).get(packing.href).expect(200).expect('Cache-Control','no-store');
  expect(delivered.text).toBe(html);
  expect(delivered.headers['content-security-policy']).toContain('sandbox');
  await request(app).get(packing.href).set('x-portal','1').expect(403);
  await request(app).post('/api/orders/other/packing-slip').expect(404);
  expect((await ops.readWithReceipt('orders.pdf', actor, {...target, disposition:'download'})).data).toEqual({filename:'Order_123.pdf',href:base+'pdf?disposition=download'});
  expect(deliveries).toEqual([]);
  await request(app).get(base+'pdf?disposition=download').expect(200).expect('Content-Type','application/pdf').expect('Content-Disposition','attachment; filename="Order_123.pdf"');
  await request(app).get(base+'pdf').set('x-portal','1').expect(403);
  expect(deliveries).toEqual(['org:order:download']);
  for (const id of ['orders.pdf', 'orders.traveler', 'orders.packingSlip']) {
    await expect(ops.read(id, {...actor, organizationId:'other'}, target)).rejects.toMatchObject({status:404});
    await expect(ops.read(id, actor, {...target, print:true})).rejects.toMatchObject({status:400});
    await expect(ops.preview(id, actor, target)).rejects.toMatchObject({status:400});
  }
  local.lineItems = [];
  await expect(ops.read('orders.pdf', actor, target)).rejects.toMatchObject({status:400});
});
