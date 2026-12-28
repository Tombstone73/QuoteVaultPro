import { getAccountsReceivableAging } from '@shared/accountsReceivableReport';
import { classifyCustomerExposureInvoice } from '@shared/customerCreditExposure';
import type { CustomerInvoiceFilter } from '@shared/customerInvoiceReceivables';
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { normalizeInvoiceAccountingDisplay, type InvoiceAccountingDisplayInput, type InvoiceAccountingPaymentInput } from '@shared/invoiceAccountingDisplay';
import { hasFirstApprovalInvoiceDateAnchor } from '@shared/invoicePaymentTerms';
import { isInvoiceApprovedForAccounting } from './invoiceAccountingApproval';
import { invoiceDocumentDatePart } from './invoiceDocumentDate';
import { organizationBusinessToday } from './orderDueDate';

export type CustomerReceivableInvoiceInput = InvoiceAccountingDisplayInput & {
  status: string | null;
  dueDate: Date | null;
  accountingApprovedAt: Date | null;
  accountingApprovalRevokedAt: Date | null;
  accountingApprovedVersion: number | null;
  invoiceVersion: number;
  qbSyncStatus: string | null;
  lastQbSyncedVersion: number | null;
};

export function projectCustomerExposureInvoice(invoice: CustomerReceivableInvoiceInput, payments: InvoiceAccountingPaymentInput[]) {
  const display = normalizeInvoiceAccountingDisplay({ ...invoice, payments });
  const exposure = {
    status: invoice.status,
    approvedForAccounting: resolveHistoricalArState(invoice) === 'historical_open_ar_reconciled'
      || isInvoiceApprovedForAccounting(invoice),
    remainingCents: display.remainingCents,
    creditCents: display.creditCents,
    displayStatus: display.displayStatus,
  };
  return { display, exposure, bucket: classifyCustomerExposureInvoice(exposure) };
}

/** Date-only approval/import anchors are stored in UTC. Legacy timestamps use the organization calendar. */
export function customerReceivableDueDate(invoice: CustomerReceivableInvoiceInput, timezone: string) {
  if (!invoice.dueDate) return null;
  return invoice.importSource === 'quickbooks' || hasFirstApprovalInvoiceDateAnchor(invoice)
    ? invoiceDocumentDatePart(invoice.dueDate)
    : organizationBusinessToday(invoice.dueDate, timezone);
}

export function customerReceivableDaysOverdue(dueDate: string | null, businessDate: string, bucket: ReturnType<typeof classifyCustomerExposureInvoice>) {
  return bucket === 'outstanding_ar' ? getAccountsReceivableAging(dueDate, businessDate).daysPastDue : null;
}

export function matchesCustomerInvoiceFilter(
  filter: CustomerInvoiceFilter,
  row: { status: string | null; displayStatus: string; bucket: ReturnType<typeof classifyCustomerExposureInvoice>; dueDate: string | null },
  today: string,
  weekEnd: string,
) {
  const status = String(row.status || '').trim().toLowerCase();
  const isOutstanding = row.bucket === 'outstanding_ar';
  switch (filter) {
    case 'outstanding_ar': return isOutstanding;
    case 'overdue': return isOutstanding && row.dueDate !== null && row.dueDate < today;
    case 'due_today': return isOutstanding && row.dueDate === today;
    case 'due_within_7_days': return isOutstanding && row.dueDate !== null && row.dueDate >= today && row.dueDate <= weekEnd;
    case 'current': return isOutstanding && row.dueDate !== null && row.dueDate >= today;
    case 'paid': return row.displayStatus === 'Paid' || row.displayStatus === 'Paid Historical';
    case 'draft': return status === 'draft';
    case 'void': return ['void', 'voided', 'canceled', 'cancelled'].includes(status);
    // The list's legacy Unpaid and Sent predicates are applied by the list query.
    default: return true;
  }
}
