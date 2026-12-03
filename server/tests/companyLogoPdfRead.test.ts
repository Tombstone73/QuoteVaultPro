import { afterEach, expect, jest, test } from "@jest/globals";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import sharp from "sharp";

const getAssetById = jest.fn<(...args: any[]) => Promise<any>>();
const resolveOriginal = jest.fn<(...args: any[]) => Promise<any>>();
const getById = jest.fn<(...args: any[]) => Promise<any>>();
const getDownloadHandle = jest.fn<(...args: any[]) => Promise<any>>();

jest.unstable_mockModule("../services/assets/AssetRepository", () => ({ assetRepository: { getAssetById } }));
jest.unstable_mockModule("../services/storage/CanonicalFileReadResolver", () => ({ canonicalFileReadResolver: { resolveOriginal } }));
jest.unstable_mockModule("../storage/storageProviderConfig.repo", () => ({ storageProviderConfigRepository: { getById } }));
jest.unstable_mockModule("../services/storage/StorageRegistry", () => ({ storageRegistry: { getAdapter: () => ({ getDownloadHandle }) } }));

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; jest.clearAllMocks(); });

test("saved org logo is read through canonical private storage and embedded in Invoice and PO PDFs", async () => {
  const png = await sharp({ create: { width: 308, height: 300, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 0 } } }).png().toBuffer();
  getAssetById.mockImplementation(async (org: string, id: string) => org === "org_1" && id === "asset_1"
    ? { id, organizationId: org, fileRecordId: "file_1", mimeType: "image/png" } : null);
  resolveOriginal.mockResolvedValue({ status: "available", providerConfigId: "provider_1", objectKey: "org_1/logo.png" });
  getById.mockResolvedValue({ id: "provider_1", providerType: "supabase" });
  getDownloadHandle.mockResolvedValue({ kind: "signed_url", value: "https://private-storage.example.test/logo.png" });
  global.fetch = jest.fn(async () => new Response(png, { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch;

  const { resolveCompanyLogoDataUrl } = await import("../lib/documentCompanyBranding");
  const settings = { organizationId: "org_1", invoiceLogoAssetId: "asset_1", companyDisplayName: "Logo Print" };
  const logo = await resolveCompanyLogoDataUrl(settings);
  expect(logo).toBe(`data:image/png;base64,${png.toString("base64")}`);
  expect(getAssetById).toHaveBeenCalledWith("org_1", "asset_1");
  expect(await resolveCompanyLogoDataUrl({ ...settings, organizationId: "org_2" })).toBeNull();

  const { generateInvoicePdfBytes } = await import("../lib/invoicePdf");
  const invoice = await PDFDocument.load(await generateInvoicePdfBytes({
    invoice: { invoiceNumber: 77, status: "finalized", currency: "USD", issueDate: "2026-12-01", dueDate: "2026-12-15", subtotalCents: 2500, taxCents: 0, shippingCents: 0, totalCents: 2500 },
    customer: { companyName: "Customer Co" }, paymentSummary: { totalCents: 2500, amountPaidCents: 0, amountDueCents: 2500 },
    lineItems: [{ description: "Test item", quantity: 1, unitPriceCents: 2500, lineTotalCents: 2500 }], companySettings: settings,
  } as any));
  expect(invoice.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict)?.keys().length).toBeGreaterThan(0);

  const { generatePurchaseOrderPdf } = await import("../lib/purchaseOrderPdf");
  const purchaseOrder = await PDFDocument.load(await generatePurchaseOrderPdf({
    poNumber: "PO-LOGO", issueDate: "2026-12-01", expectedDate: null, vendor: null, orderNumber: null, shipTo: "Logo Print",
    notes: null, paymentTerms: null, paymentMethod: null, paymentInstructions: null, subtotal: "25.00", shippingTotal: "0", taxTotal: "0", grandTotal: "25.00",
    lines: [{ id: "item_1", description: "Test item", vendorSku: null, quantityOrdered: "1", unitCost: "25.00", lineTotal: "25.00" }],
  }, 0, new Date("2026-12-01T12:00:00Z"), { logoDataUrl: await resolveCompanyLogoDataUrl(settings) }));
  expect(purchaseOrder.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict)?.keys().length).toBeGreaterThan(0);
});
