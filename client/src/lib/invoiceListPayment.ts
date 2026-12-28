import type { InvoiceListItem } from "@/hooks/useInvoices";
import { importedReceivablePaymentBlockReason, isImportedHistoricalInvoice } from "@shared/historicalArAuthority";
import { getInvoiceFinancialPaymentEligibility } from "@shared/paymentOrchestration";

const invoiceBalanceCents = (invoice: InvoiceListItem) => Math.max(0, Math.round(Number(invoice.displayRemaining ?? invoice.balanceDue ?? Number(invoice.total) - Number(invoice.amountPaid)) * 100));

export const getInvoiceListTakePaymentPath = (invoiceId: string) => `/invoices/${invoiceId}?takePayment=1`;

export const canTakePaymentFromInvoiceList = (invoice: InvoiceListItem) => {
  return !importedReceivablePaymentBlockReason(invoice) && getInvoiceFinancialPaymentEligibility({
    invoiceStatus: invoice.status,
    remainingCents: invoiceBalanceCents(invoice),
  }).payable;
};

export function getInvoiceListSelectionKind(invoice: InvoiceListItem, canRecordPayment: boolean): "document" | "payment" | null {
  if (isImportedHistoricalInvoice(invoice)) {
    return canRecordPayment && canTakePaymentFromInvoiceList(invoice) ? "payment" : null;
  }
  const status = String(invoice.status || "").toLowerCase();
  return ["void", "canceled", "cancelled"].includes(status) ? null : "document";
}
