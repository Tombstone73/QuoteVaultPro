import { and, eq, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { invoices, payments } from '@shared/schema';
import { db } from '../db';
import { approvedImportedArCondition } from '../lib/historicalArAuthoritySql';

export const previousGroupedPaymentError = 'This customer payment needs whole-tender accounting review before QuickBooks synchronization.';

const tenderInvoice = alias(invoices, 'ti');

/** Local gates shared by queue reads, explicit enqueue, and transmission. Provider
 * invoice and Payment readback still verify the authoritative accounting state. */
export function quickBooksTenderBlockingReason(batchId: SQL, organizationId: SQL) {
  return sql<string | null>`case when ${batchId} is null then null else coalesce((
    select case
      when tender_batch.provider <> 'manual' or tender_batch.stripe_payment_intent_id is not null or tender_batch.stripe_account_id is not null
        then 'This payment provider requires separate accounting reconciliation.'
      when tender_batch.status <> 'succeeded' or tender_batch.amount_cents <= 0 or a.amount <> tender_batch.amount_cents or a.invalid <> 0
        or a.allocation_count = 0 then 'The original tender and its allocations require accounting review.'
      when a.external_ids > 1 or (a.linked_count > 0 and a.linked_count < a.allocation_count and not coalesce(a.has_tender_evidence, false))
        or (a.has_synced_without_id and not coalesce(a.has_tender_evidence, false))
        then 'Prior QuickBooks allocations require accounting review before retrying this tender.'
      when a.has_legacy_reference and a.linked_count < a.allocation_count
        then 'A previous per-invoice QuickBooks reference requires accounting review.'
      when a.unknown_failure and a.linked_count = 0 and not coalesce(a.has_tender_evidence, false)
        then 'A previous QuickBooks submission has an uncertain outcome. Accounting review required.'
      when a.closed_invoice then 'A void, canceled, or draft invoice requires accounting review.'
      when a.owner_review then 'Billing ownership mismatch. Accounting reconciliation required.'
      when a.needs_approval then 'Awaiting accounting approval on every tender invoice.'
      when a.missing_mapping then 'Waiting for every tender invoice to synchronize.'
      when a.invoice_ids <> a.allocation_count or a.mapped_ids <> a.allocation_count
        then 'Conflicting QuickBooks invoice mappings require accounting review.'
      when nullif(btrim(c.external_accounting_id), '') is null then 'Verify the existing QuickBooks customer mapping.'
      when exists (select 1 from customers other_customer where other_customer.organization_id = tender_batch.organization_id
        and other_customer.id <> c.id and btrim(other_customer.external_accounting_id) = btrim(c.external_accounting_id))
        then 'Multiple customers share this QuickBooks mapping. Accounting review required.'
      when q.company_count <> 1 then 'Verify the connected QuickBooks company.'
      when a.import_mapping_conflict or a.invoice_mapping_conflict
        then 'A QuickBooks company, customer, or invoice mapping requires accounting review.'
      else '' end
    from customer_payment_batches tender_batch
    left join customers c on c.id = tender_batch.customer_id and c.organization_id = tender_batch.organization_id
    cross join lateral (
      select min(company_id) as company_id, count(distinct nullif(btrim(company_id), '')) as company_count
      from oauth_connections where provider = 'quickbooks' and organization_id = tender_batch.organization_id
    ) q
    cross join lateral (
      select count(*) as allocation_count, coalesce(sum(tp.amount_cents), 0) as amount,
        count(*) filter (where tp.organization_id <> tender_batch.organization_id or ti.id is null
          or ti.customer_id is distinct from tender_batch.customer_id or tp.currency <> tender_batch.currency or ti.currency <> tender_batch.currency
          or tp.provider <> 'manual' or tp.status <> 'succeeded' or tp.amount_cents <= 0 or tp.amount * 100 <> tp.amount_cents
          or tp.method <> tender_batch.method or tp.customer_account_credit_application_id is not null or tp.stripe_payment_intent_id is not null
          or tp.eps_ptk is not null or tp.canceled_at is not null or tp.refunded_at is not null
          or tp.provider_idempotency_key is distinct from concat('customer-batch:', tender_batch.id, ':invoice:', tp.invoice_id)) as invalid,
        count(distinct tp.invoice_id) as invoice_ids, count(distinct nullif(btrim(ti.qb_invoice_id), '')) as mapped_ids,
        count(distinct nullif(btrim(tp.external_accounting_id), '')) as external_ids,
        count(nullif(btrim(tp.external_accounting_id), '')) as linked_count,
        bool_or(tp.sync_status = 'synced' and nullif(btrim(tp.external_accounting_id), '') is null) as has_synced_without_id,
        bool_or(tp.metadata ? 'quickBooksTenderSubmission' or tp.quickbooks_payment_reference like 'PH-%') as has_tender_evidence,
        bool_or(tp.quickbooks_payment_reference is not null and tp.quickbooks_payment_reference not like 'PH-%') as has_legacy_reference,
        bool_or(tp.sync_status in ('failed','error') and tp.sync_error is distinct from ${previousGroupedPaymentError}
          and not coalesce(tp.metadata->>'quickBooksReceivableTender' = 'true', false)
          and not coalesce(tp.metadata->>'quickBooksBatchQueued' = 'true', false)
          and not coalesce(tp.metadata->>'quickBooksTenderSyncChecked' = 'true', false)) as unknown_failure,
        bool_or(lower(btrim(ti.status)) in ('void','voided','canceled','cancelled','draft')) as closed_invoice,
        bool_or((not flags.imported and ti.order_id is not null and (tor.id is null
          or (tor.customer_id is not null and tor.customer_id is distinct from ti.customer_id))) or exists (
          select 1 from audit_logs ov where ov.organization_id = tender_batch.organization_id and ov.entity_type = 'invoice'
            and ov.entity_id = ti.id and ov.action_type = 'invoice_billing_ownership_override'
            and not exists (select 1 from audit_logs rv where rv.organization_id = ov.organization_id and rv.entity_type = 'invoice'
              and rv.entity_id = ov.entity_id and rv.action_type = 'invoice_billing_ownership_reconciled' and rv.new_values->>'overrideId' = ov.id)
        )) as owner_review,
        bool_or(nullif(btrim(ti.qb_invoice_id), '') is null) as missing_mapping,
        bool_or(nullif(btrim(ti.external_accounting_id), '') is not null and btrim(ti.external_accounting_id) <> btrim(ti.qb_invoice_id)) as invoice_mapping_conflict,
        bool_or(not coalesce(case when flags.imported then
          (${approvedImportedArCondition(tenderInvoice)} and lower(btrim(ti.import_source)) = 'quickbooks'
            and coalesce(ti.is_historical, false) = false)
          else ti.accounting_approved_at is not null and ti.accounting_approval_revoked_at is null
            and ti.accounting_approved_version = ti.invoice_version end, false)) as needs_approval,
        bool_or(flags.imported and (ti.historical_ar_approval_evidence->>'sourceCompanyId' is distinct from q.company_id
          or ti.historical_ar_approval_evidence->>'sourceCustomerId' is distinct from btrim(c.external_accounting_id)
          or ti.historical_ar_approval_evidence->>'sourceInvoiceId' is distinct from btrim(ti.qb_invoice_id))) as import_mapping_conflict
      from payments tp
      left join invoices ti on ti.id = tp.invoice_id and ti.organization_id = tender_batch.organization_id
      left join orders tor on tor.id = ti.order_id and tor.organization_id = tender_batch.organization_id
      cross join lateral (select (nullif(btrim(ti.import_source), '') is not null or ti.imported_at is not null
        or coalesce(ti.is_historical, false) or ti.historical_ar_state is not null) as imported) flags
      where tp.customer_payment_batch_id = tender_batch.id
    ) a
    where tender_batch.id = ${batchId} and tender_batch.organization_id = ${organizationId}
  ), 'The original customer tender is unavailable.') end`;
}

export async function readQuickBooksTenderBlockingReason(organizationId: string, paymentId: string, store: Pick<typeof db, 'select'> = db) {
  const [row] = await store.select({ reason: quickBooksTenderBlockingReason(sql`${payments.customerPaymentBatchId}`, sql`${payments.organizationId}`) })
    .from(payments).where(and(eq(payments.organizationId, organizationId), eq(payments.id, paymentId))).limit(1);
  return row?.reason || null;
}
