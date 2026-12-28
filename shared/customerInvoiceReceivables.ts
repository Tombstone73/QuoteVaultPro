export const customerInvoiceFilters = [
  'all', 'outstanding_ar', 'overdue', 'due_today', 'due_within_7_days', 'current',
  'unpaid', 'paid', 'draft', 'void', 'sent',
] as const;

export type CustomerInvoiceFilter = typeof customerInvoiceFilters[number];

export function normalizeCustomerInvoiceFilter(value: string): CustomerInvoiceFilter {
  return customerInvoiceFilters.find(filter => filter === value) ?? 'all';
}

export type CustomerInvoicePaymentSelection = {
  invoiceId: string;
  remainingCents: number;
  currency: string;
};

export type CustomerInvoiceReceivable = Omit<CustomerInvoicePaymentSelection, 'invoiceId'> & {
  dueDate: string | null;
  daysOverdue: number | null;
  paymentBlockReason: string | null;
};

export type CustomerInvoiceFilteredTotals = {
  currency: string;
  remainingCents: number;
  payableCount: number;
  blockedCount: number;
  blockedCents: number;
};

export const CUSTOMER_PAYMENT_INVOICE_LIMIT = 100;
