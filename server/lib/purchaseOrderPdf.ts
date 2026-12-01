import { PDFDocument, StandardFonts } from "pdf-lib";
import type { PurchaseOrderSnapshot } from "@shared/schema";
import { purchasePaymentMethodLabel, purchasePaymentTermsLabel } from "@shared/purchaseOrderWorkflow";
import { wrapCustomerStatementPdfText } from "./customerStatementPdf";

export function purchaseOrderPdfFilename(poNumber: string, revision: number | null) {
  return poNumber.replace(/[^a-zA-Z0-9_-]/g, "_") + (revision === null ? "-draft" : "-r" + revision) + ".pdf";
}

export async function generatePurchaseOrderPdf(
  snapshot: PurchaseOrderSnapshot, revision: number | null, at: Date,
  draftLineNotes?: ReadonlyMap<string, string | null>,
) {
  const isDraft = revision === null;
  const label = isDraft ? "DRAFT" : "Revision " + revision;
  const document = await PDFDocument.create();
  document.setTitle(snapshot.poNumber + " " + label);
  document.setCreationDate(at);
  document.setModificationDate(at);
  const font = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(font.getCharacterSet());
  const printable = (text: string) => Array.from(text).map(char => supported.has(char.codePointAt(0)!) ? char : " ").join("");
  const title = snapshot.poNumber + "  |  " + label;
  let page = document.addPage([612, 792]);
  let y = 750;
  function write(text: string, emphasis = false, size = 11) {
    const face = emphasis ? bold : font;
    for (const paragraph of text.split(/\r?\n/)) {
      const wrapped = wrapCustomerStatementPdfText(printable(paragraph), 520, part => face.widthOfTextAtSize(part, size));
      for (const line of wrapped.length ? wrapped : [""]) {
        if (y < 45) {
          page = document.addPage([612, 792]);
          page.drawText(printable(title), { x: 44, y: 751, size: 10, font: bold });
          y = 726;
        }
        if (line) page.drawText(line, { x: 44, y, size, font: face });
        y -= size + 5;
      }
    }
  }
  write("Purchase Order " + title, true, 18);
  write((isDraft ? "PO date " : "Issued ") + snapshot.issueDate.slice(0, 10) + "  |  Expected delivery " + (snapshot.expectedDate?.slice(0, 10) ?? "Not set"));
  if (snapshot.vendor) write("Vendor: " + [snapshot.vendor.name, snapshot.vendor.email, snapshot.vendor.phone].filter(Boolean).join("  |  "));
  if (snapshot.shipTo) write("Ship to: " + snapshot.shipTo);
  if (snapshot.orderNumber) write("Related Order: " + snapshot.orderNumber);
  write("Payment terms: " + purchasePaymentTermsLabel(snapshot.paymentTerms));
  write("Payment method: " + purchasePaymentMethodLabel(snapshot.paymentMethod));
  if (snapshot.paymentInstructions) write("Payment instructions: " + snapshot.paymentInstructions);
  y -= 10;
  for (const [index, line] of snapshot.lines.entries()) {
    write((index + 1) + ". " + line.description + (line.vendorSku ? "  |  SKU " + line.vendorSku : ""), true);
    write(line.quantityOrdered + " purchase units x $" + line.unitCost + "  =  $" + line.lineTotal);
    const note = isDraft ? draftLineNotes?.get(line.id) : null;
    if (note) write("Line notes: " + note);
  }
  y -= 10;
  write("Subtotal $" + snapshot.subtotal + "  |  Tax $" + snapshot.taxTotal + "  |  Shipping $" + snapshot.shippingTotal);
  for (const charge of snapshot.otherCharges ?? []) write(charge.description + "  |  $" + charge.amount);
  write("Purchase order total $" + snapshot.grandTotal, true, 13);
  if (isDraft && snapshot.notes) write("Notes: " + snapshot.notes);
  return Buffer.from(await document.save());
}
