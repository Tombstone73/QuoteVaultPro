import type { PurchaseOrderSnapshot } from "@shared/schema";
import {
  formatScaledDecimal, purchasePaymentMethodLabel, purchasePaymentTermsLabel, roundPurchaseDecimal, scaledDecimal,
} from "@shared/purchaseOrderWorkflow";
import { renderPurchaseOrderTemplate } from "./purchaseOrderPdfTemplate";

export function purchaseOrderPdfFilename(poNumber: string, revision: number | null) {
  return poNumber.replace(/[^a-zA-Z0-9_-]/g, "_") + (revision === null ? "-draft" : "-r" + revision) + ".pdf";
}

function groupedDecimal(value: string, minimumDecimals: number) {
  const [whole, fraction = ""] = value.split(".");
  const digits = fraction.replace(/0+$/, "").padEnd(minimumDecimals, "0");
  return whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + (digits ? "." + digits : "");
}

function currency(value: string, extended = false) {
  const cents = extended ? roundPurchaseDecimal(scaledDecimal(value, 4), 100n) : scaledDecimal(value, 2);
  const amount = groupedDecimal(formatScaledDecimal(cents, 2), 2);
  return amount.startsWith("-") ? "-$" + amount.slice(1) : "$" + amount;
}

const shortDate = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
function displayDate(value: string) {
  const date = new Date(value.slice(0, 10) + "T00:00:00Z");
  return Number.isNaN(date.getTime()) ? value : shortDate.format(date);
}

type PdfOptions = { draftLineNotes?: ReadonlyMap<string, string | null>; logoDataUrl?: string | null };

export async function generatePurchaseOrderPdf(
  snapshot: PurchaseOrderSnapshot, revision: number | null, at: Date, options: PdfOptions = {},
) {
  const draft = revision === null;
  // Legacy snapshots saved the receiving company and address as one string.
  const [receivingName = "", ...receivingAddress] = (snapshot.shipTo ?? "").split(" - ");
  const address = receivingAddress.join(" - ");
  const hasSeparateAddress = receivingAddress.length > 0;
  const company = snapshot.company
    ? { name: snapshot.company.name, details: [snapshot.company.address, snapshot.company.phone, snapshot.company.email, snapshot.company.website] }
    : { name: hasSeparateAddress ? receivingName : "", details: [address] };
  const vendor = snapshot.vendor;
  const details = [
    snapshot.expectedDate ? ["Expected delivery", displayDate(snapshot.expectedDate)] : null,
    snapshot.paymentTerms ? ["Payment terms", purchasePaymentTermsLabel(snapshot.paymentTerms)] : null,
    snapshot.paymentMethod ? ["Payment method", purchasePaymentMethodLabel(snapshot.paymentMethod)] : null,
    snapshot.orderNumber ? ["Related Order", snapshot.orderNumber] : null,
  ].flatMap(entry => entry && entry[1] !== "Not set" ? [{ label: entry[0], value: entry[1] }] : []);

  const totals = [
    { label: "Subtotal", amount: currency(snapshot.subtotal) },
    ...(scaledDecimal(snapshot.shippingTotal, 2) !== 0n ? [{ label: "Shipping", amount: currency(snapshot.shippingTotal) }] : []),
    ...(snapshot.expectedTaxProvisional || scaledDecimal(snapshot.taxTotal, 2) !== 0n ? [{ label: snapshot.expectedTaxProvisional ? "Expected tax (not stated; provisional)" : "Tax", amount: currency(snapshot.taxTotal) }] : []),
    ...(snapshot.otherCharges ?? []).map(charge => ({ label: charge.description, amount: currency(charge.amount) })),
  ];

  return renderPurchaseOrderTemplate({
    number: snapshot.poNumber,
    issueDate: displayDate(snapshot.issueDate),
    revision,
    company,
    logoDataUrl: options.logoDataUrl,
    vendor: vendor && { name: vendor.name, details: [vendor.address, vendor.phone, vendor.email] },
    shipTo: {
      name: hasSeparateAddress || snapshot.company ? receivingName : "",
      details: [hasSeparateAddress ? address : snapshot.company ? null : receivingName],
    },
    details,
    items: snapshot.lines.map(line => ({
      description: line.description, sku: line.vendorSku,
      quantity: groupedDecimal(line.quantityOrdered, 0), unitCost: "$" + groupedDecimal(line.unitCost, 4),
      amount: currency(line.lineTotal, true),
      note: draft ? options.draftLineNotes?.get(line.id) : undefined,
    })),
    totals,
    grandTotal: currency(snapshot.grandTotal),
    paymentInstructions: snapshot.paymentInstructions,
    // Preserve the existing disclosure boundary for unclassified notes.
    notes: draft ? snapshot.notes : null,
  }, at);
}
