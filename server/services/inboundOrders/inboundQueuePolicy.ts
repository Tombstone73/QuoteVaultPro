import { sql } from "drizzle-orm";
import { inboundOrderRecords as record } from "@shared/schema";
import type { InboundPendingPurchaseOrder, InboundQueueBucket } from "@shared/inboundAccountability";

/** A merged source's later evidence must retain the parent's actual job context.
 * This is a read projection, never another Order or a resolution of that source. */
export function inboundParentOrderIdSql() {
  // Drizzle strips Column qualifiers from a single-table SELECT projection,
  // including nested SQL fragments. Explicit identifiers keep correlated
  // subqueries bound to the outer record and retain their tenant predicates.
  return sql<string | null>`(select "inbound_parent_order"."id"
    from "inbound_order_records" as "inbound_parent" inner join "orders" as "inbound_parent_order"
    on "inbound_parent_order"."id" = coalesce("inbound_parent"."created_order_id", nullif("inbound_parent"."normalized_payload_json"->>'attachedOrderId', ''))
    and "inbound_parent_order"."organization_id" = "inbound_order_records"."organization_id"
    where "inbound_parent"."organization_id" = "inbound_order_records"."organization_id"
      and "inbound_parent"."id" = "inbound_order_records"."normalized_payload_json"->>'combinedParentRecordId' limit 1)`;
}

/** One projection shared by list filters and summary counts. Keep in agreement
 * with shared/inboundAccountability (also exercised against the generated SQL). */
export function inboundQueueBucketSql() {
  return sql<InboundQueueBucket>`case
    when ${inboundNewEvidenceSql()} then 'needs_review'
    when ${record.reviewOutcome} = 'deleted' then 'deleted'
    when (${record.status} = 'ignored' and coalesce(${record.reviewOutcome}, '') <> 'attached_to_order') or ${record.reviewOutcome} = 'ignored' then 'ignored'
    when ${record.status} = 'terminal' or ${record.reviewOutcome} = 'rejected' then 'rejected'
    when ${hasPendingPurchaseOrdersSql()} or (${inboundAttachmentWorkSql()}) then 'needs_review'
    when exists (select 1 ${purchaseOrderReviewLinkSql()}) then 'converted'
    when exists (select 1 from "orders" as "inbound_linked_order"
      where "inbound_linked_order"."organization_id" = "inbound_order_records"."organization_id"
      and "inbound_linked_order"."id" = coalesce("inbound_order_records"."created_order_id", nullif("inbound_order_records"."normalized_payload_json"->>'attachedOrderId', ''))) then 'converted'
    when ${record.createdQuoteId} is not null or ${record.status} = 'waiting_on_customer' then 'waiting'
    when ${record.status} = 'ready' then 'ready'
    else 'needs_review' end`;
}

/** Canonical Order number, tenant-scoped and independent of Gmail acknowledgement. */
export function inboundLinkedOrderNumberSql() {
  return sql<string | null>`(select "inbound_number_order"."order_number" from "orders" as "inbound_number_order"
    where "inbound_number_order"."organization_id" = "inbound_order_records"."organization_id"
      and "inbound_number_order"."id" = coalesce("inbound_order_records"."created_order_id", nullif("inbound_order_records"."normalized_payload_json"->>'attachedOrderId', ''), ${inboundParentOrderIdSql()}) limit 1)`;
}


function sourceFilesSql() {
  return sql`from inbound_order_files as source_file
    where source_file.organization_id = inbound_order_records.organization_id
      and source_file.inbound_record_id = inbound_order_records.id
      and inbound_order_records.source_type = 'email'
      and inbound_order_records.purchase_order_email_id is null`;
}

function purchaseOrderReviewsSql() {
  return sql`from inbound_order_records as po_review
    where po_review.organization_id = inbound_order_records.organization_id
      and po_review.purchase_order_email_id = inbound_order_records.id`;
}

