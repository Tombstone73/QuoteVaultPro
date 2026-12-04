import { beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals";

const getVendors = jest.fn<(...args: any[]) => Promise<any>>();
const getVendorById = jest.fn<(...args: any[]) => Promise<any>>();
const getPurchaseOrders = jest.fn<(...args: any[]) => Promise<any>>();
const getPurchaseOrderWithLines = jest.fn<(...args: any[]) => Promise<any>>();
jest.unstable_mockModule("../storage", () => ({ storage: { getVendors, getVendorById, getPurchaseOrders, getPurchaseOrderWithLines } }));

let createPurchasingReadToolAdapters: typeof import("../services/assistant/purchasingReadTools").createPurchasingReadToolAdapters;
beforeAll(async () => ({ createPurchasingReadToolAdapters } = await import("../services/assistant/purchasingReadTools")));
beforeEach(() => jest.clearAllMocks());
const context = { scope: { organizationId: "org_1", userId: "owner_1" } } as any;
const vendor = { id: "vendor_1", name: "Paper Co", isActive: true, email: "sales@example.com", phone: null,
  salesRepName: null, salesRepEmail: null, salesRepPhone: null, website: null, notes: "Lead time varies",
  paymentTerms: "net_30", defaultLeadTimeDays: 5, leadTimeText: null, apiKey: "never-return" };
const po = { id: "po_1", poNumber: "PO-1001", status: "issued", vendor, relatedOrder: null,
  issueDate: new Date("2026-12-04T12:00:00Z"), expectedDate: null, receivedDate: null,
  grandTotal: "100.00", subtotal: "90.00", taxTotal: "0.00", shippingTotal: "10.00", actualTotal: null,
  itemSummary: "Paper", notes: "Order paper", paymentInstructions: "bank-account-secret",
  lineItems: [{ id: "line_1", description: "Paper", vendorSku: "P-1", materialId: null,
    quantityOrdered: "10.00", quantityReceived: "0.00", unitCost: "9.0000", lineTotal: "90.0000", notes: null }] };

describe("native purchasing read adapters", () => {
  it("pages vendor and PO searches within the current organization", async () => {
    getVendors.mockResolvedValue([vendor, vendor, vendor]);
    getPurchaseOrders.mockResolvedValue([po, po, po]);
    const tools = createPurchasingReadToolAdapters();
    const vendors = await tools["vendors.search"]!.execute({ search: "Paper", page: 2, limit: 2 }, context);
    expect(vendors.status).toBe("succeeded");
    expect((vendors.data as any).nextPage).toBe(3);
    expect(getVendors).toHaveBeenCalledWith("org_1", expect.objectContaining({ search: "Paper", page: 2, pageSize: 3 }));
    const orders = await tools["purchase_orders.search"]!.execute({ vendorId: "vendor_1", status: "issued", page: 1, limit: 2 }, context);
    expect(orders.status).toBe("succeeded");
    expect((orders.data as any).nextPage).toBe(2);
    expect(getPurchaseOrders).toHaveBeenCalledWith("org_1", expect.objectContaining({ vendorId: "vendor_1", status: "issued", pageSize: 3 }));
    expect(JSON.stringify(orders)).not.toContain("bank-account-secret");
  });

  it("reads native details without exporting uncontracted credentials or payment instructions", async () => {
    getVendorById.mockResolvedValue(vendor);
    getPurchaseOrderWithLines.mockResolvedValue(po);
    const tools = createPurchasingReadToolAdapters();
    const vendorDetail = await tools["vendors.get"]!.execute({ id: "vendor_1" }, context);
    const poDetail = await tools["purchase_orders.get"]!.execute({ id: "po_1" }, context);
    expect(vendorDetail.status).toBe("succeeded");
    expect(poDetail.status).toBe("succeeded");
    expect(getVendorById).toHaveBeenCalledWith("org_1", "vendor_1");
    expect(getPurchaseOrderWithLines).toHaveBeenCalledWith("org_1", "po_1");
    expect(JSON.stringify([vendorDetail, poDetail])).not.toMatch(/never-return|bank-account-secret/);
    expect((poDetail.data as any).purchaseOrder.lineItems).toHaveLength(1);
  });
});
