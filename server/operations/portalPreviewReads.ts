import type { Request } from 'express';
import { z } from 'zod';
import { defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from './index';
import * as portal from '../services/portal.service';
import { getPortalStorefrontProduct, listPortalStorefrontProducts, pricePortalStorefrontConfiguration } from '../services/portalStorefront.service';

const available = (actor: StaffOperationActor) => actor.previewReads?.available(actor) === true;
async function requestFor(actor: StaffOperationActor) {
  if (!actor.previewReads) throw new StaffOperationError(403, 'Active staff preview required.');
  try { return await actor.previewReads.resolve(actor); }
  catch { throw new StaffOperationError(403, 'Active staff preview required.'); }
}
const id = z.string().trim().min(1).max(128);
const authorize = () => {}; // Session and customer are re-resolved immediately before the projection.
const get = (path: string) => ({ method: 'GET' as const, path: `/api/portal/${path}` });

/** Each mount returns the same customer projection to the browser transport. No staff table reads,
 * impersonation, session lifecycle, customer mutations, download URLs or payment operations. */
export function mountPortalPreviewReads(ops: StaffOperationRegistry) {
  function list<T>(name: string, paths: string[], project: (req: Request) => Promise<T>) {
    ops.register(defineStaffRead({ id: `portal.preview.${name}`, description: `View ${name} in the active customer portal preview.`,
      transports: paths.map(get), input: z.object({}).strict(), available, authorize, read: async actor => project(await requestFor(actor)) }));
    return project;
  }
  function detail<T>(name: string, path: string, project: (req: Request, id: string) => Promise<T>) {
    ops.register(defineStaffRead({ id: `portal.preview.${name}`, description: `View ${name.replaceAll('_', ' ')} in the active customer portal preview.`,
      transports: [get(path)], input: z.object({ id }).strict(), available, authorize, read: async (actor, input) => {
        const data = await project(await requestFor(actor), input.id);
        if (data == null) throw new StaffOperationError(404, 'Not found');
        return data;
      } }));
    return project;
  }
  const filters = z.object({ search: z.string().max(80).optional(), category: z.string().max(100).optional(), page: z.number().int().min(0).max(100000).optional() }).strict();
  ops.register(defineStaffRead({ id: 'portal.preview.products', description: 'Browse visible storefront products in the active customer preview.', transports: [get('products')],
    input: filters, available, authorize, read: async (actor, filters) => listPortalStorefrontProducts(await requestFor(actor), filters) }));
  const optionValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.array(z.string().max(500)).max(100)]);
  ops.register(defineStaffRead({ id: 'portal.preview.price', description: 'Preview a visible storefront product price without placing an order.',
    transports: [{ method: 'POST', path: '/api/portal/products/:id/price' }], available, authorize,
    input: z.object({ id, quantity: z.number().int().min(1).max(100000), widthIn: z.number().positive().max(10000).optional(), heightIn: z.number().positive().max(10000).optional(),
      selections: z.array(z.object({ key: id, value: optionValue }).strict()).max(100).optional() }).strict(),
    read: async (actor, { id, selections, ...config }) => {
      const result = await pricePortalStorefrontConfiguration(await requestFor(actor), id, { ...config, selections: Object.fromEntries((selections ?? []).map(s => [s.key,s.value])) });
      if (!result) throw new StaffOperationError(404, 'Not found');
      return result;
    } }));
  return {
    getPortalSession: list('session', ['me'], portal.getPortalSession), getPortalDashboard: list('dashboard', ['dashboard'], portal.getPortalDashboard),
    getPortalProfile: list('profile', ['profile'], portal.getPortalProfile), getPortalCustomerStatement: list('statement', ['statement'], portal.getPortalCustomerStatement),
    listPortalInvoices: list('invoices', ['invoices'], portal.listPortalInvoices), getPortalInvoice: detail('invoice', 'invoices/:id', portal.getPortalInvoice),
    listPortalInvoiceFiles: detail('invoice_files', 'invoices/:id/files', portal.listPortalInvoiceFiles), listPortalInvoicePayments: detail('invoice_payments', 'invoices/:id/payments', portal.listPortalInvoicePayments),
    listPortalOrders: list('orders', ['orders','my-orders'], portal.listPortalOrders), getPortalOrder: detail('order', 'orders/:id', portal.getPortalOrder), listPortalOrderFiles: detail('order_files','orders/:id/files',portal.listPortalOrderFiles),
    listPortalQuotes: list('quotes', ['quotes','my-quotes'], portal.listPortalQuotes), getPortalQuote: detail('quote', 'quotes/:id', portal.getPortalQuote), listPortalQuoteFiles: detail('quote_files','quotes/:id/files',portal.listPortalQuoteFiles),
    listPortalProofs: list('proofs', ['proofs'], portal.listPortalProofs), getPortalProof: detail('proof', 'proofs/:id', portal.getPortalProof),
    getPortalStorefrontProduct: detail('product', 'products/:id', getPortalStorefrontProduct), listPortalStorefrontProducts,
  };
}
