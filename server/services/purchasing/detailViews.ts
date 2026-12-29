import { vendorGetInputSchema, vendorGetResultSchema, purchaseOrderGetInputSchema, purchaseOrderGetResultSchema } from '@shared/purchasingReadContracts';
import { defineStaffRead, type StaffOperationActor } from '../../operations';
import { fingerprint, type ReadEvidencePolicy } from '../../operations/readEvidence';
import type { storage } from '../../storage';

type Repo = Pick<typeof storage, 'getVendorById' | 'getPurchaseOrderWithLines'>;
const date = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : null;

export async function readVendorProfile(repo: Repo, organizationId: string, id: string) {
  const v = await repo.getVendorById(organizationId, id);
  if (!v) return null;
  return vendorGetResultSchema.parse({ vendor: { id: v.id, name: v.name, isActive: v.isActive, email: v.email,
    phone: v.phone, salesRepName: v.salesRepName, salesRepEmail: v.salesRepEmail, salesRepPhone: v.salesRepPhone,
    website: v.website, notes: v.notes, paymentTerms: v.paymentTerms, defaultLeadTimeDays: v.defaultLeadTimeDays,
    leadTimeText: v.leadTimeText, sourceLink: { label: v.name, href: `/vendors/${encodeURIComponent(v.id)}` } } });
}

export async function readPurchaseOrderProfile(repo: Repo, organizationId: string, id: string) {
  const p = await repo.getPurchaseOrderWithLines(organizationId, id);
  if (!p) return null;
  return purchaseOrderGetResultSchema.parse({ purchaseOrder: { id: p.id, poNumber: p.poNumber, status: p.status,
    vendor: p.vendor ? { id: p.vendor.id, name: p.vendor.name } : null,
    relatedOrder: p.relatedOrder ? { id: p.relatedOrder.id, orderNumber: p.relatedOrder.orderNumber, displayNumber: p.relatedOrder.displayNumber } : null,
    issueDate: date(p.issueDate), expectedDate: date(p.expectedDate), receivedDate: date(p.receivedDate),
    grandTotal: p.grandTotal, subtotal: p.subtotal, taxTotal: p.taxTotal, shippingTotal: p.shippingTotal, actualTotal: p.actualTotal, notes: p.notes,
    itemSummary: p.lineItems.slice(0, 2).map(line => line.description).join(', ') || null,
    sourceLink: { label: p.poNumber, href: `/purchase-orders/${encodeURIComponent(p.id)}` },
    lineItems: p.lineItems.map(line => ({ id: line.id, description: line.description, vendorSku: line.vendorSku,
      materialId: line.materialId, quantityOrdered: line.quantityOrdered, quantityReceived: line.quantityReceived,
      unitCost: line.unitCost, lineTotal: line.lineTotal, notes: line.notes })) } });
}

function evidence(ref: (data: unknown) => string, load: (repo: Repo, org: string, id: string) => Promise<unknown>): ReadEvidencePolicy {
  return { version: 1, capture(data) { return { view: 0, rows: data == null ? [] : [{ ref: ref(data), fingerprint: fingerprint(data) }] }; },
    async reauthorize(actor, { view, rows }) {
      if (view !== 0 || rows.length > 1) return false;
      return !rows.length || fingerprint(await load((await import('../../storage')).storage, actor.organizationId, rows[0].ref)) === rows[0].fingerprint;
    } };
}

const staff = { available: () => true, authorize: () => {}, retainProjection: true };
export const vendorProfile = defineStaffRead({ ...staff, id: 'vendors.get', mcpRead: true, description: 'Read the vendor profile, purchasing terms and contacts.',
  input: vendorGetInputSchema, transports: [{ method: 'GET', path: '/api/vendors/:id' }],
  recordLink: data => { const {vendor} = vendorGetResultSchema.parse(data); return {...vendor.sourceLink, entityId:vendor.id, entityType:'vendor' as const}; },
  evidence: evidence(data => vendorGetResultSchema.parse(data).vendor.id, readVendorProfile),
  read: async (actor: StaffOperationActor, { id }) => readVendorProfile((await import('../../storage')).storage, actor.organizationId, id) });
export const purchaseOrderProfile = defineStaffRead({ ...staff, id: 'purchase_orders.get', mcpRead: true, description: 'Read purchase order charges, lines and received quantities without payment instructions or supplier document bytes.',
  input: purchaseOrderGetInputSchema, transports: [{ method: 'GET', path: '/api/purchase-orders/:id' }],
  recordLink: data => { const {purchaseOrder} = purchaseOrderGetResultSchema.parse(data); return {...purchaseOrder.sourceLink, entityId:purchaseOrder.id, entityType:'purchase_order' as const}; },
  evidence: evidence(data => purchaseOrderGetResultSchema.parse(data).purchaseOrder.id, readPurchaseOrderProfile),
  read: async (actor: StaffOperationActor, { id }) => readPurchaseOrderProfile((await import('../../storage')).storage, actor.organizationId, id) });
