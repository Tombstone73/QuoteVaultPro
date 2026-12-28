import { computeInvoicePaymentRollup, type PaymentRollupInput } from './rollups/invoicePaymentRollup';

/** Imported documents carry their own A/R authority. Local Payment absence is not evidence of debt. */
export const HISTORICAL_AR_STATES = [
  'historical_closed',
  'historical_open_ar_reconciled',
  'historical_review_required',
] as const;

export type HistoricalArState = typeof HISTORICAL_AR_STATES[number];

export type HistoricalArAuthorityInput = {
  importSource?: string | null;
  importedAt?: Date | string | null;
  isHistorical?: boolean | null;
  customerId?: string | null;
  externalAccountingId?: string | null;
  qbInvoiceId?: string | null;
  totalCents?: number | null;
  historicalArState?: string | null;
  historicalArSourceBalanceCents?: number | null;
  historicalArApprovedAt?: Date | string | null;
  historicalArApprovedByUserId?: string | null;
  historicalArApprovalEvidence?: unknown;
};

export function isImportedHistoricalInvoice(input: HistoricalArAuthorityInput): boolean {
  return Boolean(String(input.importSource || '').trim() || input.importedAt || input.isHistorical || input.historicalArState);
}

function hasApprovalEvidence(input: HistoricalArAuthorityInput): boolean {
  const evidence = input.historicalArApprovalEvidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  const row = evidence as Record<string, unknown>;
  return ['sourceInvoiceId', 'customerId', 'sourceStatus', 'sourceDate', 'paymentEvidence']
    .every((key) => typeof row[key] === 'string' && Boolean(String(row[key]).trim()))
    && row.customerId === input.customerId
    && row.sourceInvoiceId === (input.externalAccountingId || input.qbInvoiceId)
    && Number.isSafeInteger(row.originalCents)
    && row.originalCents === input.totalCents
    && Number(row.originalCents) >= Number(input.historicalArSourceBalanceCents)
    && row.remainingCents === input.historicalArSourceBalanceCents;
}

export function resolveHistoricalArState(input: HistoricalArAuthorityInput): HistoricalArState | null {
  if (!isImportedHistoricalInvoice(input)) return null;
  if (input.historicalArState === 'historical_closed') return 'historical_closed';
  if (input.historicalArState === 'historical_open_ar_reconciled'
    && Number.isSafeInteger(input.historicalArSourceBalanceCents)
    && Number(input.historicalArSourceBalanceCents) > 0
    && input.historicalArApprovedAt
    && input.historicalArApprovedByUserId
    && hasApprovalEvidence(input)) {
    return 'historical_open_ar_reconciled';
  }
  // Null, unknown, or unproven legacy states fail closed for customers.
  return 'historical_review_required';
}

/** Amount already settled by the imported source ledger, with no PH payment attribution. */
export function quickBooksSourceSettlementCents(input: HistoricalArAuthorityInput): number | null {
  if (input.importSource !== 'quickbooks' || !input.historicalArApprovalEvidence) return null;
  const evidence = input.historicalArApprovalEvidence as Record<string, unknown>;
  if (evidence.paymentEvidence !== 'quickbooks_invoice_balance' || typeof evidence.settledInSourceCents !== 'number'
    || !Number.isSafeInteger(evidence.settledInSourceCents) || evidence.settledInSourceCents < 0) return null;
  return evidence.settledInSourceCents;
}

export function approvedHistoricalArBalanceCents(input: HistoricalArAuthorityInput): number {
  return resolveHistoricalArState(input) === 'historical_open_ar_reconciled'
    ? Number(input.historicalArSourceBalanceCents)
    : 0;
}

export function importedReceivablePaymentBlockReason(invoice: HistoricalArAuthorityInput & { status?: string | null }): string | null {
  const authority = resolveHistoricalArState(invoice);
  if (!authority) return null;
  if (invoice.isHistorical || authority === 'historical_closed') return 'Historical reference invoices cannot receive payments.';
  if (authority !== 'historical_open_ar_reconciled') return 'Approve and reconcile the imported invoice as Active A/R before taking payment.';
  if (String(invoice.status || '').trim().toLowerCase() === 'draft') return 'Imported drafts cannot receive payments.';
  return null;
}

/** Apply the PH ledger to the approved cutover balance. A source Payment
 * already linked at cutover is part of that balance, even if later reconciled
 * to a local row. Exporting a new PH payment never changes the cutover evidence.
 */
export function computeCollectibleInvoicePaymentRollup(
  invoice: HistoricalArAuthorityInput,
  payments: readonly (PaymentRollupInput & { externalAccountingId?: string | null })[],
  invoiceTotalCents = invoice.totalCents ?? 0,
) {
  if (!isImportedHistoricalInvoice(invoice)) return computeInvoicePaymentRollup({ invoiceTotalCents, payments: [...payments] });
  const balance = approvedHistoricalArBalanceCents(invoice);
  if (!balance) return computeInvoicePaymentRollup({ invoiceTotalCents: 0, payments: [] });
  const links = (invoice.historicalArApprovalEvidence as { linkedTransactions?: unknown }).linkedTransactions;
  const sourcePayments = new Set(Array.isArray(links) ? links.filter(link => link?.type === 'Payment').map(link => String(link.id)) : []);
  return computeInvoicePaymentRollup({ invoiceTotalCents: balance, payments: payments.filter(payment =>
    !payment.externalAccountingId || !sourcePayments.has(payment.externalAccountingId)) });
}
