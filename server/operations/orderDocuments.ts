import type { Express, Request, RequestHandler } from 'express';
import type { OrderTravelerSource } from '@shared/productionTicket';
import { z } from 'zod';
import { defineStaffRead, staffActorFromRequest, StaffOperationError, staffOperationsFor } from './index';
import { getOrderPdfEligibility, orderPdfFilename } from '../lib/orderPdf';

type EligibilityLine = NonNullable<Parameters<typeof getOrderPdfEligibility>[0]['lineItems']>[number];
type Order = Parameters<typeof orderPdfFilename>[0] & {
  lineItems: Pick<EligibilityLine, 'id' | 'status' | 'productId' | 'quantity' | 'totalPrice'>[];
};
type Sources<T extends Order> = {
  order(org: string, id: string): Promise<T | null | undefined>;
  deliverPdf(org: string, order: T, req: Request): Promise<Uint8Array>;
  traveler(org: string, id: string): Promise<OrderTravelerSource | null>;
  packingSlip(org: string, id: string): Promise<string | null>;
};
const target = z.object({ orderId: z.string().min(1).max(128) }).strict();
const readPolicy = { available: () => true, authorize: () => {} }; // Sources resolve only within the staff actor's tenant.

export function registerOrderDocumentReads<T extends Order>(app: Express, auth: RequestHandler, tenant: RequestHandler, sources: Sources<T>) {
  const ops = staffOperationsFor(app);
  const orders = new WeakMap<object, T>();
  const pdf = defineStaffRead({ ...readPolicy, id: 'orders.pdf', description: 'Open or download the current saved commercial order PDF. Does not print or change proof approval.',
    input: target.extend({ disposition: z.enum(['inline', 'download']).default('inline') }), transports: [{ method: 'GET', path: '/api/orders/:id/pdf' }],
    async read(actor, { orderId, disposition }) {
      const order = await sources.order(actor.organizationId, orderId);
      if (!order) throw new StaffOperationError(404, 'Order not found');
      const eligibility = getOrderPdfEligibility(order);
      if (!eligibility.eligible) throw new StaffOperationError(400, eligibility.reason ?? 'Order PDF unavailable');
      const result = { filename: orderPdfFilename(order), href: `/api/orders/${encodeURIComponent(orderId)}/pdf?disposition=${disposition}` };
      orders.set(result, order);
      return result;
    },
  });
  ops.register(pdf);
  const traveler = defineStaffRead({ ...readPolicy, id: 'orders.traveler', description: 'Open the current order traveler for staff review, without logging or submitting a print.', input: target,
    transports: [{ method: 'GET', path: '/api/orders/:orderId/traveler' }],
    async read(actor, { orderId }) {
      const result = await sources.traveler(actor.organizationId, orderId);
      if (!result) throw new StaffOperationError(404, 'Order not found');
      return result;
    },
    projectForDispatch(_actor, data) {
      const result = data as OrderTravelerSource;
      return { orderNumber: result.orderNumber, lineCount: result.lineItems.length, href: `/orders/${encodeURIComponent(result.orderId)}/traveler` };
    },
  });
  ops.register(traveler);
  const packingPath = '/api/orders/:orderId/packing-slip';
  const packing = defineStaffRead({ ...readPolicy, id: 'orders.packingSlip', description: 'View the packing slip without creating a shipment or submitting a print.', input: target,
    transports: [{ method: 'POST', path: packingPath }, { method: 'GET', path: packingPath }],
    async read(actor, { orderId }) {
      const html = await sources.packingSlip(actor.organizationId, orderId);
      if (!html) throw new StaffOperationError(404, 'Order not found');
      return { orderId, html, filename: `packing-slip-${orderId}.html` };
    },
    projectForDispatch(_actor, data) {
      const { orderId, filename } = data as { orderId: string; filename: string };
      return { filename, href: `/api/orders/${encodeURIComponent(orderId)}/packing-slip` };
    },
  });
  ops.register(packing);
  const deliver = (kind: 'traveler' | 'packing' | 'pdf'): RequestHandler => async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const actor = staffActorFromRequest(req), input = { orderId: req.params.orderId };
      if (kind === 'pdf') {
        if (!req.orgRole) throw new StaffOperationError(403, 'Access denied');
        const disposition = req.query.disposition === 'download' ? 'download' : 'inline';
        const result = await ops.read(pdf.id, actor, {orderId:req.params.id, disposition}) as {filename:string};
        const order = orders.get(result);
        if (!order) throw new Error('Missing native order PDF source');
        const bytes = await sources.deliverPdf(actor.organizationId, order, req);
        return res.set('Content-Disposition', `${disposition === 'download' ? 'attachment' : 'inline'}; filename="${result.filename}"`).type('application/pdf').send(Buffer.from(bytes));
      }
      if (kind === 'traveler') return res.json({ success: true, data: await ops.read(traveler.id, actor, input) });
      const { html, filename } = await ops.read(packing.id, actor, input) as {html:string; filename:string};
      if (req.method === 'POST') return res.json({ success: true, data: { html, filename } });
      return res.set('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'").type('html').send(html);
    } catch (error) {
      const status = error instanceof StaffOperationError ? error.status : 500;
      return res.status(status).json({ success: false, message: status === 500 ? 'Order document unavailable' : (error as Error).message, ...(status === 404 && { code: 'NOT_FOUND' }) });
    }
  };
  app.get('/api/orders/:id/pdf', auth, tenant, deliver('pdf'));
  app.get('/api/orders/:orderId/traveler', auth, tenant, deliver('traveler'));
  app.post(packingPath, auth, tenant, deliver('packing'));
  app.get(packingPath, auth, tenant, deliver('packing'));
}
