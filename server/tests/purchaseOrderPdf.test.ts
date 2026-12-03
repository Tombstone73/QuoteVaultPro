import { expect, test } from "@jest/globals";
import { PDFDict, PDFDocument, PDFName } from "pdf-lib";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PurchaseOrderSnapshot } from "@shared/schema";
import { generatePurchaseOrderPdf, purchaseOrderPdfFilename } from "../lib/purchaseOrderPdf";

const at = new Date("2026-12-01T12:00:00Z");
const snapshot: PurchaseOrderSnapshot = {
  poNumber: "PO-1004", issueDate: "2026-12-01", expectedDate: null,
  vendor: { name: "Hiker Grommets Presses", email: "orders@example.invalid", phone: null },
  orderNumber: null, shipTo: "Titan Graphics - 4100 Fixture Avenue, Indianapolis, IN 46204",
  notes: "Internal purchasing note", paymentTerms: null, paymentMethod: null, paymentInstructions: null,
  subtotal: "800.00", shippingTotal: "0", taxTotal: "0", grandTotal: "800.00",
  lines: [{ id: "grommets", description: "Brass grommets", vendorSku: "HGP-00", quantityOrdered: "10000.00", unitCost: "0.0800", lineTotal: "800.0000" }],
};

async function extract(pdf: Buffer) {
  const document = await getDocument({ data: Uint8Array.from(pdf), useSystemFonts: true }).promise;
  try {
    return await Promise.all(Array.from({ length: document.numPages }, async (_, index) => {
      const page = await document.getPage(index + 1);
      const { items } = await page.getTextContent();
      const runs = items.flatMap(item => "str" in item && item.str.trim() ? [{
        text: item.str, x: item.transform[4], y: item.transform[5], width: item.width,
      }] : []);
      return { view: page.view, runs, text: runs.map(run => run.text).join(" ") };
    }));
  } finally {
    await document.destroy();
  }
}

test("formats the historical PO-1004 fixture with exact purchasing values and no fabricated optional details", async () => {
  const pages = await extract(await generatePurchaseOrderPdf(snapshot, 0, at));
  expect(pages).toHaveLength(1);
  const { view, text, runs } = pages[0];
  expect(view).toEqual([0, 0, 612, 792]);
  for (const value of ["PURCHASE ORDER", "PO-1004", "Dec 1, 2026", "Revision 0", "Titan Graphics",
    "VENDOR", "Hiker Grommets Presses", "orders@example.invalid", "SHIP TO", "4100 Fixture Avenue",
    "Description / SKU", "Quantity", "Unit Cost", "Amount", "Brass grommets", "HGP-00", "10,000", "$0.0800", "Grand Total", "$800.00"]) {
    expect(text).toContain(value);
  }
  expect(text).not.toMatch(/Not set|DRAFT|Internal purchasing note|Expected delivery|Shipping|Tax/);
  for (const [value, heading] of [["10,000", "Quantity"], ["$0.0800", "Unit Cost"], ["$800.00", "Amount"]]) {
    const amount = runs.find(run => run.text === value)!;
    const title = runs.find(run => run.text === heading)!;
    expect(amount.x + amount.width).toBeCloseTo(title.x + title.width, 2);
  }
  expect(purchaseOrderPdfFilename(snapshot.poNumber, 0)).toBe("PO-1004-r0.pdf");
});

test('prints an explicitly provisional zero without claiming the source stated tax', async () => {
  const [{text}] = await extract(await generatePurchaseOrderPdf({...snapshot,expectedTaxProvisional:true},null,at));
  expect(text).toMatch(/\$0\.00\s+Expected tax \(not stated; provisional\)/);
});