function purchaseOrderReviewLinkSql() {
  return sql`from inbound_order_records as po_review
    join orders as po_order on po_order.organization_id = po_review.organization_id
      and po_order.id = case
        when po_review.normalized_payload_json->>'purchaseOrderReviewPurpose' = 'revision'
          and po_review.review_outcome = 'attached_to_order'
          then nullif(po_review.normalized_payload_json->>'attachedOrderId', '')
        when coalesce(po_review.normalized_payload_json->>'purchaseOrderReviewPurpose', 'order') = 'order'
          then po_review.created_order_id
      end
    where po_review.organization_id = inbound_order_records.organization_id
      and po_review.purchase_order_email_id = inbound_order_records.id`;
}

function classifiedPurchaseOrderSql() {
  return sql`case source_file.metadata_json#>>'{attachmentClassification,classification}'
    when 'PO' then true
    when 'REFERENCE' then false
    when 'ARTWORK' then false
    when 'IGNORE_INLINE' then false
    when 'OTHER' then false
    else source_file.role = 'po' end`;
}

export function inboundClassifiedPurchaseOrderCountSql() {
  return sql<number>`(select count(*)::int ${sourceFilesSql()} and ${classifiedPurchaseOrderSql()})`;
}

function pendingPurchaseOrdersSql() {
  return sql`${sourceFilesSql()}
    and (${classifiedPurchaseOrderSql()} or exists (select 1 ${purchaseOrderReviewsSql()}
      and po_review.purchase_order_source_file_id = source_file.id
      and po_review.normalized_payload_json->>'purchaseOrderReviewPurpose' = 'revision'))
    and not exists (select 1 ${purchaseOrderReviewLinkSql()}
      and po_review.purchase_order_source_file_id = source_file.id
      and nullif(po_review.normalized_payload_json->>'unresolvedEvidenceFingerprint', '') is null
      and (po_review.created_order_id is null or not exists (
        select 1 from inbound_order_records as conflicting_review
        where conflicting_review.organization_id = po_review.organization_id
          and conflicting_review.purchase_order_email_id = po_review.purchase_order_email_id
          and conflicting_review.purchase_order_source_file_id <> po_review.purchase_order_source_file_id
          and conflicting_review.created_order_id = po_review.created_order_id
      )))
    and not exists (select 1 from order_attachments as original_attachment
      join orders as direct_order on direct_order.id = original_attachment.order_id
        and direct_order.organization_id = inbound_order_records.organization_id
      where original_attachment.id = source_file.created_order_attachment_id
        and original_attachment.file_record_id = source_file.file_record_id
        and original_attachment.role = 'customer_po'
        and direct_order.id = inbound_order_records.created_order_id)`;
}

export function inboundPendingPurchaseOrdersSql() {
  return sql<InboundPendingPurchaseOrder[]>`coalesce((select jsonb_agg(jsonb_build_object(
      'sourceFileId', source_file.id, 'filename', source_file.source_filename,
      'reviewId', (select po_review.id ${purchaseOrderReviewsSql()}
        and po_review.purchase_order_source_file_id = source_file.id limit 1),
      'purpose', case when exists (select 1 ${purchaseOrderReviewsSql()}
        and po_review.purchase_order_source_file_id = source_file.id
        and po_review.normalized_payload_json->>'purchaseOrderReviewPurpose' = 'revision') then 'revision' else 'order' end,
      'canOpen', source_file.file_record_id is not null and source_file.status in ('available', 'linked')
        and coalesce(source_file.metadata_json->>'attachmentState', '') not in ('blocked_file_type','scan_pending','quarantined','pending_trust')
        and coalesce(source_file.source_filename, '') ~* '\\.(pdf|docx|txt|csv)$'
    ) order by source_file.created_at, source_file.id) ${pendingPurchaseOrdersSql()}), '[]'::jsonb)`;
}

function hasPendingPurchaseOrdersSql() {
  return sql`exists (select 1 ${pendingPurchaseOrdersSql()})`;
}

