import type { Request } from 'express';
import { z } from 'zod';
import {mountDiagnosticCart} from './diagnosticCart';
import { defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry } from './index';
import * as portal from '../services/portal.service';
import { fingerprint } from './readEvidence';
import { canExecuteStaffPortalPreviewPayment } from '../services/staffPortalPreviewService';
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
  mountDiagnosticCart(ops);
  function register<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>>(op: Parameters<typeof defineStaffRead<S>>[0]) {
    ops.register(defineStaffRead({ ...op, evidence: { version: 1, requireReceipt:true,
      capture(result,input,actor) {
        if (!actor?.previewReads) throw new Error('Missing preview');
        return { view: 3, rows: [], sealedPreview: actor.previewReads.seal(op.id,op.input.parse(input),fingerprint(result,8_000_000)) };
      },
      async reauthorize(actor,projection) {
        if (!actor.previewReads || projection.view !== 3 || projection.rows.length || !projection.sealedPreview) return false;
        try {
          const {input,digest} = actor.previewReads.open(op.id,projection.sealedPreview);
          const args = op.input.parse(input);
          await op.authorize(actor,args);
          return fingerprint(await op.read(actor,args),8_000_000) === digest;
        } catch { return false; }
      },
    } }));
  }
  function list<T>(name: string, paths: string[], project: (req: Request) => Promise<T>) {
    register({ id: `portal.preview.${name}`, description: `View ${name} in the active customer portal preview.`,
      transports: paths.map(get), input: z.object({}).strict(), available, authorize, read: async actor => project(await requestFor(actor)) });
    return project;
  }
  function detail<T>(name: string, path: string, project: (req: Request, id: string) => Promise<T>) {
    register({ id: `portal.preview.${name}`, description: `View ${name.replaceAll('_', ' ')} in the active customer portal preview.`,
      transports: [get(path)], input: z.object({ id }).strict(), available, authorize, read: async (actor, input) => {
        const data = await project(await requestFor(actor), input.id);
        if (data == null) throw new StaffOperationError(404, 'Not found');
        return data;
      } });
    return project;
  }
  const filters = z.object({ search: z.string().max(80).optional(), category: z.string().max(100).optional(), page: z.number().int().min(0).max(100000).optional() }).strict();
  register({ id: 'portal.preview.products', description: 'Browse visible storefront products in the active customer preview.', transports: [get('products')],
    input: filters, available, authorize, read: async (actor, filters) => listPortalStorefrontProducts(await requestFor(actor), filters) });
  const optionValue = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.array(z.string().max(500)).max(100)]);
  register({ id: 'portal.preview.price', description: 'Preview a visible storefront product price without placing an order.',
    transports: [{ method: 'POST', path: '/api/portal/products/:id/price' }], available, authorize,
    input: z.object({ id, quantity: z.number().int().min(1).max(100000), widthIn: z.number().positive().max(10000).optional(), heightIn: z.number().positive().max(10000).optional(),
      selections: z.array(z.object({ key: id, value: optionValue }).strict()).max(100).optional() }).strict(),
    read: async (actor, { id, selections, ...config }) => {
      const result = await pricePortalStorefrontConfiguration(await requestFor(actor), id, { ...config, selections: Object.fromEntries((selections ?? []).map(s => [s.key,s.value])) });
      if (!result) throw new StaffOperationError(404, 'Not found');
      return result;
    } });
  const empty = z.object({}).strict();
  list('statement_pdf', ['statement/pdf'], req => portal.portalArtifactHandle(req, 'statement'));
  detail('invoice_pdf', 'invoices/:id/pdf', (req,id) => portal.portalArtifactHandle(req,'invoice',id));
  detail('proof_file', 'proofs/:id/file', (req,id) => portal.portalArtifactHandle(req,'proof',id));
  for (const kind of ['invoice','order','quote'] as const) {
    register({id:`portal.preview.${kind}_file`, description:`Select a visible ${kind} file for the signed-in preview browser. Does not download its contents.`,
      input:z.object({id,fileId:id}).strict(), transports:[get(`${kind}s/:id/files/:fileId`)], available, authorize,
      read:async (actor,{id,fileId}) => {
        const handle = await portal.portalArtifactHandle(await requestFor(actor), kind, id, fileId);
        if (!handle) throw new StaffOperationError(404,'Not found');
        return handle;
      } });
  }
  register({id:'portal.diagnostics.customer_quotes', description:'Inspect quote linkage for the active preview customer (nonproduction staff only).',
    input:empty, transports:[get('debug/customer-quotes')],
    available:async actor => {
      if (!available(actor) || process.env.NODE_ENV === 'production') return false;
      try { return portal.portalQuoteDebugStatus(await requestFor(actor)) === 200; } catch { return false; }
    }, authorize,
    read:async actor => {
      const req = await requestFor(actor);
      const status = portal.portalQuoteDebugStatus(req);
      if (status !== 200) throw new StaffOperationError(status,'Not available');
      const {organizationId,customerId} = portal.getPortalScope(req);
      return portal.getPortalCustomerQuoteDebug(organizationId,customerId);
    } });
  const start = { browserOnly: true, href: '/customers', instruction: 'Open the customer in this signed-in browser and select Preview Customer Portal.' };
  ops.register(defineStaffRead({ id: 'portal.preview.start_handoff', description: 'Open the staff browser control to start a preview. Does not start or change a session.',
    input: empty, transports: [get('preview/handoff/start')], available: a => a.permissions.includes('assistant.internal_staff'), authorize,
    read: () => start, evidence: {version:1, capture: () => ({view:0,rows:[]}), reauthorize: async (_a,p) => p.view === 0 && !p.rows.length && !p.sealedPreview} }));
  register({ id: 'portal.preview.end_handoff', description: 'Open the active preview to exit it in the signed-in browser.', input: empty,
    transports: [get('preview/handoff/end')], available, authorize, read: async actor => { await requestFor(actor);
      return {browserOnly:true,href:'/portal',instruction:'Select Exit Preview in the active customer portal.'}; } });
  const paymentAllowed = async (actor: StaffOperationActor) => {
    if (!available(actor)) return false;
    try { return await canExecuteStaffPortalPreviewPayment(await requestFor(actor)); } catch { return false; }
  };
  register({ id: 'portal.preview.payment_handoff', description: 'Open attended invoice checkout in the active platform-developer preview. Does not initiate or submit payment.',
    input: empty, transports: [get('preview/handoff/payment')], available: paymentAllowed, authorize,
    read: async actor => { if (!await paymentAllowed(actor)) throw new StaffOperationError(403,'Preview payment unavailable.');
      return {browserOnly:true,href:'/portal/invoices',instruction:'Checkout requires a permitted customer sign-in. Card entry and any bank authentication stay in the customer browser. Preview cannot authorize payment.'}; } });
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
