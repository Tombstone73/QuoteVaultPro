import { and, eq, sql, type SQLWrapper } from 'drizzle-orm';
import { invoices, payments } from '@shared/schema';
import { db } from '../db';
import { approvedImportedArCondition, importedHistoricalInvoiceCondition } from '../lib/historicalArAuthoritySql';

export const unverifiedQuickBooksPaymentMapping = 'This payment is marked synchronized without a QuickBooks ID. Verify the existing payment before retrying.';

export const retiredGroupedPaymentErrors = [
  'Grouped customer payment is held for accounting review; grouped QuickBooks payment sync is not yet enabled.',
  'This customer payment needs whole-tender accounting review before QuickBooks synchronization.',
  'This customer payment requires whole-tender accounting review.',
  'Waiting for every tender invoice to synchronize.',
  'Awaiting accounting approval on every tender invoice.',
];

type PaymentColumns = 'status' | 'canceledAt' | 'refundedAt' | 'amountCents' | 'amount' | 'customerAccountCreditApplicationId'
  | 'customerPaymentBatchId' | 'provider' | 'stripePaymentIntentId' | 'epsPtk' | 'organizationId' | 'currency';
type InvoiceColumns = Parameters<typeof approvedImportedArCondition>[0] & {
  [K in 'currency' | 'status' | 'importSource' | 'importedAt' | 'isHistorical' | 'accountingApprovedAt'
    | 'accountingApprovalRevokedAt' | 'accountingApprovedVersion' | 'invoiceVersion' | 'qbSyncStatus'
    | 'lastQbSyncedVersion']: SQLWrapper;
};
export function quickBooksPaymentBlockingReason(p: Record<PaymentColumns, SQLWrapper>, i: InvoiceColumns) {
  return sql<string | null>`case
    when lower(${p.status}) not in ('succeeded', 'captured') or ${p.canceledAt} is not null or ${p.refundedAt} is not null
      or ${p.amountCents} <= 0 or ${p.amount} * 100 <> ${p.amountCents}
      then 'Only valid, captured or succeeded payments can sync.'
    when ${p.customerAccountCreditApplicationId} is not null then 'Account credit requires separate accounting reconciliation.'
    when ${p.customerPaymentBatchId} is not null and (${p.provider} <> 'manual' or ${p.stripePaymentIntentId} is not null
      or ${p.epsPtk} is not null or not exists (
        select 1 from customer_payment_batches b where b.id = ${p.customerPaymentBatchId} and b.organization_id = ${p.organizationId}
          and b.customer_id = ${i.customerId} and b.currency = ${p.currency} and b.status = 'succeeded'
          and b.provider = 'manual' and b.stripe_payment_intent_id is null and b.stripe_account_id is null
      )) then 'Payment provider or receipt ownership requires accounting reconciliation.'
    when ${i.currency} is distinct from ${p.currency} then 'Invoice and payment currencies do not match.'
    when lower(${i.status}) in ('void','voided','canceled','cancelled','draft') then 'This invoice is not eligible for payment synchronization.'
    when ${importedHistoricalInvoiceCondition(i)} and not coalesce((${approvedImportedArCondition(i)}
      and lower(btrim(${i.importSource})) = 'quickbooks' and not coalesce(${i.isHistorical}, false)), false)
      then 'Imported invoice payments require verified QuickBooks Active A/R approval.'
    when not ${importedHistoricalInvoiceCondition(i)} and not coalesce((
      ${i.accountingApprovalRevokedAt} is null and (
        (${i.accountingApprovedAt} is not null and ${i.accountingApprovedVersion} = ${i.invoiceVersion})
        or (${i.accountingApprovedAt} is null and lower(${i.qbSyncStatus}) = 'synced'
          and ${i.lastQbSyncedVersion} = ${i.invoiceVersion} and nullif(btrim(${i.qbInvoiceId}), '') is not null)
      )), false)
      then 'Awaiting accounting approval.'
    when nullif(btrim(${i.qbInvoiceId}), '') is null then 'Invoice must sync first.'
    else null end`;
}

export async function readQuickBooksPaymentBlockingReason(organizationId: string, paymentId: string, store: Pick<typeof db, 'select'> = db) {
  const [row] = await store.select({ reason: quickBooksPaymentBlockingReason(payments, invoices) })
    .from(payments).innerJoin(invoices, and(eq(invoices.id, payments.invoiceId), eq(invoices.organizationId, payments.organizationId)))
    .where(and(eq(payments.organizationId, organizationId), eq(payments.id, paymentId))).limit(1);
  return row?.reason ?? null;
}