export function inboundDocumentOrderCountSql() {
  return sql<number>`(select count(*)::int from (
    select po_order.id ${purchaseOrderReviewLinkSql()}
    union
    select direct_order.id from orders as direct_order
      where direct_order.organization_id = inbound_order_records.organization_id
        and direct_order.id = coalesce(inbound_order_records.created_order_id,
          nullif(inbound_order_records.normalized_payload_json->>'attachedOrderId', ''))
  ) as linked_orders)`;
}

export function inboundAttachmentWorkSql() {
  return sql<boolean>`coalesce(${record.normalizedPayloadJson}->>'importIncomplete' = 'true', false)
    or exists (select 1 ${sourceFilesSql()}
      and (source_file.status in ('quarantined', 'rejected')
        or ((source_file.file_record_id is null or source_file.status not in ('available','linked'))
          and coalesce(source_file.metadata_json#>>'{attachmentClassification,classification}', '') <> 'IGNORE_INLINE'
          and not (coalesce(source_file.metadata_json#>>'{attachmentClassification,source}', '') = 'manual_override'
            and source_file.metadata_json#>>'{attachmentClassification,classification}' = 'OTHER')))
      and not (source_file.status = 'quarantined'
        and coalesce(source_file.metadata_json#>>'{inboundArchiveResolution,contentsReviewed}', '') = 'true'))`;
}

function unresolvedEvidenceSql() {
  return sql`(nullif(${record.normalizedPayloadJson}->>'unresolvedEvidenceFingerprint', '') is not null
    or (nullif(${record.normalizedPayloadJson}#>>'{evidenceResolution,fingerprint}', '') is not null
      and nullif(${record.normalizedPayloadJson}->>'evidenceFingerprint', '') is not null
      and ${record.normalizedPayloadJson}#>>'{evidenceResolution,fingerprint}' <> ${record.normalizedPayloadJson}->>'evidenceFingerprint'))`;
}

/** Earlier imports can flag their initial attachment collection as new evidence.
 * The audit must place that exact evidence before the first document review.
 * An unknown or later evidence version still requires staff review. */
export function inboundNewEvidenceSql() {
  return sql<boolean>`${unresolvedEvidenceSql()} and not (
    nullif(${record.normalizedPayloadJson}#>>'{evidenceResolution,fingerprint}', '') is null
    and exists (select 1 from inbound_order_events as evidence_event
      where evidence_event.organization_id = inbound_order_records.organization_id
        and evidence_event.inbound_record_id = inbound_order_records.id
        and evidence_event.event_type = 'evidence.reopened'
        and evidence_event.metadata_json->>'evidenceFingerprint' = inbound_order_records.normalized_payload_json->>'evidenceFingerprint'
        and evidence_event.created_at <= (select min(po_review.created_at) ${purchaseOrderReviewsSql()})))`;
}

export function inboundPendingQueueSql() {
  return sql`${inboundQueueBucketSql()} in ('needs_review', 'waiting', 'ready')`;
}

/** Historical draft warnings belong to the email-level draft. Once staff
 * process documents independently, attention follows the open work instead. */
export function inboundQueueHasIssueSql() {
  return sql`${inboundPendingQueueSql()} and (
    ${hasPendingPurchaseOrdersSql()} or ${inboundNewEvidenceSql()} or (${inboundAttachmentWorkSql()})
    or (not exists (select 1 ${purchaseOrderReviewsSql()})
      and exists (select 1 from inbound_order_warnings as warning
        where warning.organization_id = inbound_order_records.organization_id
          and warning.inbound_record_id = inbound_order_records.id and warning.status = 'open')))`;
}

export function inboundQueueProjection() {
  return {
    accountabilityBucket: inboundQueueBucketSql(),
    linkedParentOrderId: inboundParentOrderIdSql(),
    linkedOrderNumber: inboundLinkedOrderNumberSql(),
    pendingPurchaseOrders: inboundPendingPurchaseOrdersSql(),
    classifiedPurchaseOrderCount: inboundClassifiedPurchaseOrderCountSql(),
    documentOrderCount: inboundDocumentOrderCountSql(),
    hasUnresolvedAttachments: sql<boolean>`(${inboundAttachmentWorkSql()})`,
    hasNewEvidence: inboundNewEvidenceSql(),
  };
}