test("retains fractional quantities, rounds the stored line amount for display, and prints exact saved totals and charges", async () => {
  const pages = await extract(await generatePurchaseOrderPdf({
    ...snapshot,
    vendor: { ...snapshot.vendor!, address: "8 International Industrial Equipment Parkway\nWarehouse and sales office, Suite 686\nManchester, United Kingdom" },
    company: { name: "Titan Graphics", address: "15 Test Boulevard\nIndianapolis, IN 46204", phone: "555-0101",
      email: "purchasing@example.invalid", website: "example.invalid", logoAssetId: null, inlineLogo: null },
    expectedDate: "2026-12-08", orderNumber: "ORD-1024", paymentTerms: "cod", paymentMethod: "check",
    paymentInstructions: "Payment according to saved terms.",
    subtotal: "817.88", shippingTotal: "12.00", taxTotal: "6.00", grandTotal: "840.10",
    otherCharges: [
      { id: "handling", description: "Vendor handling", amount: "3.00", allocatable: true },
      { id: "paperwork", description: "Import paperwork", amount: "1.22", allocatable: false },
    ],
    lines: [...snapshot.lines, { id: "service", description: "Fractional setup", vendorSku: null,
      quantityOrdered: "1.25", unitCost: "2.3400", lineTotal: "17.8750" }],
  }, 3, at));
  expect(pages).toHaveLength(1);
  const { text } = pages[0];
  for (const value of ["1.25", "$2.3400", "$17.88", "Vendor handling", "$3.00", "Import paperwork", "$1.22",
    "$817.88", "Shipping", "$12.00", "Tax", "$6.00", "$840.10", "purchasing@example.invalid",
    "Manchester, United Kingdom", "Expected delivery", "Dec 8, 2026", "Related Order", "ORD-1024",
    "Payment terms", "Payment method", "Payment according to saved terms."]) {
    expect(text).toContain(value);
  }
  expect(text.match(/Vendor handling/g)).toHaveLength(1);
  expect(text).not.toMatch(/Allocatable|Internal purchasing note/);
});

test("embeds a supplied document logo and falls back to company text when it is unavailable", async () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFeYAAAAASUVORK5CYII=";
  const document = await PDFDocument.load(await generatePurchaseOrderPdf(snapshot, 0, at, { logoDataUrl: png }));
  const images = document.getPage(0).node.Resources()?.lookupMaybe(PDFName.of("XObject"), PDFDict);
  expect(images?.keys()).toHaveLength(1);

  const [page] = await extract(await generatePurchaseOrderPdf(snapshot, 0, at, { logoDataUrl: "data:image/png;base64,invalid" }));
  expect(page.text).toContain("Titan Graphics");
  expect(page.text).toContain("Grand Total");
});

test("paginates a long row, multiple charges and long notes while retaining every item and repeating table headers", async () => {
  const longDescription = Array.from({ length: 380 }, (_, index) => "Component-" + (index + 1)).join(" ");
  const longSku = "STOCK-" + "Q".repeat(140) + "-SKU-END";
  const items = Array.from({ length: 54 }, (_, index) => ({
    id: String(index), description: "Stock fixture line " + String(index + 1).padStart(2, "0"), vendorSku: null,
    quantityOrdered: "1", unitCost: "20.0000", lineTotal: "20.0000",
  }));
  const pages = await extract(await generatePurchaseOrderPdf({
    ...snapshot,
    shipTo: "Titan Graphics - " + Array(16).fill("Receiving section at building nine").join("\n"),
    vendor: { ...snapshot.vendor!, address: Array(13).fill("Vendor address line for export documentation").join("\n") },
    notes: Array(155).fill("Long saved draft instructions for execution and packaging.").join(" ") + " END-OF-NOTES",
    lines: [{ ...snapshot.lines[0], description: longDescription, vendorSku: longSku }, ...items],
    otherCharges: Array.from({ length: 44 }, (_, index) => ({ id: String(index), amount: "1.25",
      description: "Additional charge " + (index + 1) + " for packaging, processing and heavy stock handling", allocatable: false })),
  }, null, at, { draftLineNotes: new Map([["grommets", "Use original containers."]]) }));
  expect(pages.length).toBeGreaterThan(5);
  for (const [index, page] of pages.entries()) {
    expect(page.text).toContain("DRAFT");
    expect(page.text).toContain("PO-1004");
    expect(page.text).toContain("Page " + (index + 1) + " of " + pages.length);
    if (/Component-\d|Stock fixture line/.test(page.text)) expect(page.text).toContain("Description / SKU");
    for (const run of page.runs) {
      expect(run.x).toBeGreaterThanOrEqual(43.99);
      // PDF.js and pdf-lib differ slightly on glyph widths for the same standard font.
      expect(run.x + run.width).toBeLessThanOrEqual(568.5);
      expect(run.y).toBeGreaterThanOrEqual(32.99);
      expect(run.y).toBeLessThan(748);
    }
  }
  const all = pages.map(page => page.text).join(" ");
  for (const item of items) expect(all).toContain(item.description);
  for (const value of ["Component-1", "Component-380", "SKU-END", "Use original containers.", "Additional charge 44", "END-OF-NOTES"]) {
    expect(all).toContain(value);
  }
  expect(all.match(/\$0\.0800/g)).toHaveLength(1);
  expect(all.match(/Grand Total/g)).toHaveLength(1);
  expect(purchaseOrderPdfFilename(snapshot.poNumber, null)).toBe("PO-1004-draft.pdf");
});
