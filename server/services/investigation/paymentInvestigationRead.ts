import type { PaymentReceipt } from "@shared/paymentReceiptHistory";
import type { InvestigationSnapshot } from "@shared/investigationContracts";

/** The same receipt identity and read boundary used by the staff Payments page.
 * A batch is one receipt, not one collection per Invoice allocation. */
export const paymentReceiptReference = (receipt: Pick<PaymentReceipt, "id" | "reference">): Extract<InvestigationSnapshot, { type: "payment" }>["resource"] => ({
  type: "payment", id: receipt.id,
  label: (receipt.reference?.trim() || `Payment receipt ${receipt.id}`).slice(0, 160),
  href: `/payments?receipt=${encodeURIComponent(receipt.id)}`,
});

export function toPaymentInvestigationSnapshot(receipt: PaymentReceipt): Extract<InvestigationSnapshot, { type: "payment" }> {
  return {
    type: "payment", resource: paymentReceiptReference(receipt), current: { status: receipt.status },
    appliedAt: receipt.appliedAt, amountCents: receipt.amountCents, retainedCents: receipt.retainedCents,
    method: receipt.method, provider: receipt.provider, status: receipt.status, reference: receipt.reference,
    customer: receipt.customerId && receipt.customerName ? { type: "customer", id: receipt.customerId, label: receipt.customerName, href: `/customers/${receipt.customerId}` } : null,
    allocatedCents: receipt.allocatedCents, refundedCents: receipt.refundedCents, unappliedCents: receipt.unappliedCents,
    linkageWarning: receipt.linkageWarning, allocationCount: receipt.allocations.length,
    allocationsTruncated: receipt.allocations.length > 20,
    allocations: receipt.allocations.slice(0, 20).map((allocation) => ({
      paymentId: allocation.paymentId,
      invoice: { type: "invoice", id: allocation.invoiceId, label: allocation.invoiceNumber, href: `/invoices/${allocation.invoiceId}` },
      amountCents: allocation.amountCents, status: allocation.status,
      originalPaymentId: allocation.originalPaymentId ?? null, appliedAt: allocation.appliedAt ?? null,
      order: allocation.orderId ? { type: "order", id: allocation.orderId, label: allocation.orderNumber || allocation.orderId, href: `/orders/${allocation.orderId}` } : null,
    })),
  };
}

// Lazy construction avoids loading DB/provider infrastructure into the catalog.
export async function searchPaymentInvestigationReceipts(organizationId: string, query: string, limit: number) {
  const { readPaymentReceiptHistory } = await import("../paymentReceiptHistoryService");
  return (await readPaymentReceiptHistory({ organizationId, search: query, page: 1, pageSize: limit })).rows;
}

export async function getPaymentInvestigationReceipt(organizationId: string, receiptId: string) {
  if (!/^(batch|advance|payment)-[A-Za-z0-9_-]{1,128}$/.test(receiptId)) return null;
  const { readPaymentReceipt } = await import("../paymentReceiptHistoryService");
  const detail = await readPaymentReceipt(organizationId, receiptId);
  return detail?.receipt ?? null;
}

export async function getInvoiceInvestigationReceiptReferences(organizationId: string, invoiceId: string) {
  const { readInvoicePaymentReceiptLinks } = await import("../paymentReceiptHistoryService");
  const links = await readInvoicePaymentReceiptLinks(organizationId, invoiceId);
  // Multiple allocation/refund rows can link to the same original receipt.
  const receipts = new Map(Array.from(links.values(), (link) => [link.id, paymentReceiptReference(link)] as const));
  return Array.from(receipts.values());
}
