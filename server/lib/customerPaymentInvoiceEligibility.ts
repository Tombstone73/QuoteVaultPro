import type { Invoice, Order } from '@shared/schema';
import { resolveCanonicalInvoiceCustomerOwnership } from '@shared/invoiceCustomerOwnership';
import { importedReceivablePaymentBlockReason, isImportedHistoricalInvoice, type HistoricalArAuthorityInput } from '@shared/historicalArAuthority';
import { getInvoiceFinancialPaymentEligibility } from '@shared/paymentOrchestration';
import { isCanceledOrder } from '@shared/operationalState';

type PaymentInvoice = Pick<Invoice, 'customerId' | 'contactId' | 'orderId' | 'status'> & HistoricalArAuthorityInput;
type PaymentOrder = Pick<Order, 'id' | 'customerId' | 'contactId' | 'state' | 'status' | 'canceledAt'>;

/** The same eligibility used for a staff payment preview and its locked posting. */
export function inspectCustomerPaymentInvoice(invoice: PaymentInvoice, order: PaymentOrder | null, remainingCents: number, staffSelection: boolean) {
  const owner = resolveCanonicalInvoiceCustomerOwnership({
    invoiceCustomerId: invoice.customerId, invoiceContactId: invoice.contactId, invoiceImportSource: invoice.importSource,
    linkedOrderId: invoice.orderId, linkedOrderCustomerId: order?.customerId, linkedOrderContactId: order?.contactId,
  });
  const eligibility = getInvoiceFinancialPaymentEligibility({ invoiceStatus: invoice.status, remainingCents });
  const orderCanceled = isCanceledOrder(order);
  const blocked = (code: string, reason: string) => ({ owner, failure: { code, reason }, excludedReason: eligibility.blockedReason });
  const importedBlock = importedReceivablePaymentBlockReason(invoice);
  if (importedBlock) return blocked('IMPORTED_AR_PAYMENT_REVIEW_REQUIRED', importedBlock);
  if (!staffSelection && isImportedHistoricalInvoice(invoice)) {
    return blocked('IMPORTED_AR_PAYMENT_REVIEW_REQUIRED', 'Use the authorized staff manual payment workflow for imported Active A/R.');
  }
  if (invoice.orderId && !order) return blocked('ORDER_NOT_FOUND', 'its linked Order could not be verified.');
  if (isImportedHistoricalInvoice(invoice) && order && order.customerId !== invoice.customerId) {
    return blocked('BILLING_OWNERSHIP_REVIEW_REQUIRED', 'its approved customer differs from its linked Order owner.');
  }
  if (!staffSelection && invoice.orderId && orderCanceled) return blocked('ORDER_CANCELLED', 'its linked Order is cancelled.');
  if (!owner.customerId) {
    return blocked('CONTACT_INVOICE_CUSTOMER_PAYMENT_UNSUPPORTED', 'it is Contact-owned and cannot enter a Customer payment batch. Use the existing invoice-scoped payment interface.');
  }
  if (owner.customerId !== invoice.customerId || (invoice.orderId && !order?.customerId)) {
    return blocked('BILLING_OWNERSHIP_REVIEW_REQUIRED', 'its Customer billing ownership could not be verified against its linked Order.');
  }
  if (staffSelection && orderCanceled) return blocked('ORDER_CANCELLED', 'its linked Order is cancelled.');
  if (staffSelection && !eligibility.payable && remainingCents > 0) {
    return blocked('INVOICE_NOT_PAYABLE', `its current status does not permit payment. ${eligibility.blockedReason || ''}`);
  }
  return { owner, failure: null, excludedReason: eligibility.blockedReason };
}
