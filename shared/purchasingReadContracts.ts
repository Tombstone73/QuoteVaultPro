import { z } from "zod";

const id = z.string().min(1).max(128);
const iso = z.string().datetime({ offset: true });
const link = z.object({ label: z.string(), href: z.string().startsWith("/") }).strict();

export const vendorSearchInputSchema = z.object({ search: z.string().trim().min(1).max(160).optional(),
  isActive: z.boolean().optional(), page: z.number().int().min(1).max(10_000).default(1), limit: z.number().int().min(1).max(20).default(20) }).strict();
export const vendorSummarySchema = z.object({ id, name: z.string(), isActive: z.boolean(), email: z.string().nullable(),
  phone: z.string().nullable(), sourceLink: link }).strict();
export const vendorSearchResultSchema = z.object({ vendors: z.array(vendorSummarySchema).max(20), page: z.number().int(),
  nextPage: z.number().int().nullable() }).strict();
export const vendorGetInputSchema = z.object({ id }).strict();
export const vendorGetResultSchema = z.object({ vendor: vendorSummarySchema.extend({ salesRepName: z.string().nullable(),
  salesRepEmail: z.string().nullable(), salesRepPhone: z.string().nullable(), website: z.string().nullable(),
  notes: z.string().nullable(), paymentTerms: z.string(), defaultLeadTimeDays: z.number().int().nullable(),
  leadTimeText: z.string().nullable() }) }).strict();

export const purchaseOrderSearchInputSchema = z.object({ vendorId: id.optional(), status: z.string().max(30).optional(),
  search: z.string().trim().min(1).max(160).optional(), startDate: iso.optional(), endDate: iso.optional(),
  page: z.number().int().min(1).max(10_000).default(1), limit: z.number().int().min(1).max(20).default(20) }).strict();
export const purchaseOrderSummarySchema = z.object({ id, poNumber: z.string(), status: z.string(), vendor: z.object({ id, name: z.string() }).nullable(),
  relatedOrder: z.object({ id, orderNumber: z.string().nullable(), displayNumber: z.string().nullable() }).nullable(),
  issueDate: iso, expectedDate: iso.nullable(), grandTotal: z.string(), itemSummary: z.string().nullable(), sourceLink: link }).strict();
export const purchaseOrderSearchResultSchema = z.object({ purchaseOrders: z.array(purchaseOrderSummarySchema).max(20),
  page: z.number().int(), nextPage: z.number().int().nullable() }).strict();
export const purchaseOrderGetInputSchema = z.object({ id }).strict();
export const purchaseOrderGetResultSchema = z.object({ purchaseOrder: purchaseOrderSummarySchema.extend({
  notes: z.string().nullable(), subtotal: z.string(), taxTotal: z.string(), shippingTotal: z.string(),
  actualTotal: z.string().nullable(), receivedDate: iso.nullable(),
  lineItems: z.array(z.object({ id, description: z.string(), vendorSku: z.string().nullable(), materialId: id.nullable(),
    quantityOrdered: z.string(), quantityReceived: z.string(), unitCost: z.string(), lineTotal: z.string(), notes: z.string().nullable() }).strict()).max(500),
}) }).strict();
