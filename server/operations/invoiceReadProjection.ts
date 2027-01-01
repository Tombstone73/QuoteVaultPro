import { canCancelEmailQueueJob } from '@shared/emailQueueLifecycle';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

// Only scalar display cells may cross this boundary, never a nested database row.
function cells(value: unknown, names: readonly string[]) {
  const row = object(value);
  const result: Record<string, string | number | boolean | null> = {};
  for (const name of names) {
    const v = row[name];
    if (v instanceof Date) result[name] = v.toISOString();
    else if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') result[name] = v;
  }
  return result;
}
const rows = (value: unknown) => Array.isArray(value) ? value : [];

export function invoiceListForMcp(value: unknown) {
  const page = object(value);
  return {
    pagination: cells(page.pagination, ['page', 'pageSize', 'totalCount', 'totalPages']),
    data: rows(page.data).map(row => cells(row, [
      'id', 'invoiceNumber', 'displayNumber', 'orderId', 'customerId', 'customerName', 'jobName',
      'status', 'displayStatus', 'issueDate', 'dueDate', 'currency', 'totalCents', 'displayPaidCents',
      'displayRemainingCents', 'balanceDue', 'emailDeliveryStatus', 'reminderStatus',
    ])),
    ...(Array.isArray(page.totalsByCurrency) && {
      totalsByCurrency: page.totalsByCurrency.map(row => cells(row, ['currency', 'count', 'totalCents'])),
    }),
  };
}

export function invoiceDetailForDispatch(value: unknown) {
  const d = object(value);
  return {
    invoice: cells(d.invoice, ['id', 'invoiceNumber', 'displayNumber', 'orderId', 'customerId', 'contactId', 'status', 'displayStatus', 'currency', 'issueDate', 'dueDate', 'subtotalCents', 'taxCents', 'totalCents', 'displayPaid', 'displayPaidCents', 'displayRemaining', 'displayRemainingCents', 'amountPaid', 'balanceDue', 'isHistorical', 'accountingSource', 'isImportedFromQuickBooks', 'sendStatus']),
    billingParty: d.billingParty ? cells(d.billingParty, ['kind', 'id', 'name', 'email']) : null,
    lineItems: rows(d.lineItems).map(line => cells(line, ['id', 'productName', 'description', 'quantity', 'unitPrice', 'lineTotal', 'unitPriceCents', 'totalCents'])),
    importedQuickBooksLineItems: rows(d.importedQuickBooksLineItems).map(line => cells(line, ['lineNum', 'description', 'quantity', 'unitPrice', 'amount', 'suggestedProductName'])),
    payments: rows(d.payments).map(payment => cells(payment, ['id', 'method', 'provider', 'status', 'amount', 'amountCents', 'currency', 'paidAt', 'appliedAt', 'createdAt', 'syncStatus'])),
  };
}

export function invoiceQueueForDispatch(value: unknown) {
  const page = object(value);
  return {
    pagination: cells(page.pagination, ['page', 'pageSize', 'totalCount', 'totalPages']),
    counts: cells(page.counts, ['active', 'failed', 'needsReview']),
    items: rows(page.items).map(raw => {
      const job = object(raw), meta = object(job.metadata);
      const portal = meta.kind === 'customer_portal';
      const statusEmail = job.deliveryType === 'order_status' && !portal;
      const lastReview = object(rows(object(meta.statusDeliveryReview).entries).at(-1));
      const outcome = ['confirmed_sent', 'confirmed_not_sent', 'unresolved'].find(o => o === lastReview.outcome);
      return {
        ...cells(job, ['id', 'invoiceId', 'deliveryType', 'invoiceNumber', 'legacyInvoiceNumber', 'customerName', 'statusOrderId', 'status', 'attemptCount', 'maxAttempts', 'queuedAt', 'sendAfter', 'availableAt', 'claimedAt']),
        ...(portal ? { recipientEmail: null, recipientLabel: 'Customer portal' } : cells(job, ['recipientEmail'])),
        ...(job.deliveryType === 'order_status' && cells(meta, ['orderNumber', 'statusLabel'])),
        ...(outcome && { reviewOutcome: outcome }),
        ...cells(object(meta.supersession), ['replacementJobId']),
        actions: {
          cancel: canCancelEmailQueueJob(String(job.status), meta.queueStage),
          reviewStatusEmail: statusEmail && (job.status === 'needs_review' || !!outcome),
          reviewInvoiceEmail: !statusEmail && job.status === 'needs_review' && !!job.invoiceId && job.deliveryType !== 'customer_statement',
          openInvoice: !!job.invoiceId,
        },
      };
    }),
  };
}
