import {
  vendorSearchInputSchema, vendorSearchResultSchema, vendorGetInputSchema, vendorGetResultSchema,
  purchaseOrderSearchInputSchema, purchaseOrderSearchResultSchema, purchaseOrderGetInputSchema, purchaseOrderGetResultSchema,
} from "@shared/purchasingReadContracts";
import { storage } from "../../storage";
import type { AssistantToolAdapters } from "./toolRegistry";

type PurchasingReads = Pick<typeof storage, "getVendors" | "getVendorById" | "getPurchaseOrders" | "getPurchaseOrderWithLines">;
const date = (value: Date | string | null | undefined) => value ? new Date(value).toISOString() : null;
const vendorLink = (id: string, name: string) => ({ label: name, href: `/vendors/${encodeURIComponent(id)}` });
const poLink = (id: string, number: string) => ({ label: number, href: `/purchase-orders/${encodeURIComponent(id)}` });

/** Uses the same tenant-scoped purchasing reads as the native Vendor and PO pages. */
export function createPurchasingReadToolAdapters(repo: PurchasingReads = storage): AssistantToolAdapters {
  return {
    "vendors.search": { async execute(raw, context) {
      const input = vendorSearchInputSchema.parse(raw);
      const rows = await repo.getVendors(context.scope.organizationId, { search: input.search, isActive: input.isActive,
        page: input.page, pageSize: input.limit + 1 });
      const capturedAt = new Date().toISOString();
      const data = vendorSearchResultSchema.parse({ page: input.page, nextPage: rows.length > input.limit ? input.page + 1 : null,
        vendors: rows.slice(0, input.limit).map((item) => ({ id: item.id, name: item.name, isActive: item.isActive,
          email: item.email, phone: item.phone, sourceLink: vendorLink(item.id, item.name) })) });
      return { status: "succeeded", data, provenance: { sourceLinks: data.vendors.map((item) => ({ ...item.sourceLink,
        entityType: "vendor" as const, entityId: item.id })), freshness: { capturedAt } } };
    } },
    "vendors.get": { async execute(raw, context) {
      const { id } = vendorGetInputSchema.parse(raw);
      const item = await repo.getVendorById(context.scope.organizationId, id);
      if (!item) return { status: "not_found", data: null };
      const data = vendorGetResultSchema.parse({ vendor: { id: item.id, name: item.name, isActive: item.isActive,
        email: item.email, phone: item.phone, salesRepName: item.salesRepName, salesRepEmail: item.salesRepEmail,
        salesRepPhone: item.salesRepPhone, website: item.website, notes: item.notes, paymentTerms: item.paymentTerms,
        defaultLeadTimeDays: item.defaultLeadTimeDays, leadTimeText: item.leadTimeText,
        sourceLink: vendorLink(item.id, item.name) } });
      return { status: "succeeded", data, provenance: { sourceLinks: [{ ...data.vendor.sourceLink,
        entityType: "vendor" as const, entityId: id }], freshness: { capturedAt: new Date().toISOString() } } };
    } },
    "purchase_orders.search": { async execute(raw, context) {
      const input = purchaseOrderSearchInputSchema.parse(raw);
      const rows = await repo.getPurchaseOrders(context.scope.organizationId, { vendorId: input.vendorId, status: input.status,
        search: input.search, startDate: input.startDate, endDate: input.endDate, page: input.page, pageSize: input.limit + 1 });
      const data = purchaseOrderSearchResultSchema.parse({ page: input.page, nextPage: rows.length > input.limit ? input.page + 1 : null,
        purchaseOrders: rows.slice(0, input.limit).map((item) => ({ id: item.id, poNumber: item.poNumber,
          status: item.status, vendor: item.vendor?.id && item.vendor.name ? { id: item.vendor.id, name: item.vendor.name } : null,
          relatedOrder: item.relatedOrder?.id ? { id: item.relatedOrder.id, orderNumber: item.relatedOrder.orderNumber,
            displayNumber: item.relatedOrder.displayNumber } : null,
          issueDate: date(item.issueDate), expectedDate: date(item.expectedDate), grandTotal: item.grandTotal,
          itemSummary: item.itemSummary, sourceLink: poLink(item.id, item.poNumber) })) });
      return { status: "succeeded", data, provenance: { sourceLinks: data.purchaseOrders.map((item) => ({ ...item.sourceLink,
        entityType: "purchase_order" as const, entityId: item.id })), freshness: { capturedAt: new Date().toISOString() } } };
    } },
    "purchase_orders.get": { async execute(raw, context) {
      const { id } = purchaseOrderGetInputSchema.parse(raw);
      const item = await repo.getPurchaseOrderWithLines(context.scope.organizationId, id);
      if (!item) return { status: "not_found", data: null };
      const data = purchaseOrderGetResultSchema.parse({ purchaseOrder: { id: item.id, poNumber: item.poNumber,
        status: item.status, vendor: item.vendor ? { id: item.vendor.id, name: item.vendor.name } : null,
        relatedOrder: item.relatedOrder ? { id: item.relatedOrder.id, orderNumber: item.relatedOrder.orderNumber,
          displayNumber: item.relatedOrder.displayNumber } : null,
        issueDate: date(item.issueDate), expectedDate: date(item.expectedDate), receivedDate: date(item.receivedDate),
        grandTotal: item.grandTotal, subtotal: item.subtotal, taxTotal: item.taxTotal, shippingTotal: item.shippingTotal,
        actualTotal: item.actualTotal, notes: item.notes,
        itemSummary: item.lineItems.slice(0, 2).map((line) => line.description).join(", ") || null,
        sourceLink: poLink(item.id, item.poNumber),
        lineItems: item.lineItems.map((line) => ({ id: line.id, description: line.description, vendorSku: line.vendorSku,
          materialId: line.materialId, quantityOrdered: line.quantityOrdered, quantityReceived: line.quantityReceived,
          unitCost: line.unitCost, lineTotal: line.lineTotal, notes: line.notes })) } });
      return { status: "succeeded", data, provenance: { sourceLinks: [{ ...data.purchaseOrder.sourceLink,
        entityType: "purchase_order" as const, entityId: id }], freshness: { capturedAt: new Date().toISOString() } } };
    } },
  };
}
