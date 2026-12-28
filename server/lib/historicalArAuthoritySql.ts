import { sql, type SQLWrapper } from 'drizzle-orm';
import { invoices, payments } from '@shared/schema';

/** Mirrors the shared authority resolver in database-side balance filters. */
type ApprovalColumns = 'historicalArState' | 'historicalArSourceBalanceCents' | 'historicalArApprovedAt'
  | 'historicalArApprovedByUserId' | 'historicalArApprovalEvidence' | 'customerId' | 'externalAccountingId' | 'qbInvoiceId' | 'totalCents';

export function approvedImportedArCondition(invoices: Record<ApprovalColumns, SQLWrapper>) {
  return sql`(
  ${invoices.historicalArState} = 'historical_open_ar_reconciled'
  and ${invoices.historicalArSourceBalanceCents} > 0
  and ${invoices.historicalArApprovedAt} is not null
  and ${invoices.historicalArApprovedByUserId} is not null
  and ${invoices.historicalArApprovalEvidence} is not null
  and jsonb_typeof(${invoices.historicalArApprovalEvidence}) = 'object'
  and ${invoices.historicalArApprovalEvidence} ?& array['sourceInvoiceId','customerId','sourceStatus','sourceDate','paymentEvidence','originalCents','remainingCents']
  and ${invoices.historicalArApprovalEvidence} ->> 'sourceInvoiceId' <> ''
  and ${invoices.historicalArApprovalEvidence} ->> 'customerId' <> ''
  and ${invoices.historicalArApprovalEvidence} ->> 'sourceStatus' <> ''
  and ${invoices.historicalArApprovalEvidence} ->> 'sourceDate' <> ''
  and ${invoices.historicalArApprovalEvidence} ->> 'paymentEvidence' <> ''
  and ${invoices.historicalArApprovalEvidence} ->> 'customerId' = ${invoices.customerId}
  and ${invoices.historicalArApprovalEvidence} ->> 'sourceInvoiceId' = coalesce(${invoices.externalAccountingId}, ${invoices.qbInvoiceId})
  and case when jsonb_typeof(${invoices.historicalArApprovalEvidence} -> 'remainingCents') = 'number'
    then (${invoices.historicalArApprovalEvidence} ->> 'remainingCents')::numeric = ${invoices.historicalArSourceBalanceCents}
    else false end
  and case when jsonb_typeof(${invoices.historicalArApprovalEvidence} -> 'originalCents') = 'number'
    then (${invoices.historicalArApprovalEvidence} ->> 'originalCents')::numeric = ${invoices.totalCents}
      and (${invoices.historicalArApprovalEvidence} ->> 'originalCents')::numeric >= ${invoices.historicalArSourceBalanceCents}
      and mod((${invoices.historicalArApprovalEvidence} ->> 'originalCents')::numeric, 1) = 0
    else false end
)`;
}

export const approvedImportedArSql = approvedImportedArCondition(invoices);

export function importedHistoricalInvoiceCondition(invoices: Record<'importSource' | 'importedAt' | 'isHistorical' | 'historicalArState', SQLWrapper>) {
  return sql`(
  nullif(trim(coalesce(${invoices.importSource}, '')), '') is not null
  or ${invoices.importedAt} is not null
  or coalesce(${invoices.isHistorical}, false)
  or ${invoices.historicalArState} is not null
)`;
}

export const importedHistoricalInvoiceSql = importedHistoricalInvoiceCondition(invoices);

/** Approved cutover principal less post-cutover ledger settlements. */
export const importedArRemainingCentsSql = sql`case
  when ${approvedImportedArSql} and lower(btrim(${invoices.status})) not in ('void','voided','canceled','cancelled')
  then greatest(0, ${invoices.historicalArSourceBalanceCents} - greatest(0, coalesce((
    select sum(case when lower(btrim(${payments.status})) = 'refunded' then -greatest(0, ${payments.amountCents})::bigint
      else greatest(0, ${payments.amountCents})::bigint end)
    from ${payments}
    where ${payments.organizationId} = ${invoices.organizationId} and ${payments.invoiceId} = ${invoices.id}
      and lower(btrim(${payments.status})) in ('succeeded','captured','refunded')
      and not exists (select 1 from jsonb_array_elements(case
        when jsonb_typeof(${invoices.historicalArApprovalEvidence}->'linkedTransactions') = 'array'
        then ${invoices.historicalArApprovalEvidence}->'linkedTransactions' else '[]'::jsonb end) as link
        where link->>'type' = 'Payment' and link->>'id' = ${payments.externalAccountingId})
  ), 0))) else 0 end`;
