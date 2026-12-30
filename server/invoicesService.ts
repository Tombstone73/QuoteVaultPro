import { resolveInvoicePaymentTerms } from '../shared/invoicePaymentTerms';
import { lockInvoicePaymentContext, retireInvoicePaymentSessions } from './services/invoicePaymentSession.service';
import { db } from './db';
import { auditLogs, customerAccountCreditApplications, customerAccountCredits, customerContacts, customers, invoices, invoiceEmailLogs, invoiceLineItems, organizations, payments, orders, orderLineItems, stripeRefundRequests } from '../shared/schema';
import { asc, count, desc, eq, and, getTableColumns, ilike, inArray, isNull, notInArray, or, sql, ne } from 'drizzle-orm';
import type { CustomerInvoiceFilter, CustomerInvoiceFilteredTotals, CustomerInvoicePaymentSelection, CustomerInvoiceReceivable } from '@shared/customerInvoiceReceivables';
import type { InvoiceAccountingPaymentInput } from '@shared/invoiceAccountingDisplay';
import { customerReceivableDaysOverdue, customerReceivableDueDate, matchesCustomerInvoiceFilter, projectCustomerExposureInvoice } from './lib/customerInvoiceReceivables';
import { inspectCustomerPaymentInvoice } from './lib/customerPaymentInvoiceEligibility';
import { addBusinessCalendarDays } from './lib/orderDueDate';
import { InsertInvoice, InsertInvoiceEmailLog, InsertInvoiceLineItem, InsertPayment, type Invoice } from '../shared/schema';
import { getInvoiceFinancialLifecycleStatus } from '../shared/rollups/invoicePaymentRollup';
import { normalizeInvoiceAccountingDisplay } from '../shared/invoiceAccountingDisplay';
import { approvedImportedArSql, importedArRemainingCentsSql, importedHistoricalInvoiceSql } from './lib/historicalArAuthoritySql';
import { formatSharedInvoiceNumber, normalizeDocumentNumberSearch, numericCoreFromSearch } from '../shared/documentNumbering';
import { importedInvoiceJobDescriptionSql, importedInvoiceLinesMatch, importedInvoiceReferenceSql, invoiceJobDescriptionSql, invoiceReferenceSql } from './lib/importedInvoiceDiscovery';
import {
  allocateDocumentNumber,
  isDocumentNumberUniqueViolation,
  toDocumentNumberConflictError,
} from './services/documentNumberingService';
import { resolveOrderLineItemInvoicePricing } from './lib/downstreamEffectivePricing';
import { assertBillableLinePrices } from './lib/commercialLinePriceValidation';
import { getBillableBundleRoots } from './services/lineItemBundles';
import { hydrateInvoiceLineItemsWithProductIdentity } from './services/invoiceLinePresentation.service';
import { ORDER_SHIPPING_INVOICE_MILESTONE, type BillingInvoiceMilestone, type InvoiceCreationSource } from '../shared/billingInvoicePolicy';
import { isCanceledOrder } from '../shared/operationalState';
import { scopedInvoiceLine, scopedOrderLine } from './lib/financialRepairTenantScope';
import { getInvoiceFinancialPaymentEligibility, isBlockedInvoiceStatus } from '../shared/paymentOrchestration';
import { normalizeInvoiceDashboardSummaryAggregates, type InvoiceDashboardSummary } from './lib/invoiceDashboardSummary';
import {
  resolveBillingCustomerForOrder,
  writeContactAccountingPromotionAudit,
} from './services/contactAccountingPromotionService';
import { accountingApprovalRevocationPatch, getInvoiceAccountingApprovalState } from './lib/invoiceAccountingApproval';
import { canonicalInvoiceCustomerId, getCanonicalInvoiceCustomerContext } from './services/invoiceCustomerProjection';
import { deriveInvoiceCustomerSendStatus, type InvoiceCustomerSendStatus } from '../shared/invoiceCustomerSendStatus';
import { hasAppliedInvoicePayment } from './lib/invoicePaymentEvidence';
import { orderDiscountInvoiceBlocker } from './services/orders/orderDiscountInvoicePolicy';
import { afterOperationalCommit, withOperationalEventScope } from './services/operationalDependencyEvents';
import { computeCollectibleInvoicePaymentRollup, importedReceivablePaymentBlockReason, isImportedHistoricalInvoice, resolveHistoricalArState } from '@shared/historicalArAuthority';
import { stageInvoiceEmailLog, stageInvoiceTransition } from './services/invoiceOperationalDependencies';

// Map payment terms to days offset
const TERM_OFFSETS: Record<string, number> = {
  due_on_receipt: 0,
  net_15: 15,
  net_30: 30,
  net_45: 45,
  custom: 0,
};

// 'sent_current'  = invoice was emailed and has not changed since
// 'sent_outdated' = invoice was emailed but has been edited/updated since last send
// 'not_sent'      = invoice has never been emailed as an original invoice send
//
// NOTE: reminder sends must NOT count toward this status — only type='invoice_send'
// rows in invoice_email_logs should be queried here.
export type { InvoiceCustomerSendStatus } from '../shared/invoiceCustomerSendStatus';
/** Email-only compatibility type. Customer-facing reads use InvoiceCustomerSendStatus. */
export type InvoiceEmailStatus = InvoiceCustomerSendStatus;

export const deriveInvoiceSendStatus = deriveInvoiceCustomerSendStatus;

/** @deprecated Email diagnostics retain this alias; customer send state should use deriveInvoiceSendStatus. */
export const deriveInvoiceEmailStatus = deriveInvoiceSendStatus;

export async function createInvoiceEmailLog(input: InsertInvoiceEmailLog): Promise<void> {
  await withOperationalEventScope(async () => {
    await db.insert(invoiceEmailLogs).values(input as any);
    stageInvoiceEmailLog({ organizationId: input.organizationId, invoiceId: input.invoiceId,
      type: String(input.type), status: String(input.status), origin: 'system' });
  }, { origin: 'system' });
}

export async function getInvoiceEmailStatus(invoiceId: string): Promise<{
  lastSentAt: Date | null;
  lastInvoiceEmailRecipient: string | null;
  emailStatus: InvoiceEmailStatus;
}> {
  const [invoice] = await db
    .select({ invoiceVersion: invoices.invoiceVersion, lastSentVersion: invoices.lastSentVersion })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);

  if (!invoice) {
    throw new Error('Invoice not found');
  }

  // Only count type='invoice_send' rows — reminder sends must not affect emailStatus.
  const [latestSent] = await db
    .select({
      lastSentAt: sql<Date>`MAX(${invoiceEmailLogs.sentAt})`,
    })
    .from(invoiceEmailLogs)
    .where(and(
      eq(invoiceEmailLogs.invoiceId, invoiceId),
      eq(invoiceEmailLogs.status, 'sent'),
      eq(invoiceEmailLogs.type, 'invoice_send'),
    ));

  const lastSentAt = latestSent?.lastSentAt ? new Date(latestSent.lastSentAt) : null;

  // Fetch recipient of the most recent successful invoice send
  let lastInvoiceEmailRecipient: string | null = null;
  if (lastSentAt) {
    const [recipientRow] = await db
      .select({ recipientEmail: invoiceEmailLogs.recipientEmail })
      .from(invoiceEmailLogs)
      .where(and(
        eq(invoiceEmailLogs.invoiceId, invoiceId),
        eq(invoiceEmailLogs.status, 'sent'),
        eq(invoiceEmailLogs.type, 'invoice_send'),
        sql`${invoiceEmailLogs.sentAt} = ${latestSent!.lastSentAt}`,
      ))
      .limit(1);
    lastInvoiceEmailRecipient = recipientRow?.recipientEmail ?? null;
  }

  return {
    lastSentAt,
    lastInvoiceEmailRecipient,
    emailStatus: deriveInvoiceEmailStatus({ ...invoice, lastSentAt }),
  };
}

export async function getInvoiceEmailStatuses(
  invoiceRows: Array<{ id: string; invoiceVersion?: number | null; lastSentVersion?: number | null }>,
  organizationId?: string,
): Promise<Map<string, { lastSentAt: Date | null; lastInvoiceEmailRecipient: string | null; emailStatus: InvoiceEmailStatus }>> {
  const result = new Map<string, { lastSentAt: Date | null; lastInvoiceEmailRecipient: string | null; emailStatus: InvoiceEmailStatus }>();
  if (invoiceRows.length === 0) {
    return result;
  }

  const invoiceIds = invoiceRows.map((row) => row.id);
  const conditions: any[] = [
    inArray(invoiceEmailLogs.invoiceId, invoiceIds),
    eq(invoiceEmailLogs.status, 'sent'),
    // Only count original invoice sends — reminder sends must not affect emailStatus.
    eq(invoiceEmailLogs.type, 'invoice_send'),
  ];
  if (organizationId) {
    conditions.push(eq(invoiceEmailLogs.organizationId, organizationId));
  }

  // Get the max sentAt per invoice (one row per invoice)
  const latestSentRows = await db
    .select({
      invoiceId: invoiceEmailLogs.invoiceId,
      lastSentAt: sql<Date>`MAX(${invoiceEmailLogs.sentAt})`,
    })
    .from(invoiceEmailLogs)
    .where(and(...conditions))
    .groupBy(invoiceEmailLogs.invoiceId);

  const lastSentByInvoiceId = new Map(
    latestSentRows.map((row) => [row.invoiceId, row.lastSentAt ? new Date(row.lastSentAt) : null]),
  );

  // Fetch the recipient for each invoice's most recent send in one query using DISTINCT ON
  const recipientRows = await db
    .select({
      invoiceId: invoiceEmailLogs.invoiceId,
      recipientEmail: invoiceEmailLogs.recipientEmail,
      sentAt: invoiceEmailLogs.sentAt,
    })
    .from(invoiceEmailLogs)
    .where(and(...conditions))
    .orderBy(sql`${invoiceEmailLogs.invoiceId}, ${invoiceEmailLogs.sentAt} DESC`);

  // Keep only the latest row per invoice (first encountered after sort by sentAt DESC)
  const recipientByInvoiceId = new Map<string, string>();
  for (const row of recipientRows) {
    if (!recipientByInvoiceId.has(row.invoiceId)) {
      recipientByInvoiceId.set(row.invoiceId, row.recipientEmail);
    }
  }

  for (const row of invoiceRows) {
    const lastSentAt = lastSentByInvoiceId.get(row.id) ?? null;
    const lastInvoiceEmailRecipient = recipientByInvoiceId.get(row.id) ?? null;
    result.set(row.id, {
      lastSentAt,
      lastInvoiceEmailRecipient,
      emailStatus: deriveInvoiceEmailStatus({ ...row, lastSentAt }),
    });
  }

  return result;
}

export type InvoiceCustomerSendTracking = {
  /** Durable aggregate checkpoint: manual, portal, or successful email delivery. */
  lastSentAt: Date | null;
  lastSentVia: 'email' | 'manual' | 'portal' | null;
  customerSendStatus: InvoiceCustomerSendStatus;
  /** Truthful email-channel evidence only; manual/portal marks deliberately leave this null. */
  lastInvoiceEmailRecipient: string | null;
  lastSuccessfulEmailAt: Date | null;
};

/**
 * Customer-send read model. The Invoice row is authoritative for current
 * writes; a successful original-email log is a legacy fallback for older rows
 * that predate the aggregate fields. Email queue state remains separate.
 */
export async function getInvoiceSendStatuses(
  invoiceRows: Array<{
    id: string;
    invoiceVersion?: number | null;
    lastSentVersion?: number | null;
    lastSentAt?: Date | string | null;
    lastSentVia?: string | null;
  }>,
  organizationId?: string,
): Promise<Map<string, InvoiceCustomerSendTracking>> {
  const result = new Map<string, InvoiceCustomerSendTracking>();
  if (invoiceRows.length === 0) return result;

  const emailStatuses = await getInvoiceEmailStatuses(invoiceRows, organizationId);
  for (const invoice of invoiceRows) {
    const persistedLastSentAt = invoice.lastSentAt ? new Date(invoice.lastSentAt) : null;
    const emailEvidence = emailStatuses.get(invoice.id);
    const lastSentAt = persistedLastSentAt ?? emailEvidence?.lastSentAt ?? null;
    const lastSentVia = persistedLastSentAt
      ? (invoice.lastSentVia === 'manual' || invoice.lastSentVia === 'portal' || invoice.lastSentVia === 'email' ? invoice.lastSentVia : null)
      : emailEvidence?.lastSentAt ? 'email' : null;
    result.set(invoice.id, {
      lastSentAt,
      lastSentVia,
      customerSendStatus: deriveInvoiceSendStatus({ ...invoice, lastSentAt }),
      lastInvoiceEmailRecipient: emailEvidence?.lastInvoiceEmailRecipient ?? null,
      lastSuccessfulEmailAt: emailEvidence?.lastSentAt ?? null,
    });
  }
  return result;
}

export async function getInvoiceSendStatus(invoiceId: string): Promise<InvoiceCustomerSendTracking> {
  const [invoice] = await db
    .select({
      id: invoices.id,
      invoiceVersion: invoices.invoiceVersion,
      lastSentVersion: invoices.lastSentVersion,
      lastSentAt: invoices.lastSentAt,
      lastSentVia: invoices.lastSentVia,
    })
    .from(invoices)
    .where(eq(invoices.id, invoiceId))
    .limit(1);
  if (!invoice) throw new Error('Invoice not found');
  return (await getInvoiceSendStatuses([invoice])).get(invoice.id)!;
}

export type InvoiceListSortBy =
  | 'invoiceNumber'
  | 'customer'
  | 'contact'
  | 'jobName'
  | 'jobOrder'
  | 'orderNumber'
  | 'purchaseOrderNumber'
  | 'issueDate'
  | 'dueDate'
  | 'lastSentAt'
  | 'approval'
  | 'jobStatus'
  | 'status'
  | 'total'
  | 'paid'
  | 'balance';

export type InvoiceListSortDir = 'asc' | 'desc';

export type InvoiceListColumnFilters = {
  accountingApproval?: 'approved' | 'not_approved' | 'needs_reapproval' | ('approved' | 'not_approved' | 'needs_reapproval')[];
  customer?: string;
  contact?: string;
  jobName?: string;
  purchaseOrderNumber?: string;
  orderNumber?: string;
  invoiceNumber?: string;
  issueDateFrom?: Date;
  issueDateToExclusive?: Date;
  dueDateFrom?: Date;
  dueDateToExclusive?: Date;
  /** Mirrors deriveInvoiceEmailStatus using successful original invoice sends only. */
  sendStatus?: 'never_sent' | 'sent' | 'updated_after_sent' | ('never_sent' | 'sent' | 'updated_after_sent')[];
  /** Legacy two-state filter retained for existing callers. */
  lastSent?: 'sent' | 'not_sent';
  totalMinCents?: number;
  totalMaxCents?: number;
  paidMinCents?: number;
  paidMaxCents?: number;
  balanceMinCents?: number;
  balanceMaxCents?: number;
  jobStatus?: string | string[];
  excludeCustomerId?: string;
  excludeCustomerIds?: string[];
};

export interface ListInvoicesForOrganizationOptions {
  organizationId: string;
  status?: string;
  /** Include the canonical QuickBooks historical-paid state in the working list.
   * An explicit `paid_historical` status always takes precedence. */
  includePaidHistorical?: boolean;
  /** Include voided invoice lifecycle records in the global working list. */
  includeCanceled?: boolean;
  /** A bounded allowlist used by analytical consumers. It is still combined
   * with the trusted organization predicate below. */
  statuses?: readonly string[];
  customerId?: string;
  customerInvoiceView?: { filter: CustomerInvoiceFilter; timezone: string; businessDate: string; selectionOnly?: boolean };
  customerIds?: string[];
  invoiceIds?: string[];
  orderId?: string;
  search?: string;
  /** Allowlisted, server-composed column predicates for the Invoice workspace. */
  columnFilters?: InvoiceListColumnFilters;
  /** Inclusive/exclusive window over the canonical posted-or-issued timestamp.
   * These values are server-created Dates, never a model-authored query. */
  issuedAtStart?: Date;
  issuedAtEndExclusive?: Date;
  sortBy?: string;
  sortDir?: string;
  /** Dashboard facts must use the same server-side working set as rows/counts. */
  includeSummary?: boolean;
  limit?: number;
  offset?: number;
}

export type EnrichedInvoiceListItem = Omit<Invoice, 'qbLineItemsSnapshot'> & {
  effectiveCustomerId: string | null;
  customerName: string | null;
  companyName: string | null;
  contactName: string | null;
  contactEmail: string | null;
  orderNumber: string | null;
  orderName: string | null;
  jobName: string | null;
  purchaseOrderNumber: string | null;
  orderState: string | null;
  orderStatus: string | null;
  orderStatusPillValue: string | null;
  orderFulfillmentStatus: string | null;
};

export type InvoiceListPage = {
  items: EnrichedInvoiceListItem[];
  page: number;
  pageSize: number;
  totalCount: number;
  totalValueCents: number;
  totalsByCurrency: Array<{ currency: string; count: number; totalCents: number }>;
  totalPages: number;
  summary?: InvoiceDashboardSummary;
  customerReceivables?: {
    totals: CustomerInvoiceFilteredTotals[];
    rows: Record<string, CustomerInvoiceReceivable>;
    selection?: CustomerInvoicePaymentSelection[];
  };
};

export type { InvoiceDashboardSummary } from './lib/invoiceDashboardSummary';

export function normalizeInvoiceListSortBy(sortBy: unknown): InvoiceListSortBy {
  const raw = String(sortBy || '').trim();
  switch (raw) {
    case 'invoiceNumber':
    case 'customer':
    case 'contact':
    case 'jobName':
    case 'jobOrder':
    case 'orderNumber':
    case 'poNumber':
    case 'purchaseOrderNumber':
    case 'issueDate':
    case 'dueDate':
    case 'lastSentAt':
    case 'approval':
    case 'jobStatus':
    case 'status':
    case 'total':
    case 'paid':
    case 'balance':
      return raw === 'poNumber' ? 'purchaseOrderNumber' : raw;
    default:
      return 'issueDate';
  }
}

export function normalizeInvoiceListSortDir(sortDir: unknown): InvoiceListSortDir {
  return String(sortDir || '').trim().toLowerCase() === 'asc' ? 'asc' : 'desc';
}

/** Database equivalent of the shared invoice accounting display's remaining-balance rule. */
function canonicalInvoiceRemainingCentsExpression(organizationId: string) {
  // These are correlated per-invoice aggregates, deliberately avoiding a raw
  // payment join that would multiply invoice rows in a count or sum.
  const paymentNetCents = sql`coalesce((
    select sum(case
      when lower(${payments.status}) in ('succeeded', 'captured') then ${payments.amountCents}
      when lower(${payments.status}) = 'refunded' then -${payments.amountCents}
      else 0
    end)
    from ${payments}
    where ${payments.invoiceId} = ${invoices.id}
      and ${payments.organizationId} = ${organizationId}
  ), 0)`;
  return sql`case
    when ${importedHistoricalInvoiceSql} then ${importedArRemainingCentsSql}
    else greatest(0, coalesce(${invoices.totalCents}, 0) - greatest(0, ${paymentNetCents}))
  end`;
}

/**
 * Database equivalent of `displayStatus === 'Unpaid'` from
 * normalizeInvoiceAccountingDisplay(). This deliberately filters by the
 * canonical accounting projection rather than the raw workflow status.
 */
function canonicalInvoiceUnpaidDisplayExpression(organizationId: string) {
  const remainingCents = canonicalInvoiceRemainingCentsExpression(organizationId);
  const totalCents = sql`greatest(0, coalesce(${invoices.totalCents}, 0))`;
  const isQuickBooks = importedHistoricalInvoiceSql;
  const isVoided = sql`lower(coalesce(${invoices.status}, '')) in ('void', 'voided')`;

  // Native invoices are Unpaid precisely when their settlement rollup has no
  // paid amount (remaining equals the non-negative total). Imported invoices
  // use the QuickBooks balance snapshot and only display Unpaid when they are
  // non-historical, still have a balance, and have no paid portion.
  return sql`not (${isVoided}) and (
    (not (${isQuickBooks}) and ${remainingCents} >= ${totalCents})
    or (${isQuickBooks} and ${approvedImportedArSql} and ${remainingCents} > 0
      and greatest(0, ${totalCents} - ${remainingCents}) <= 0)
  )`;
}

/** Keep Invoice-list display, sorting, and exact filtering on one precedence
 * model. A terminal fulfillment/state must never be reclassified by a stale
 * raw status-pill value. */
function canonicalDisplayedJobStatusExpression() {
  return sql`case
    when ${invoices.orderId} is null then 'no linked order'
    when lower(coalesce(${orders.state}, '')) = 'canceled' then 'cancelled'
    when lower(coalesce(${orders.state}, '')) = 'closed' then 'closed'
    when lower(coalesce(${orders.fulfillmentStatus}, '')) in ('shipped', 'delivered') then 'fulfillment complete'
    when lower(coalesce(${orders.state}, '')) = 'production_complete' then 'production complete'
    else lower(coalesce(${orders.statusPillValue}, ${orders.status}, ${orders.state}, 'open'))
  end`;
}

function invoiceListSortExpression(sortBy: InvoiceListSortBy, organizationId: string) {
  switch (sortBy) {
    case 'invoiceNumber':
      return sql`coalesce(
        ${invoices.numberCore},
        ${invoices.invoiceNumber},
        nullif(regexp_replace(coalesce(${invoices.displayNumber}, ${invoices.qbDocNumber}, ''), '\\D', '', 'g'), '')::int,
        0
      )`;
    case 'customer':
      return sql`lower(coalesce(${customers.companyName}, ''))`;
    case 'contact':
      return sql`lower(trim(coalesce(${customerContacts.firstName}, '') || ' ' || coalesce(${customerContacts.lastName}, '')))`;
    case 'jobName':
      return sql`lower(coalesce(${invoiceJobDescriptionSql}, ''))`;
    case 'jobOrder':
      return sql`case when ${invoices.orderId} is null and ${importedHistoricalInvoiceSql}
        then lower(coalesce(${importedInvoiceJobDescriptionSql}, ''))
        else coalesce(${orders.displayNumber}, ${orders.orderNumber}, ${invoices.sourceOrderNumber}::text, '') end`;
    case 'orderNumber':
      return sql`coalesce(${orders.displayNumber}, ${orders.orderNumber}, ${invoices.sourceOrderNumber}::text, '')`;
    case 'purchaseOrderNumber':
      return sql`lower(coalesce(${invoiceReferenceSql}, ''))`;
    case 'dueDate':
      return sql`coalesce(${invoices.dueDate}, '9999-12-31'::timestamptz)`;
    case 'lastSentAt':
      return sql`coalesce(${invoices.lastSentAt}, (
        select max(${invoiceEmailLogs.sentAt})
        from ${invoiceEmailLogs}
        where ${invoiceEmailLogs.invoiceId} = ${invoices.id}
          and ${invoiceEmailLogs.organizationId} = ${organizationId}
          and ${invoiceEmailLogs.type} = 'invoice_send'
          and ${invoiceEmailLogs.status} = 'sent'
      ), 'epoch'::timestamptz)`;
    case 'approval':
      return sql`case
        when ${invoices.accountingApprovedAt} is not null
          and ${invoices.accountingApprovalRevokedAt} is null
          and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion} then 0
        when ${invoices.accountingApprovalRevokedAt} is not null
          or (${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovedVersion} is distinct from ${invoices.invoiceVersion}) then 1
        else 2
      end`;
    case 'jobStatus':
      // Keep the database ordering aligned with getOrderJobStatus(), while
      // retaining a stable string sort for ordinary order-state values.
      return canonicalDisplayedJobStatusExpression();
    case 'status':
      return sql`lower(coalesce(${invoices.status}, ''))`;
    case 'total':
      return sql`coalesce(${invoices.totalCents}, 0)`;
    case 'paid': {
      const balanceCents = canonicalInvoiceRemainingCentsExpression(organizationId);
      return sql`greatest(0, coalesce(${invoices.totalCents}, 0) - ${balanceCents})`;
    }
    case 'balance':
      return canonicalInvoiceRemainingCentsExpression(organizationId);
    case 'issueDate':
    default:
      return sql`coalesce(${invoices.issueDate}, '9999-12-31'::timestamptz)`;
  }
}

const { qbLineItemsSnapshot: _snapshot, ...invoiceListColumns } = getTableColumns(invoices);
const invoiceCustomerNameSql = sql<string | null>`coalesce(${customers.companyName},
  nullif(trim(concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName})), ''), ${customerContacts.email})`;

export async function searchStaffInvoices(organizationId: string, query: string) {
  const search = query.trim();
  if (search.length < 2) return [];
  const pattern = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
  const normalizedNumber = normalizeDocumentNumberSearch(search);
  const numberCore = numericCoreFromSearch(search);
  const matchesDocument = normalizedNumber
    ? sql`(regexp_replace(lower(coalesce(${invoices.displayNumber}, '')), '[^a-z0-9]', '', 'g') like ${`%${normalizedNumber}%`}
          or ${invoices.invoiceNumber}::text like ${`%${normalizedNumber}%`}
          or regexp_replace(lower(coalesce(${invoices.qbDocNumber}, '')), '[^a-z0-9]', '', 'g') like ${`%${normalizedNumber}%`})`
    : undefined;
  return db.select({
    id: invoices.id, invoiceNumber: invoices.invoiceNumber, displayNumber: invoices.displayNumber,
    numberCore: invoices.numberCore, status: invoices.status, issueDate: invoices.issueDate,
    customerName: invoiceCustomerNameSql, reference: invoiceReferenceSql, jobDescription: invoiceJobDescriptionSql,
  }).from(invoices)
    .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
    .leftJoin(customers, and(eq(customers.id, canonicalInvoiceCustomerId), eq(customers.organizationId, organizationId)))
    .leftJoin(customerContacts, and(
      eq(customerContacts.id, sql<string>`coalesce(${invoices.contactId}, ${orders.contactId})`),
      eq(customerContacts.organizationId, organizationId),
    ))
    .where(and(eq(invoices.organizationId, organizationId), or(
      matchesDocument,
      numberCore !== null && numberCore <= 2147483647 ? eq(invoices.numberCore, numberCore) : undefined,
      ilike(customers.companyName, pattern),
      sql`trim(concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName})) ilike ${pattern}`,
      ilike(invoiceReferenceSql, pattern),
      ilike(orders.label, pattern),
      importedInvoiceLinesMatch(pattern),
    )))
    .orderBy(desc(invoices.createdAt), desc(invoices.id))
    .limit(5);
}

export async function readImportedInvoiceDiscovery(organizationId: string, invoiceId: string) {
  const [display] = await db.select({ reference: importedInvoiceReferenceSql,
    referenceSource: invoices.qbPoSource, jobDescription: importedInvoiceJobDescriptionSql,
  }).from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId), importedHistoricalInvoiceSql)).limit(1);
  return display ?? null;
}

export async function listInvoicesForOrganization(
  opts: ListInvoicesForOrganizationOptions,
): Promise<EnrichedInvoiceListItem[]> {
  const page = await listInvoicesPageForOrganization(opts);
  return page.items;
}

/**
 * Bounded invoice-list read with a count taken from the same tenant-scoped
 * predicates.  Keep this separate from the dashboard aggregate: pagination
 * must never change the financial facts shown above the list.
 */
export async function listInvoicesPageForOrganization(
  opts: ListInvoicesForOrganizationOptions,
): Promise<InvoiceListPage> {
  const limit = Math.min(Math.max(Number(opts.limit || 50), 1), 201);
  const offset = Math.max(Number(opts.offset || 0), 0);
  const sortBy = normalizeInvoiceListSortBy(opts.sortBy);
  const sortDir = normalizeInvoiceListSortDir(opts.sortDir);
  const customerView = opts.customerInvoiceView;
  if (customerView && (!opts.customerId || opts.customerIds?.length || opts.columnFilters?.excludeCustomerId || opts.columnFilters?.excludeCustomerIds?.length)) {
    throw new Error('Customer invoice receivables require a single customer.');
  }

  const whereClauses: any[] = [eq(invoices.organizationId, opts.organizationId)];
  // This is the persisted state written by the QuickBooks historical importer
  // and consumed by normalizeInvoiceAccountingDisplay() for the green
  // "Paid Historical" badge. Do not infer it from payment totals or dates.
  const paidHistoricalState = sql`lower(coalesce(${invoices.status}, '')) = 'paid'
    and lower(coalesce(${invoices.importSource}, '')) = 'quickbooks'
    and coalesce(${invoices.isHistorical}, false)`;
  const requestedStatuses = customerView
    ? ['unpaid', 'sent'].filter(status => status === customerView.filter)
    : opts.statuses?.length ? Array.from(new Set(opts.statuses)) : opts.status ? [opts.status] : [];
  const explicitlyFilteringPaidHistorical = requestedStatuses.includes('paid_historical');
  const statusPredicates = requestedStatuses.map((status) => {
    if (status === 'paid_historical') return paidHistoricalState;
    if (status === 'unpaid') return canonicalInvoiceUnpaidDisplayExpression(opts.organizationId);
    return eq(invoices.status, status);
  });
  if (statusPredicates.length === 1) whereClauses.push(statusPredicates[0]);
  if (statusPredicates.length > 1) whereClauses.push(or(...statusPredicates));
  // The global working list intentionally hides only the canonical
  // Paid Historical state by default. Ordinary paid invoices remain visible.
  if (!explicitlyFilteringPaidHistorical && opts.includePaidHistorical === false) {
    whereClauses.push(sql`not (${paidHistoricalState})`);
  }
  // V1's canonical canceled-invoice lifecycle is `void`; older records may
  // use the legacy `voided` spelling. Keep both out of the operational list
  // unless the caller explicitly asks to include canceled records.
  const canceledInvoiceState = sql`lower(coalesce(${invoices.status}, '')) in ('void', 'voided')`;
  if (opts.includeCanceled === false) {
    whereClauses.push(sql`not (${canceledInvoiceState})`);
  }
  const columnFilters = opts.columnFilters ?? {};
  // Customer list semantics follow the live invoice projection: a native
  // Order-backed invoice belongs to its Order's current customer. Exclusion
  // wins for manually composed or legacy URLs that contain an ID in both
  // lists, matching the selector's conflict-resolution behavior.
  const excludedCustomerIds = Array.from(new Set([...(columnFilters.excludeCustomerIds ?? []), ...(columnFilters.excludeCustomerId ? [columnFilters.excludeCustomerId] : [])].filter(Boolean)));
  const customerIds = Array.from(new Set([...(opts.customerIds ?? []), ...(opts.customerId ? [opts.customerId] : [])].filter(Boolean)))
    .filter((id) => !excludedCustomerIds.includes(id));
  if (customerIds.length === 1) whereClauses.push(eq(canonicalInvoiceCustomerId, customerIds[0]!));
  if (customerIds.length > 1) whereClauses.push(inArray(canonicalInvoiceCustomerId, customerIds));
  if (opts.invoiceIds) whereClauses.push(opts.invoiceIds.length ? inArray(invoices.id, opts.invoiceIds) : sql`false`);
  if (opts.orderId) whereClauses.push(eq(invoices.orderId, opts.orderId));
  const postedOrIssuedAt = sql<Date>`coalesce(${invoices.issuedAt}, ${invoices.issueDate})`;
  if (opts.issuedAtStart) whereClauses.push(sql`${postedOrIssuedAt} >= ${opts.issuedAtStart}`);
  if (opts.issuedAtEndExclusive) whereClauses.push(sql`${postedOrIssuedAt} < ${opts.issuedAtEndExclusive}`);

  const categoricalValues = <T,>(value: T | readonly T[] | undefined): T[] => value == null ? [] : Array.isArray(value) ? Array.from(new Set(value)) : [value];
  if (excludedCustomerIds.length === 1) whereClauses.push(or(isNull(canonicalInvoiceCustomerId), ne(canonicalInvoiceCustomerId, excludedCustomerIds[0]!))!);
  if (excludedCustomerIds.length > 1) whereClauses.push(or(isNull(canonicalInvoiceCustomerId), notInArray(canonicalInvoiceCustomerId, excludedCustomerIds))!);
  // This is the same order lifecycle boundary shown by Job Status: an open
  // job is linked to an order that is neither terminally closed/canceled nor
  // completed through fulfillment. Invoices without an order stay visible in
  // All Jobs, but never enter an operational backlog view.
  const terminalJob = sql`lower(coalesce(${orders.state}, '')) in ('closed', 'canceled')
    or lower(coalesce(${orders.fulfillmentStatus}, '')) in ('shipped', 'delivered')`;
  const exactJobStatusPredicate = (status: string) => {
    if (status === 'open') return sql`${invoices.orderId} is not null and not (${terminalJob})`;
    if (status === 'complete') return sql`${invoices.orderId} is not null and (${terminalJob})`;
    if (status === 'no_linked_order') return sql`${invoices.orderId} is null`;
    const displayedStatus = ({
      job_complete: 'complete',
      fulfillment_complete: 'fulfillment complete',
      production_complete: 'production complete',
    } as Record<string, string>)[status] ?? status;
    return sql`${invoices.orderId} is not null and ${canonicalDisplayedJobStatusExpression()} = ${displayedStatus}`;
  };
  const jobStatusPredicates = categoricalValues(columnFilters.jobStatus).map(exactJobStatusPredicate);
  if (jobStatusPredicates.length === 1) whereClauses.push(jobStatusPredicates[0]);
  if (jobStatusPredicates.length > 1) whereClauses.push(or(...jobStatusPredicates));
  const currentAccountingApproval = sql`${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovalRevokedAt} is null and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion}`;
  const accountingApprovalPredicates = categoricalValues(columnFilters.accountingApproval).map((approval) => {
    if (approval === 'approved') return currentAccountingApproval;
    if (approval === 'needs_reapproval') return sql`${invoices.accountingApprovalRevokedAt} is not null or (${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovedVersion} is distinct from ${invoices.invoiceVersion})`;
    return sql`not (${currentAccountingApproval}) and ${invoices.accountingApprovalRevokedAt} is null`;
  });
  if (accountingApprovalPredicates.length === 1) whereClauses.push(accountingApprovalPredicates[0]);
  if (accountingApprovalPredicates.length > 1) whereClauses.push(or(...accountingApprovalPredicates));
  const contains = (value: string | undefined) => {
    const trimmed = String(value || '').trim();
    return trimmed ? `%${trimmed}%` : null;
  };
  const customerPattern = contains(columnFilters.customer);
  if (customerPattern) whereClauses.push(or(ilike(customers.companyName, customerPattern), ilike(customers.email, customerPattern), sql`${invoices.contactId} is not null and (trim(concat_ws(' ', ${customerContacts.firstName}, ${customerContacts.lastName})) ILIKE ${customerPattern} or ${customerContacts.email} ILIKE ${customerPattern})`));
  const contactPattern = contains(columnFilters.contact);
  if (contactPattern) whereClauses.push(or(
    ilike(customerContacts.firstName, contactPattern),
    ilike(customerContacts.lastName, contactPattern),
    ilike(customerContacts.email, contactPattern),
    sql`trim(coalesce(${customerContacts.firstName}, '') || ' ' || coalesce(${customerContacts.lastName}, '')) ILIKE ${contactPattern}`,
  ));
  const jobPattern = contains(columnFilters.jobName);
  if (jobPattern) whereClauses.push(or(ilike(orders.label, jobPattern), importedInvoiceLinesMatch(jobPattern)));
  const poPattern = contains(columnFilters.purchaseOrderNumber);
  if (poPattern) whereClauses.push(or(
    ilike(invoiceReferenceSql, poPattern),
    sql`not ${importedHistoricalInvoiceSql} and ${orders.poNumber} ilike ${poPattern}`,
  ));
  const orderPattern = contains(columnFilters.orderNumber);
  if (orderPattern) whereClauses.push(or(
    ilike(orders.displayNumber, orderPattern),
    ilike(orders.orderNumber, orderPattern),
    sql`${invoices.sourceOrderNumber}::text ILIKE ${orderPattern}`,
  ));
  const invoicePattern = contains(columnFilters.invoiceNumber);
  if (invoicePattern) whereClauses.push(or(
    ilike(invoices.displayNumber, invoicePattern),
    ilike(invoices.qbDocNumber, invoicePattern),
    sql`${invoices.numberCore}::text ILIKE ${invoicePattern}`,
    sql`${invoices.invoiceNumber}::text ILIKE ${invoicePattern}`,
  ));
  if (columnFilters.issueDateFrom) whereClauses.push(sql`${invoices.issueDate} >= ${columnFilters.issueDateFrom}`);
  if (columnFilters.issueDateToExclusive) whereClauses.push(sql`${invoices.issueDate} < ${columnFilters.issueDateToExclusive}`);
  if (columnFilters.dueDateFrom) whereClauses.push(sql`${invoices.dueDate} >= ${columnFilters.dueDateFrom}`);
  if (columnFilters.dueDateToExclusive) whereClauses.push(sql`${invoices.dueDate} < ${columnFilters.dueDateToExclusive}`);
  // The Invoice checkpoint is the canonical customer-send aggregate. Successful
  // original email logs are fallback evidence for historical rows that lack it.
  const legacySuccessfulInvoiceSendAt = sql<Date | null>`(
    select max(${invoiceEmailLogs.sentAt})
    from ${invoiceEmailLogs}
    where ${invoiceEmailLogs.invoiceId} = ${invoices.id}
      and ${invoiceEmailLogs.organizationId} = ${opts.organizationId}
      and ${invoiceEmailLogs.type} = 'invoice_send'
      and ${invoiceEmailLogs.status} = 'sent'
  )`;
  const effectiveLastSentAt = sql<Date | null>`coalesce(${invoices.lastSentAt}, ${legacySuccessfulInvoiceSendAt})`;
  const effectiveLastSentVersion = sql<number>`coalesce(${invoices.lastSentVersion}, ${invoices.invoiceVersion}, 1)`;
  const sendStatusPredicates = categoricalValues(columnFilters.sendStatus).map((sendStatus) => {
    if (sendStatus === 'never_sent') return sql`${effectiveLastSentAt} is null`;
    if (sendStatus === 'sent') return sql`${effectiveLastSentAt} is not null and coalesce(${invoices.invoiceVersion}, 1) <= ${effectiveLastSentVersion}`;
    return sql`${effectiveLastSentAt} is not null and coalesce(${invoices.invoiceVersion}, 1) > ${effectiveLastSentVersion}`;
  });
  if (sendStatusPredicates.length === 1) whereClauses.push(sendStatusPredicates[0]);
  if (sendStatusPredicates.length > 1) whereClauses.push(or(...sendStatusPredicates));
  if (columnFilters.lastSent === 'sent') whereClauses.push(sql`${effectiveLastSentAt} is not null`);
  if (columnFilters.lastSent === 'not_sent') whereClauses.push(sql`${effectiveLastSentAt} is null`);
  const balanceCents = canonicalInvoiceRemainingCentsExpression(opts.organizationId);
  const paidCents = sql`greatest(0, coalesce(${invoices.totalCents}, 0) - ${balanceCents})`;
  if (columnFilters.totalMinCents != null) whereClauses.push(sql`${invoices.totalCents} >= ${columnFilters.totalMinCents}`);
  if (columnFilters.totalMaxCents != null) whereClauses.push(sql`${invoices.totalCents} <= ${columnFilters.totalMaxCents}`);
  if (columnFilters.paidMinCents != null) whereClauses.push(sql`${paidCents} >= ${columnFilters.paidMinCents}`);
  if (columnFilters.paidMaxCents != null) whereClauses.push(sql`${paidCents} <= ${columnFilters.paidMaxCents}`);
  if (columnFilters.balanceMinCents != null) whereClauses.push(sql`${balanceCents} >= ${columnFilters.balanceMinCents}`);
  if (columnFilters.balanceMaxCents != null) whereClauses.push(sql`${balanceCents} <= ${columnFilters.balanceMaxCents}`);

  const search = String(opts.search || '').trim();
  if (search) {
    const pattern = `%${search}%`;
    whereClauses.push(or(
      ilike(invoices.displayNumber, pattern),
      sql`${invoices.numberCore}::text ILIKE ${pattern}`,
      sql`${invoices.invoiceNumber}::text ILIKE ${pattern}`,
      ilike(invoices.qbDocNumber, pattern),
      ilike(customers.companyName, pattern),
      ilike(customers.email, pattern),
      ilike(customerContacts.firstName, pattern),
      ilike(customerContacts.lastName, pattern),
      ilike(customerContacts.email, pattern),
      sql`trim(coalesce(${customerContacts.firstName}, '') || ' ' || coalesce(${customerContacts.lastName}, '')) ILIKE ${pattern}`,
      ilike(orders.displayNumber, pattern),
      ilike(orders.orderNumber, pattern),
      sql`${invoices.sourceOrderNumber}::text ILIKE ${pattern}`,
      sql`not ${importedHistoricalInvoiceSql} and ${orders.poNumber} ilike ${pattern}`,
      ilike(invoiceReferenceSql, pattern),
      ilike(orders.label, pattern),
      importedInvoiceLinesMatch(pattern),
    ));
  }

  const sortExpression = invoiceListSortExpression(sortBy, opts.organizationId);
  const sortDirection = sortDir === 'asc' ? asc : desc;

  const orderJoin = and(eq(orders.id, invoices.orderId), eq(orders.organizationId, opts.organizationId));
  const customerJoin = and(eq(customers.id, canonicalInvoiceCustomerId), eq(customers.organizationId, opts.organizationId));
  const contactJoin = and(eq(customerContacts.id, sql<string>`coalesce(${invoices.contactId}, ${orders.contactId})`), eq(customerContacts.organizationId, opts.organizationId));
  const listFields = {
      invoice: invoiceListColumns,
      effectiveCustomerId: canonicalInvoiceCustomerId,
      customerName: invoiceCustomerNameSql,
      companyName: customers.companyName,
      contactName: sql<string | null>`nullif(trim(coalesce(${customerContacts.firstName}, '') || ' ' || coalesce(${customerContacts.lastName}, '')), '')`,
      contactEmail: customerContacts.email,
      orderNumber: sql<string | null>`coalesce(${orders.displayNumber}, ${orders.orderNumber}, ${invoices.sourceOrderNumber}::text)`,
      orderName: orders.label,
      jobName: invoiceJobDescriptionSql,
      purchaseOrderNumber: invoiceReferenceSql,
      orderState: orders.state,
      orderStatus: orders.status,
      orderStatusPillValue: orders.statusPillValue,
      orderFulfillmentStatus: orders.fulfillmentStatus,
  };
  const invoiceListRows = () => db.select(listFields).from(invoices)
    .leftJoin(orders, orderJoin).leftJoin(customers, customerJoin).leftJoin(customerContacts, contactJoin);
  const rowsQuery = invoiceListRows().where(and(...whereClauses))
    .orderBy(sortDirection(sortExpression), desc(invoices.issueDate), desc(invoices.createdAt), desc(invoices.id))
    .limit(limit)
    .offset(offset);

  function listItem(row: Awaited<typeof rowsQuery>[number]): EnrichedInvoiceListItem {
    const { invoice, ...relations } = row;
    return { ...invoice, ...relations };
  }

  if (customerView) {
    // Read only the customer-scoped accounting inputs before filtering and paging.
    // Preserve the canonical display rollup, including refunds and credit applications.
    const candidates = await db.select({
      id: invoices.id, customerId: invoices.customerId, contactId: invoices.contactId,
      orderId: invoices.orderId, status: invoices.status, currency: invoices.currency,
      totalCents: invoices.totalCents, amountPaid: invoices.amountPaid,
      importSource: invoices.importSource, importedAt: invoices.importedAt, isHistorical: invoices.isHistorical,
      qbInvoiceId: invoices.qbInvoiceId, externalAccountingId: invoices.externalAccountingId,
      historicalArState: invoices.historicalArState, historicalArSourceBalanceCents: invoices.historicalArSourceBalanceCents,
      historicalArApprovedAt: invoices.historicalArApprovedAt, historicalArApprovedByUserId: invoices.historicalArApprovedByUserId,
      historicalArApprovalEvidence: invoices.historicalArApprovalEvidence,
      accountingApprovedAt: invoices.accountingApprovedAt, accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt,
      accountingApprovedVersion: invoices.accountingApprovedVersion, invoiceVersion: invoices.invoiceVersion,
      qbSyncStatus: invoices.qbSyncStatus, lastQbSyncedVersion: invoices.lastQbSyncedVersion,
      dueDate: invoices.dueDate, issueDate: invoices.issueDate, issuedAt: invoices.issuedAt, termsStartedAt: invoices.termsStartedAt,
      order: { id: orders.id, customerId: orders.customerId, contactId: orders.contactId, state: orders.state, status: orders.status, canceledAt: orders.canceledAt },
      payments: sql<InvoiceAccountingPaymentInput[]>`coalesce((select jsonb_agg(jsonb_build_object(
        'id', ${payments.id}, 'status', ${payments.status}, 'amountCents', ${payments.amountCents}, 'externalAccountingId', ${payments.externalAccountingId}))
        from ${payments} where ${payments.invoiceId} = ${invoices.id} and ${payments.organizationId} = ${opts.organizationId}), '[]'::jsonb)`,
    }).from(invoices).leftJoin(orders, orderJoin).leftJoin(customers, customerJoin).leftJoin(customerContacts, contactJoin)
      .where(and(...whereClauses))
      .orderBy(...(sortBy === 'balance' || sortBy === 'dueDate' || opts.sortBy === 'daysOverdue' || customerView.selectionOnly
        ? [] : [sortDirection(sortExpression)]), desc(invoices.issueDate), desc(invoices.createdAt), desc(invoices.id));

    const totals = new Map<string, CustomerInvoiceFilteredTotals & { count: number; totalCents: number }>();
    const today = customerView.businessDate;
    const weekEnd = addBusinessCalendarDays(today, 7);
    const matched = candidates.flatMap(invoice => {
      const { display, bucket } = projectCustomerExposureInvoice(invoice, invoice.payments);
      const dueDate = customerReceivableDueDate(invoice, customerView.timezone);
      if (!matchesCustomerInvoiceFilter(customerView.filter, { ...invoice, displayStatus: display.displayStatus, bucket, dueDate }, today, weekEnd)) return [];
      const remainingCents = isBlockedInvoiceStatus(invoice.status) ? 0 : display.remainingCents;
      const payment = inspectCustomerPaymentInvoice(invoice, invoice.order, remainingCents, true);
      const paymentBlockReason = payment.failure ? `Blocked because ${payment.failure.reason}` : payment.excludedReason;
      const currency = invoice.currency || 'USD';
      const total = totals.get(currency) ?? { currency, count: 0, totalCents: 0, remainingCents: 0, payableCount: 0, blockedCount: 0, blockedCents: 0 };
      total.count += 1;
      total.totalCents += display.totalCents;
      total.remainingCents += remainingCents;
      if (!paymentBlockReason) total.payableCount += 1;
      else if (remainingCents > 0) {
        total.blockedCount += 1;
        total.blockedCents += remainingCents;
      }
      totals.set(currency, total);
      return [{ invoiceId: invoice.id, currency, remainingCents, paymentBlockReason, dueDate, daysOverdue: customerReceivableDaysOverdue(dueDate, today, bucket) }];
    });
    if (sortBy === 'dueDate' || sortBy === 'balance' || opts.sortBy === 'daysOverdue') {
      const direction = sortDir === 'asc' ? 1 : -1;
      const sortValue = (row: typeof matched[number]) => sortBy === 'dueDate' ? row.dueDate : sortBy === 'balance' ? row.remainingCents : row.daysOverdue;
      matched.sort((left, right) => {
        const a = sortValue(left), b = sortValue(right);
        if (a === b) return 0; // Keep the stable database tie-breakers.
        if (a === null) return 1;
        if (b === null) return -1;
        return (a < b ? -1 : 1) * direction;
      });
    }
    const totalCount = matched.length;
    const totalPages = Math.max(1, Math.ceil(totalCount / limit));
    const page = Math.min(totalPages, Math.floor(offset / limit) + 1);
    const pageRows = customerView.selectionOnly ? [] : matched.slice((page - 1) * limit, page * limit);
    const items = pageRows.length ? await invoiceListRows().where(and(
      ...whereClauses, inArray(invoices.id, pageRows.map(row => row.invoiceId)),
    )) : [];
    const itemsById = new Map(items.map(row => [row.invoice.id, listItem(row)]));
    return {
      items: pageRows.flatMap(row => itemsById.get(row.invoiceId) ?? []), page, pageSize: limit, totalCount, totalPages,
      totalValueCents: Array.from(totals.values()).reduce((sum, row) => sum + row.totalCents, 0),
      totalsByCurrency: Array.from(totals.values(), ({ currency, count, totalCents }) => ({ currency, count, totalCents })),
      customerReceivables: {
        totals: Array.from(totals.values(), ({ count, totalCents, ...remaining }) => remaining),
        rows: Object.fromEntries(pageRows.map(row => [row.invoiceId, row])),
        ...(customerView.selectionOnly ? { selection: matched.flatMap(({ invoiceId, remainingCents, currency, paymentBlockReason }) =>
          paymentBlockReason ? [] : [{ invoiceId, remainingCents, currency }]) } : {}),
      },
    };
  }

  // The joins above are all single-record enrichment joins.  Count the same
  // scoped query rather than inferring a total from the bounded result set.
  // Deduplicate by invoice identity before aggregation. Future enrichment
  // joins must not multiply a financial total, and currency is never blended
  // in the assistant's answer.
  const matchingInvoiceValues = db
    .selectDistinctOn([invoices.id], { id: invoices.id, currency: invoices.currency, totalCents: invoices.totalCents })
    .from(invoices)
    .leftJoin(orders, orderJoin).leftJoin(customers, customerJoin).leftJoin(customerContacts, contactJoin)
    .where(and(...whereClauses)).as('matching_invoice_values');
  const countQuery = db.select({ currency: matchingInvoiceValues.currency, totalCount: count(),
    totalValueCents: sql<string>`coalesce(sum(${matchingInvoiceValues.totalCents}), 0)::bigint` })
    .from(matchingInvoiceValues).groupBy(matchingInvoiceValues.currency).orderBy(matchingInvoiceValues.currency);

  const summaryPromise: Promise<InvoiceDashboardSummary | undefined> = opts.includeSummary ? (async () => {
    const now = new Date();
    const [organization] = await db
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, opts.organizationId))
      .limit(1);
    const settings = organization?.settings as Record<string, unknown> | null | undefined;
    const preferences = settings?.preferences as Record<string, unknown> | undefined;
    const month = invoiceDashboardMonthWindow(now, validTimezone(settings?.timezone ?? preferences?.timezone));
    const canonicalRemainingCents = canonicalInvoiceRemainingCentsExpression(opts.organizationId);
    const isReceivable = sql`lower(coalesce(${invoices.status}, '')) not in ('draft', 'void', 'voided')`;
    const [invoiceAggregateRows, paymentAggregateRows] = await Promise.all([
      db.select({
        totalInvoices: count(),
        totalOutstandingCents: sql<string>`coalesce(sum(case when ${isReceivable} then ${canonicalRemainingCents} else 0 end), 0)`,
        overdueCount: sql<string>`count(*) filter (where ${isReceivable} and ${invoices.dueDate} is not null and ${invoices.dueDate} < ${now} and ${canonicalRemainingCents} > 0)`,
      })
        .from(invoices)
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, opts.organizationId)))
        .leftJoin(customers, and(eq(customers.id, canonicalInvoiceCustomerId), eq(customers.organizationId, opts.organizationId)))
        .leftJoin(customerContacts, and(eq(customerContacts.id, sql<string>`coalesce(${invoices.contactId}, ${orders.contactId})`), eq(customerContacts.organizationId, opts.organizationId)))
        .where(and(...whereClauses)),
      db.select({ paidThisMonthCents: sql<string>`coalesce(sum(${payments.amountCents}), 0)` })
        .from(payments)
        .innerJoin(invoices, and(eq(invoices.id, payments.invoiceId), eq(invoices.organizationId, opts.organizationId)))
        .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, opts.organizationId)))
        .leftJoin(customers, and(eq(customers.id, canonicalInvoiceCustomerId), eq(customers.organizationId, opts.organizationId)))
        .leftJoin(customerContacts, and(eq(customerContacts.id, sql<string>`coalesce(${invoices.contactId}, ${orders.contactId})`), eq(customerContacts.organizationId, opts.organizationId)))
        .where(and(
          ...whereClauses,
          eq(payments.organizationId, opts.organizationId),
          sql`lower(${payments.status}) in ('succeeded', 'captured')`,
          sql`coalesce(${payments.paidAt}, ${payments.succeededAt}, ${payments.appliedAt}, ${payments.createdAt}) >= ${month.start}`,
          sql`coalesce(${payments.paidAt}, ${payments.succeededAt}, ${payments.appliedAt}, ${payments.createdAt}) < ${month.endExclusive}`,
        )),
    ]);
    return normalizeInvoiceDashboardSummaryAggregates(invoiceAggregateRows, paymentAggregateRows);
  })() : Promise.resolve(undefined);

  const [rows, countRows, summary] = await Promise.all([rowsQuery, countQuery, summaryPromise]);
  const totalsByCurrency = countRows.map(row => ({ currency: row.currency, count: Number(row.totalCount), totalCents: Number(row.totalValueCents) }));
  if (totalsByCurrency.some(row => !Number.isSafeInteger(row.count) || !Number.isSafeInteger(row.totalCents)))
    throw new Error('Invoice list aggregate exceeds safe integer range');
  const totalCount = totalsByCurrency.reduce((sum, row) => sum + row.count, 0);
  const totalValueCents = totalsByCurrency.reduce((sum, row) => sum + row.totalCents, 0);
  if (!Number.isSafeInteger(totalCount) || !Number.isSafeInteger(totalValueCents)) throw new Error('Invoice list aggregate exceeds safe integer range');

  return {
    items: rows.map(listItem),
    page: Math.floor(offset / limit) + 1,
    pageSize: limit,
    totalCount,
    totalValueCents,
    totalsByCurrency,
    totalPages: Math.max(1, Math.ceil(totalCount / limit)),
    summary,
  };
}

function validTimezone(value: unknown): string {
  const candidate = typeof value === 'string' ? value.trim() : '';
  try {
    if (candidate) new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    return candidate || 'UTC';
  } catch {
    return 'UTC';
  }
}

function timezoneParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(date);
  const number = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: number('year'), month: number('month'), day: number('day'), hour: number('hour'), minute: number('minute'), second: number('second') };
}

function localMidnightToUtc(year: number, month: number, day: number, timezone: string): Date {
  const candidate = Date.UTC(year, month - 1, day);
  const initial = timezoneParts(new Date(candidate), timezone);
  const observed = Date.UTC(initial.year, initial.month - 1, initial.day, initial.hour, initial.minute, initial.second);
  const adjusted = candidate - (observed - candidate);
  const final = timezoneParts(new Date(adjusted), timezone);
  const finalObserved = Date.UTC(final.year, final.month - 1, final.day, final.hour, final.minute, final.second);
  return new Date(adjusted - (finalObserved - candidate));
}

export function invoiceDashboardMonthWindow(now: Date, timezone: string): { start: Date; endExclusive: Date } {
  const resolvedTimezone = validTimezone(timezone);
  const local = timezoneParts(now, resolvedTimezone);
  const start = localMidnightToUtc(local.year, local.month, 1, resolvedTimezone);
  const nextMonth = local.month === 12 ? { year: local.year + 1, month: 1 } : { year: local.year, month: local.month + 1 };
  return { start, endExclusive: localMidnightToUtc(nextMonth.year, nextMonth.month, 1, resolvedTimezone) };
}

/**
 * Tenant-wide invoice dashboard facts.  Monetary calculations remain in
 * integer cents in Postgres and use the same payment/refund and QuickBooks
 * balance rules as the shared invoice accounting display projection.
 */
export async function getInvoiceDashboardSummary(
  organizationId: string,
  opts: { now?: Date } = {},
): Promise<InvoiceDashboardSummary> {
  const now = opts.now ?? new Date();
  const [organization] = await db
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  const settings = organization?.settings as Record<string, unknown> | null | undefined;
  const preferences = settings?.preferences as Record<string, unknown> | undefined;
  const timezone = validTimezone(settings?.timezone ?? preferences?.timezone);
  const month = invoiceDashboardMonthWindow(now, timezone);

  const canonicalRemainingCents = canonicalInvoiceRemainingCentsExpression(organizationId);
  const isReceivable = sql`lower(coalesce(${invoices.status}, '')) not in ('draft', 'void', 'voided')`;

  const [invoiceAggregateRows, paymentAggregateRows] = await Promise.all([
    db.select({
      totalInvoices: count(),
      totalOutstandingCents: sql<string>`coalesce(sum(case when ${isReceivable} then ${canonicalRemainingCents} else 0 end), 0)`,
      overdueCount: sql<string>`count(*) filter (where ${isReceivable} and ${invoices.dueDate} is not null and ${invoices.dueDate} < ${now} and ${canonicalRemainingCents} > 0)`,
    })
      .from(invoices)
      .where(eq(invoices.organizationId, organizationId)),
    db.select({
      paidThisMonthCents: sql<string>`coalesce(sum(${payments.amountCents}), 0)`,
    })
      .from(payments)
      .where(and(
        eq(payments.organizationId, organizationId),
        sql`lower(${payments.status}) in ('succeeded', 'captured')`,
        sql`coalesce(${payments.paidAt}, ${payments.succeededAt}, ${payments.appliedAt}, ${payments.createdAt}) >= ${month.start}`,
        sql`coalesce(${payments.paidAt}, ${payments.succeededAt}, ${payments.appliedAt}, ${payments.createdAt}) < ${month.endExclusive}`,
      )),
  ]);

  return normalizeInvoiceDashboardSummaryAggregates(invoiceAggregateRows, paymentAggregateRows);
}

export async function generateNextInvoiceNumber(organizationId: string, tx?: any): Promise<number> {
  const dbConn = tx || db;
  const { numberCore } = await allocateDocumentNumber(organizationId, "invoice", dbConn);
  return numberCore;
}

export async function getMaxInvoiceNumber(organizationId: string): Promise<number | null> {
  const result = await db
    .select({ maxNumber: sql<number>`MAX(COALESCE(${invoices.numberCore}, ${invoices.invoiceNumber}))` })
    .from(invoices)
    .where(eq(invoices.organizationId, organizationId));
  const val = result[0]?.maxNumber;
  return val != null ? Number(val) : null;
}

function toCents(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.round(n * 100));
}

function centsToDecimalString(cents: number): string {
  const safe = Number.isFinite(cents) ? cents : 0;
  return (safe / 100).toFixed(2);
}

function normalizePaymentStatus(raw: unknown): string {
  if (!raw) return 'succeeded';
  return String(raw).trim().toLowerCase();
}

function getNetInternalPaymentCents(paymentRows: Array<{ id?: string | null; status?: unknown; amountCents?: unknown }>): number {
  let paid = 0;
  const seen = new Set<string>();

  for (const payment of paymentRows || []) {
    const rawId = payment?.id == null ? null : String(payment.id).trim();
    if (rawId) {
      if (seen.has(rawId)) continue;
      seen.add(rawId);
    }

    const status = normalizePaymentStatus(payment?.status);
    const amountCents = Math.max(0, Math.round(Number(payment?.amountCents || 0)));

    if (status === 'succeeded' || status === 'captured') {
      paid += amountCents;
    } else if (status === 'refunded') {
      paid -= amountCents;
    }
  }

  return Math.max(0, paid);
}

export function computeInvoiceFinancialState(
  invoice: Record<string, any>,
  paymentRows: Array<Record<string, any>>,
): { amountPaidCents: number; amountDueCents: number; status: string } {
  const authority = resolveHistoricalArState(invoice);
  if (authority && authority !== 'historical_open_ar_reconciled') {
    const display = normalizeInvoiceAccountingDisplay({ ...invoice, payments: paymentRows });
    return { amountPaidCents: display.paidCents, amountDueCents: 0, status: invoice.status };
  }
  const rollup = computeCollectibleInvoicePaymentRollup(invoice, paymentRows.map(payment => ({
    id: payment.id,
    status: normalizePaymentStatus(payment.status),
    amountCents: Number(payment.amountCents || 0),
    externalAccountingId: payment.externalAccountingId,
  })));

  const status = getInvoiceFinancialLifecycleStatus({
    invoiceStatus: invoice.status,
    rollup,
  });

  return {
    amountPaidCents: rollup.amountPaidCents,
    amountDueCents: rollup.amountDueCents,
    status,
  };
}

function calculateDueDate(issueDate: Date, terms: string, customProvided?: Date | null): Date | null {
  if (terms === 'custom') return customProvided || null;
  const offset = TERM_OFFSETS[terms] ?? 0;
  const d = new Date(issueDate.getTime());
  d.setDate(d.getDate() + offset);
  return d;
}

export async function lockInvoiceOrderCreation(tx: Parameters<Parameters<typeof db.transaction>[0]>[0], organizationId: string, orderId: string) {
  await tx.select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).for("update");
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice:${organizationId}:${orderId}`}))`);
}

export function buildOrderInvoiceFinancialSnapshot(order: any, lineItems: any[]) {
  const pricedLineItems = lineItems.map((lineItem: any) => ({
    lineItem,
    pricing: resolveOrderLineItemInvoicePricing(lineItem),
  }));
  const billablePricedLineItems = getBillableBundleRoots(pricedLineItems.map((item) => item.lineItem))
    .map((lineItem: any) => pricedLineItems.find((item) => item.lineItem.id === lineItem.id)!);
  const subtotalCents = billablePricedLineItems.reduce((sum: number, item: any) => sum + item.pricing.effectiveTotalCents, 0);
  const tax = Number(order.tax || '0');
  const taxCents = toCents(tax);
  const shippingCents = Number(order.shippingCents ?? 0) || 0;
  // The Order owns the aggregate commercial discount. Invoice rows remain a
  // faithful snapshot of the current billable charges; its header applies the
  // same discount that the canonical Order financial rollup applies.
  const discountCents = Math.max(0, toCents(order.discount));
  const totalCents = Math.max(0, subtotalCents - discountCents + taxCents + shippingCents);

  return {
    pricedLineItems,
    // This is the one customer-charge projection for an Order.  `pricedLineItems`
    // intentionally retains historical/cancelled rows for operational callers,
    // but an Invoice snapshot must never persist those rows as charges.
    billablePricedLineItems,
    subtotalCents,
    taxCents,
    shippingCents,
    discountCents,
    totalCents,
    subtotal: subtotalCents / 100,
    tax,
    total: totalCents / 100,
  };
}

function buildInvoiceLineItemSnapshots(invoiceId: string, pricedLineItems: Array<{ lineItem: any; pricing: any }>): InsertInvoiceLineItem[] {
  return pricedLineItems.map(({ lineItem: li, pricing }: any, idx: number) => ({
    invoiceId,
    orderLineItemId: li.id,
    productId: li.productId,
    productVariantId: li.productVariantId,
    productType: li.productType,
    name: li.name ?? null,
    sku: li.sku ?? null,
    description: li.description,
    width: li.width ? Number(li.width) : null,
    height: li.height ? Number(li.height) : null,
    quantity: pricing.quantity,
    sqft: li.sqft ? Number(li.sqft) : null,
    unitPrice: pricing.effectiveUnitPriceCents / 100,
    totalPrice: pricing.effectiveTotalCents / 100,
    unitPriceCents: pricing.effectiveUnitPriceCents,
    lineTotalCents: pricing.effectiveTotalCents,
    sortOrder: typeof li.sortOrder === 'number' ? li.sortOrder : idx,
    specsJson: li.specsJson as any,
    selectedOptions: li.selectedOptions as any,
    optionSelectionsJson: li.optionSelectionsJson ?? null,
    pbv2SnapshotJson: li.pbv2SnapshotJson ?? null,
    parentLineItemId: li.parentLineItemId ?? null,
    lineItemRole: li.lineItemRole ?? "standalone",
    childDisplayMode: li.childDisplayMode ?? "hidden",
    parentPriceMode: li.parentPriceMode ?? "sum_children",
    childCalculatedTotalCents: li.childCalculatedTotalCents ?? null,
  } as any));
}

export async function createInvoiceFromOrderInTransaction(
  tx: any,
  organizationId: string,
  orderId: string,
  userId: string,
  opts: {
    terms: string;
    customDueDate?: Date | null;
    invoiceCreationSource?: InvoiceCreationSource;
    billingMilestone?: BillingInvoiceMilestone | null;
    supplementalShipping?: { cents: number; baseInvoiceId: string };
  }
) {
    await lockInvoiceOrderCreation(tx, organizationId, orderId);

    // This low-level creator is still used by established UI/automation
    // adapters. Keep the one-active-invoice invariant here as well so a
    // compatibility caller cannot bypass the canonical order boundary.
    const activeInvoices: Invoice[] = await tx
      .select()
      .from(invoices)
      .where(and(
        eq(invoices.organizationId, organizationId),
        eq(invoices.orderId, orderId),
        ne(invoices.status, "void"),
      ))
      .limit(opts.supplementalShipping ? 2 : 1);
    const [existingActiveInvoice] = activeInvoices;
    const supplemental = opts.supplementalShipping;
    if (supplemental ? activeInvoices.length !== 1 || existingActiveInvoice?.id !== supplemental.baseInvoiceId ||
      existingActiveInvoice.billingMilestone === ORDER_SHIPPING_INVOICE_MILESTONE || existingActiveInvoice.shippingCents !== 0 ||
      !Number.isSafeInteger(supplemental.cents) || supplemental.cents <= 0 : !!existingActiveInvoice) {
      throw Object.assign(new Error("Order already has an active invoice."), { code: "INVOICE_ALREADY_EXISTS" });
    }

    // Fetch order & its line items
    const [order] = await tx.select().from(orders).where(and(eq(orders.id, orderId), eq(orders.organizationId, organizationId)));
    if (!order) throw new Error('Order not found');
    if (!order.customerId && !order.contactId) throw new Error("Select a customer or contact before creating an invoice.");
    const billingCustomer = !supplemental && order.customerId ? await resolveBillingCustomerForOrder(tx, {
      organizationId,
      order,
      actorUserId: userId,
    }) : null;
    const lineItems = supplemental ? [] : await tx.select().from(orderLineItems).where(scopedOrderLine(orderId, organizationId)).orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.id));

    // New-style Orders carry a frozen Job Number. The first Invoice has no
    // suffix; later independent invoices use the next ordinal. The per-order
    // advisory lock above serializes this calculation and creation.
    const orderJobNumber = Number((order as any).jobNumber);
    const hasSharedJobNumber = Number.isSafeInteger(orderJobNumber) && orderJobNumber > 0;
    const existingJobInvoices = hasSharedJobNumber
      ? await tx.select({ invoiceSequence: invoices.invoiceSequence })
        .from(invoices)
        .where(and(eq(invoices.organizationId, organizationId), eq(invoices.jobNumber, orderJobNumber)))
      : [];
    const invoiceSequence = hasSharedJobNumber
      ? Math.max(0, ...existingJobInvoices.map((row: any) => Number(row.invoiceSequence) || 0)) + 1
      : null;
    const legacyParts = hasSharedJobNumber ? null : await allocateDocumentNumber(organizationId, "invoice", tx);
    const invoiceNumber = hasSharedJobNumber ? orderJobNumber : legacyParts!.numberCore;
    const numberCore = hasSharedJobNumber ? orderJobNumber : legacyParts!.numberCore;
    const displayNumber = hasSharedJobNumber
      ? formatSharedInvoiceNumber(orderJobNumber, invoiceSequence!)
      : legacyParts!.displayNumber;
    const issueDate = new Date();
    // Accounting approval starts the payment clock. Preserve only an explicit
    // custom due date before approval; standard terms receive their due date
    // at the first accounting approval instead of at invoice creation.
    const dueDate = opts.terms === 'custom' ? opts.customDueDate || null : null;

    const financialSnapshot = buildOrderInvoiceFinancialSnapshot(supplemental
      ? { ...order, tax: '0', discount: '0', shippingCents: supplemental.cents } : order, lineItems);
    await assertBillableLinePrices(tx, organizationId, financialSnapshot.billablePricedLineItems.map(({ lineItem, pricing }) => ({
      ...lineItem, totalPrice: pricing.effectiveTotalCents / 100,
    })));
    // Replacement intake uses the same invoice engine but cannot issue a bill.
    const isRedo = !!order.redoRootOrderId;
    const noChargeRedo = order.redoDisposition === "no_customer_charge";
    if (noChargeRedo && financialSnapshot.totalCents !== 0) throw new Error("No-charge replacement must have a zero customer total.");

    const sourceOrderNumber = order.orderNumber ? parseInt(order.orderNumber, 10) || null : null;
    const invoiceInsert: InsertInvoice = {
      organizationId,
      invoiceNumber,
      jobNumber: hasSharedJobNumber ? orderJobNumber : null,
      invoiceSequence,
      displayNumber,
      numberCore,
      orderId: order.id,
      sourceOrderNumber: sourceOrderNumber as any, // Immutable snapshot — survives order deletion
      customerId: supplemental ? existingActiveInvoice!.customerId : billingCustomer?.customerId ?? null,
      contactId: supplemental ? existingActiveInvoice!.contactId : billingCustomer ? null : order.contactId,
      // An Order-backed invoice is live as soon as the Order exists. The
      // Order remains its commercial source; payment eligibility is derived
      // from the current balance, not a manual document-finalization step.
      status: isRedo ? 'draft' : 'billed',
      terms: opts.terms as any,
      customTerms: undefined,
      issueDate,
      issuedAt: isRedo ? null : issueDate,
      dueDate: dueDate || undefined,
      subtotal: financialSnapshot.subtotal.toFixed(2) as any,
      tax: financialSnapshot.tax.toFixed(2) as any,
      total: financialSnapshot.total.toFixed(2) as any,
      subtotalCents: financialSnapshot.subtotalCents,
      taxCents: financialSnapshot.taxCents,
      shippingCents: financialSnapshot.shippingCents,
      totalCents: financialSnapshot.totalCents,
      amountPaid: '0.00' as any,
      balanceDue: (financialSnapshot.totalCents / 100).toFixed(2) as any,
      currency: supplemental ? existingActiveInvoice!.currency : ((order as any)?.currency as any) || 'USD',
      notesPublic: undefined,
      notesInternal: undefined,
      createdByUserId: userId,
      syncStatus: 'pending',
      // Invoice creation is deliberately not QuickBooks queueing. Explicit
      // accounting approval is required before local accounting work exists.
      qbSyncStatus: 'not_synced' as any,
      modifiedAfterBilling: false as any,
      invoiceCreationSource: opts.invoiceCreationSource ?? 'manual',
      billingMilestone: supplemental ? ORDER_SHIPPING_INVOICE_MILESTONE : opts.billingMilestone ?? null,
    } as any; // cast due to extended schema types differences

    const [invoice] = await tx.insert(invoices).values(invoiceInsert as any).returning();
    stageInvoiceTransition({ organizationId, invoiceId: invoice.id, previous: null, next: invoice, origin: 'staff' });

    // The Order is the commercial authority and its linked Invoice is live
    // immediately.  This is an availability marker, not a payment or
    // fulfillment gate: terms and the immutable payment ledger still decide
    // what is due and whether any downstream work can proceed.
    await tx.update(orders).set({
      billingStatus: isRedo ? "not_ready" : "billed",
      updatedAt: new Date(),
    } as any).where(and(eq(orders.id, order.id), eq(orders.organizationId, organizationId)));

    if (billingCustomer) await writeContactAccountingPromotionAudit(tx, {
      organizationId,
      actorUserId: userId,
      orderId: order.id,
      invoiceId: invoice.id,
      customerId: billingCustomer.customerId,
      contactId: billingCustomer.contactId,
      resolution: billingCustomer.resolution,
      createdCustomerId: billingCustomer.createdCustomerId,
    });

    // Snapshot line items
    if (financialSnapshot.billablePricedLineItems.length) {
      const snapshotRows = buildInvoiceLineItemSnapshots(invoice.id, financialSnapshot.billablePricedLineItems);
      if (snapshotRows.length) {
        await tx.insert(invoiceLineItems).values(snapshotRows as any);
      }
    }

    return {
      ...invoice,
      accountingPromotion: !billingCustomer || billingCustomer.resolution === "existing_order_customer"
        ? null
        : {
            resolution: billingCustomer.resolution,
            customerId: billingCustomer.customerId,
            contactId: billingCustomer.contactId,
            createdCustomerId: billingCustomer.createdCustomerId,
            message: billingCustomer.message,
          },
    };
}

/**
 * The forward Order creation invariant. The historical function name remains
 * for compatibility with established callers; it creates a live, order-backed
 * receivable rather than a payment-blocking draft. The advisory lock serializes all
 * creation paths (direct, quote conversion, inbound, and assistant) without
 * imposing a new uniqueness migration on historical invoice data.
 */
export async function ensureOrderBackedInvoiceForOrderInTransaction(
  tx: any,
  input: {
    organizationId: string;
    orderId: string;
    actorUserId: string;
    terms?: string;
    customDueDate?: Date | null;
    source?: "order_created" | "quote_converted" | "inbound_order";
  },
) {
  await lockInvoiceOrderCreation(tx, input.organizationId, input.orderId);
  const [existing] = await tx
    .select()
    .from(invoices)
    .where(and(
      eq(invoices.organizationId, input.organizationId),
      eq(invoices.orderId, input.orderId),
      ne(invoices.status, "void"),
    ))
    .orderBy(asc(invoices.createdAt), asc(invoices.id))
    .limit(1);

  if (existing) return { invoice: existing, created: false };

  // Resolve terms at the canonical creation boundary; never rewrite existing invoices.
  const [billingOwner] = await tx.select({ paymentTerms: customers.paymentTerms })
    .from(orders).innerJoin(customers, and(eq(customers.id, orders.customerId), eq(customers.organizationId, orders.organizationId)))
    .where(and(eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
  const invoice = await createInvoiceFromOrderInTransaction(
    tx,
    input.organizationId,
    input.orderId,
    input.actorUserId,
    {
      terms: input.terms ?? resolveInvoicePaymentTerms({ customerPaymentTerms: billingOwner?.paymentTerms }),
      customDueDate: input.customDueDate ?? null,
      // The persisted enum intentionally has no separate system-created value.
      // Audit metadata records the actual creation path.
      invoiceCreationSource: "manual",
      billingMilestone: null,
    },
  );
  await tx.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId,
    actionType: "invoice_order_backed_created",
    entityType: "invoice",
    entityId: invoice.id,
    entityName: String(invoice.displayNumber || invoice.invoiceNumber),
    description: "Created the linked live invoice as part of Order creation.",
    newValues: { orderId: input.orderId, source: input.source ?? "order_created" } as any,
  } as any);
  return { invoice, created: true };
}

function invoiceSnapshotComparable(row: any) {
  return {
    orderLineItemId: row.orderLineItemId ?? null,
    productId: row.productId ?? null,
    productVariantId: row.productVariantId ?? null,
    productType: row.productType ?? null,
    name: row.name ?? null,
    sku: row.sku ?? null,
    description: row.description ?? null,
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    quantity: Number(row.quantity ?? 0),
    sqft: row.sqft == null ? null : Number(row.sqft),
    unitPriceCents: Number(row.unitPriceCents ?? 0),
    lineTotalCents: Number(row.lineTotalCents ?? 0),
    sortOrder: Number(row.sortOrder ?? 0),
    specsJson: row.specsJson ?? null,
    selectedOptions: row.selectedOptions ?? null,
    optionSelectionsJson: row.optionSelectionsJson ?? null,
    pbv2SnapshotJson: row.pbv2SnapshotJson ?? null,
    parentLineItemId: row.parentLineItemId ?? null,
    lineItemRole: row.lineItemRole ?? "standalone",
    childDisplayMode: row.childDisplayMode ?? "hidden",
    parentPriceMode: row.parentPriceMode ?? "sum_children",
    childCalculatedTotalCents: row.childCalculatedTotalCents == null ? null : Number(row.childCalculatedTotalCents),
  };
}

/**
 * Synchronizes the unambiguous native invoice that is commercially backed by
 * an editable Order. Historical imports and multiple legacy invoices remain
 * deliberately untouched.
 */
export async function synchronizeOrderBackedInvoiceFromOrderInTransaction(
  tx: any,
  input: { organizationId: string; orderId: string; actorUserId?: string | null; requireDiscountParity?: boolean;
    requireInvoiceParity?: boolean; requireShippingOnlyParity?: boolean },
) {
  await lockInvoiceOrderCreation(tx, input.organizationId, input.orderId);
  const [order] = await tx.select().from(orders).where(and(
    eq(orders.id, input.orderId),
    eq(orders.organizationId, input.organizationId),
  )).limit(1);
  if (!order) return { status: "order_not_found" as const };

  const linkedInvoices = await tx.select().from(invoices).where(and(
    eq(invoices.organizationId, input.organizationId),
    eq(invoices.orderId, input.orderId),
    ne(invoices.status, "void"),
  )).orderBy(asc(invoices.createdAt), asc(invoices.id));
  if (linkedInvoices.length !== 1 || linkedInvoices[0]?.billingMilestone === ORDER_SHIPPING_INVOICE_MILESTONE) {
    return { status: "not_editable" as const, invoiceId: linkedInvoices[0]?.id ?? null,
      reason: input.requireDiscountParity ? orderDiscountInvoiceBlocker({ liveInvoiceCount: linkedInvoices.length }) : undefined };
  }

  let invoice = linkedInvoices[0]!;
  if (input.requireDiscountParity || input.requireInvoiceParity) {
    await lockInvoicePaymentContext(tx, input.organizationId, [invoice.id]);
    await tx.execute(sql`select id from ${invoices} where ${invoices.id} = ${invoice.id} and ${invoices.organizationId} = ${input.organizationId} for update`);
    [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).limit(1);
    if (!invoice) return { status: "not_editable" as const, reason: "Invoice changed while saving. Reload and try again." };
  }
  if (String((invoice as any).importSource || "").toLowerCase() === "quickbooks") {
    return { status: "not_editable" as const, invoiceId: invoice.id,
      reason: input.requireDiscountParity ? orderDiscountInvoiceBlocker({ liveInvoiceCount: 1, invoice }) : undefined };
  }
  if (input.requireInvoiceParity && invoice.lockedReason) {
    return { status: "not_editable" as const, invoiceId: invoice.id,
      reason: "This Invoice is locked and cannot be rewritten by a fulfillment method change." };
  }
  const lineItems = await tx.select().from(orderLineItems).where(scopedOrderLine(order.id, input.organizationId)).orderBy(asc(orderLineItems.sortOrder), asc(orderLineItems.id));
  const snapshot = buildOrderInvoiceFinancialSnapshot(order, lineItems);
  // Replace the persisted live snapshot from the same billable projection
  // that produced the header. Do not leak retained operational history into
  // customer-facing Invoice rows.
  const desiredRows = buildInvoiceLineItemSnapshots(invoice.id, snapshot.billablePricedLineItems);
  const existingRows: (typeof invoiceLineItems.$inferSelect)[] = await tx.select().from(invoiceLineItems).where(scopedInvoiceLine(invoice.id, input.organizationId)).orderBy(asc(invoiceLineItems.sortOrder), asc(invoiceLineItems.orderLineItemId), asc(invoiceLineItems.id));
  // A later Order rename must not replace the heading captured on an issued Invoice.
  if (invoice.issuedAt || invoice.lastSentAt || invoice.status !== "draft") {
    const existingBySource = new Map(existingRows.map(row => [row.orderLineItemId, row]));
    for (const row of desiredRows) {
      const previous = existingBySource.get(row.orderLineItemId ?? null);
      if (!previous || previous.specsJson?.customTitle === row.specsJson?.customTitle) continue;
      const specs = { ...row.specsJson };
      if (previous.specsJson?.customTitle !== undefined) specs.customTitle = previous.specsJson.customTitle;
      else delete specs.customTitle;
      row.specsJson = Object.keys(specs).length ? specs : previous.specsJson == null ? null : {};
    }
  }
  const lineSnapshotsChanged = JSON.stringify(existingRows.map(invoiceSnapshotComparable)) !== JSON.stringify(desiredRows.map(invoiceSnapshotComparable));
  if (lineSnapshotsChanged) {
    const existingBySource = new Map(existingRows.map(row => [row.orderLineItemId, row.lineTotalCents]));
    await assertBillableLinePrices(tx, input.organizationId, snapshot.billablePricedLineItems
      .filter(({ lineItem, pricing }) => existingBySource.get(lineItem.id) !== pricing.effectiveTotalCents)
      .map(({ lineItem, pricing }) => ({ ...lineItem, totalPrice: pricing.effectiveTotalCents / 100 })));
  }
  if (input.requireDiscountParity || input.requireShippingOnlyParity) {
    const [paymentRows, creditApplications, sourceCredits, refunds] = await Promise.all([
      tx.select().from(payments).where(and(eq(payments.invoiceId, invoice.id), eq(payments.organizationId, input.organizationId))),
      tx.select({ id: customerAccountCreditApplications.id }).from(customerAccountCreditApplications).where(and(eq(customerAccountCreditApplications.invoiceId, invoice.id), eq(customerAccountCreditApplications.organizationId, input.organizationId))).limit(1),
      tx.select({ id: customerAccountCredits.id }).from(customerAccountCredits).where(and(eq(customerAccountCredits.sourceInvoiceId, invoice.id), eq(customerAccountCredits.organizationId, input.organizationId))).limit(1),
      tx.select({ id: stripeRefundRequests.id }).from(stripeRefundRequests).where(and(eq(stripeRefundRequests.invoiceId, invoice.id), eq(stripeRefundRequests.organizationId, input.organizationId))).limit(1),
    ]);
    const reason = orderDiscountInvoiceBlocker({ liveInvoiceCount: 1, invoice,
      hasAppliedPayment: paymentRows.some((row: any) => hasAppliedInvoicePayment(row)),
      hasCreditHistory: creditApplications.length > 0 || sourceCredits.length > 0,
      hasRefundHistory: refunds.length > 0,
      lineSnapshotsChanged: input.requireDiscountParity && lineSnapshotsChanged,
    });
    if (reason) return { status: "not_editable" as const, invoiceId: invoice.id, reason };
  }
  if (input.requireShippingOnlyParity && (lineSnapshotsChanged ||
    Number(invoice.subtotalCents) !== snapshot.subtotalCents || Number(invoice.taxCents) !== snapshot.taxCents ||
    Number(invoice.totalCents) - Number(invoice.shippingCents) !== snapshot.totalCents - snapshot.shippingCents)) {
    return { status: "not_editable" as const, invoiceId: invoice.id, reason: "The original invoice charges differ from the Order. Bill shipping separately." };
  }
  const financialChanged =
    Number((invoice as any).subtotalCents ?? 0) !== snapshot.subtotalCents ||
    Number((invoice as any).taxCents ?? 0) !== snapshot.taxCents ||
    Number((invoice as any).shippingCents ?? 0) !== snapshot.shippingCents ||
    Number((invoice as any).totalCents ?? 0) !== snapshot.totalCents;
  if (!lineSnapshotsChanged && !financialChanged) return { status: "unchanged" as const, invoice };

  const paymentRows = await tx.select().from(payments).where(and(
    eq(payments.invoiceId, invoice.id),
    eq(payments.organizationId, input.organizationId),
  ));
  const nextInvoice = {
    ...invoice,
    status: String(invoice.status || "").toLowerCase() === "draft" && !order.redoRootOrderId ? "billed" : invoice.status,
    totalCents: snapshot.totalCents,
  };
  const financialState = {
    ...computeInvoiceFinancialState(nextInvoice, paymentRows as any),
    // Synchronizing replacement specs never authorizes issuance or settlement.
    ...(order.redoRootOrderId && invoice.status === "draft" ? { status: "draft" } : {}),
  };
  if (financialState.amountPaidCents > 0) {
    // Keep settled invoice/payment history immutable without rolling back the
    // authorised Order correction that revealed the commercial delta.
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId,
      userId: input.actorUserId ?? null,
      actionType: "order_paid_invoice_adjustment_required",
      entityType: "invoice",
      entityId: invoice.id,
      entityName: String(invoice.displayNumber || invoice.invoiceNumber),
      description: "An Order correction changed the commercial snapshot after payment; create an adjustment or additional invoice instead of rewriting settled invoice history.",
      oldValues: { invoiceTotalCents: invoice.totalCents, amountPaidCents: financialState.amountPaidCents } as any,
      newValues: { orderSnapshotTotalCents: snapshot.totalCents, amountPaidCents: financialState.amountPaidCents, reconciliationState: "PAID_INVOICE_ADJUSTMENT_REQUIRED" } as any,
    } as any);
    return { status: "paid_invoice_adjustment_required" as const, invoiceId: invoice.id };
  }

  await retireInvoicePaymentSessions(tx, { organizationId: input.organizationId, invoiceId: invoice.id, expectedVersion: Number(invoice.invoiceVersion || 1) });
  if (lineSnapshotsChanged) {
    await tx.delete(invoiceLineItems).where(scopedInvoiceLine(invoice.id, input.organizationId));
    if (desiredRows.length) await tx.insert(invoiceLineItems).values(desiredRows as any);
  }
  const hasQuickBooksLink = Boolean(String((invoice as any).qbInvoiceId || (invoice as any).externalAccountingId || "").trim());
  const nextInvoiceVersion = Number((invoice as any).invoiceVersion || 1) + 1;
  // Billing ownership is written only by the guarded, audited owner transition.
  // A line/price recalculation must not silently retarget a sent or exported
  // legacy Invoice whose stored owner differs from its Order.
  const [updated] = await tx.update(invoices).set({
    subtotal: snapshot.subtotal.toFixed(2),
    tax: snapshot.tax.toFixed(2),
    total: snapshot.total.toFixed(2),
    subtotalCents: snapshot.subtotalCents,
    taxCents: snapshot.taxCents,
    shippingCents: snapshot.shippingCents,
    totalCents: snapshot.totalCents,
    amountPaid: centsToDecimalString(financialState.amountPaidCents),
    balanceDue: centsToDecimalString(financialState.amountDueCents),
    status: financialState.status as any,
    invoiceVersion: nextInvoiceVersion,
    accountingUpdatedAt: new Date(),
    ...accountingApprovalRevocationPatch(invoice as any),
    // Local Order truth remains current, but an already-synced QuickBooks
    // invoice must never be silently mutated outside the explicit accounting
    // workflow.
    ...(hasQuickBooksLink ? { qbSyncStatus: "needs_resync", qbLastError: null, modifiedAfterBilling: true } : {}),
    updatedAt: new Date(),
  } as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
  stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id, previous: invoice, next: updated, origin: 'system' });
  await tx.insert(auditLogs).values({
    organizationId: input.organizationId,
    userId: input.actorUserId ?? null,
    actionType: "invoice_order_backed_synchronized",
    entityType: "invoice",
    entityId: invoice.id,
    entityName: String(invoice.displayNumber || invoice.invoiceNumber),
    description: "Synchronized a live Order-backed invoice from its canonical commercial snapshot.",
    oldValues: { subtotalCents: invoice.subtotalCents, taxCents: invoice.taxCents, shippingCents: invoice.shippingCents, totalCents: invoice.totalCents } as any,
    newValues: { subtotalCents: snapshot.subtotalCents, taxCents: snapshot.taxCents, shippingCents: snapshot.shippingCents, totalCents: snapshot.totalCents, amountPaidCents: financialState.amountPaidCents, amountDueCents: financialState.amountDueCents, status: financialState.status, lineSnapshotsChanged, quickBooksNeedsResync: hasQuickBooksLink } as any,
  } as any);
  if (getInvoiceAccountingApprovalState(invoice as any) === 'approved') {
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.actorUserId ?? null, actionType: 'invoice_accounting_approval_revoked', entityType: 'invoice', entityId: invoice.id, entityName: String(invoice.displayNumber || invoice.invoiceNumber), description: 'Accounting approval was revoked because the Order-backed invoice commercial snapshot changed.', oldValues: { approvedAccountingVersion: invoice.accountingApprovedVersion } as any, newValues: { currentAccountingVersion: nextInvoiceVersion, trigger: 'order_backed_invoice_synchronization' } as any } as any);
  }
  return { status: "updated" as const, invoice: updated };
}

export async function synchronizeOrderBackedInvoiceFromOrder(input: { organizationId: string; orderId: string; actorUserId?: string | null }) {
  return withOperationalEventScope(() => db.transaction((tx) => synchronizeOrderBackedInvoiceFromOrderInTransaction(tx, input)), { origin: 'system' });
}

async function createInvoiceFromOrderImpl(
  organizationId: string,
  orderId: string,
  userId: string,
  opts: { terms: string; customDueDate?: Date | null }
) {
  return withOperationalEventScope(() => db.transaction(async (tx) => {
    return createInvoiceFromOrderInTransaction(tx, organizationId, orderId, userId, opts);
  }), { origin: 'staff' }).catch((error) => {
    if (isDocumentNumberUniqueViolation(error)) throw toDocumentNumberConflictError(error);
    throw error;
  });
}

export async function createInvoiceFromOrder(
  orderId: string,
  userId: string,
  opts: { terms: string; customDueDate?: Date | null }
): Promise<any>;
export async function createInvoiceFromOrder(
  organizationId: string,
  orderId: string,
  userId: string,
  opts: { terms: string; customDueDate?: Date | null }
): Promise<any>;
export async function createInvoiceFromOrder(
  a: string,
  b: string,
  c: string | { terms: string; customDueDate?: Date | null },
  d?: { terms: string; customDueDate?: Date | null }
): Promise<any> {
  // Back-compat for legacy call sites: createInvoiceFromOrder(orderId, userId, opts)
  if (d === undefined) {
    const orderId = a;
    const userId = b;
    const opts = c as { terms: string; customDueDate?: Date | null };

    const [order] = await db.select({ organizationId: orders.organizationId }).from(orders).where(eq(orders.id, orderId));
    if (!order) throw new Error('Order not found');
    return createInvoiceFromOrderImpl(order.organizationId, orderId, userId, opts);
  }

  const organizationId = a;
  const orderId = b;
  const userId = c as string;
  const opts = d;
  return createInvoiceFromOrderImpl(organizationId, orderId, userId, opts);
}

export type CanonicalSafeInvoiceDraftPatch = {
  terms?: "due_on_receipt" | "net_15" | "net_30" | "net_45" | "custom";
  customDueDate?: Date | null;
  notesPublic?: string;
};

/** Canonical, non-financial draft edit boundary shared by reviewed callers. */
export async function updateInvoiceSafeDraftCanonical(input: {
  organizationId: string;
  invoiceId: string;
  userId: string;
  patch: CanonicalSafeInvoiceDraftPatch;
}) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice:${input.organizationId}:${input.invoiceId}`}))`);
    const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId))).limit(1);
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { code: "INVOICE_NOT_FOUND" });
    if (String(invoice.status || "").toLowerCase() !== "draft") throw Object.assign(new Error("Only draft invoices can be edited."), { code: "INVOICE_NOT_EDITABLE" });
    if (String((invoice as any).importSource || "").toLowerCase() === "quickbooks") throw Object.assign(new Error("Imported QuickBooks invoices are read-only."), { code: "INVOICE_IMPORTED_READ_ONLY" });
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (input.patch.terms !== undefined) updates.terms = input.patch.terms;
    if (input.patch.customDueDate !== undefined) {
      await retireInvoicePaymentSessions(tx, { organizationId: input.organizationId, invoiceId: invoice.id, expectedVersion: Number(invoice.invoiceVersion || 1) });
      updates.dueDate = input.patch.customDueDate;
      updates.accountingUpdatedAt = new Date();
      updates.invoiceVersion = Number((invoice as any).invoiceVersion || 1) + 1;
      Object.assign(updates, accountingApprovalRevocationPatch(invoice as any));
      if (String((invoice as any).qbInvoiceId || (invoice as any).externalAccountingId || '').trim()) updates.qbSyncStatus = 'needs_resync';
    }
    if (input.patch.notesPublic !== undefined) updates.notesPublic = input.patch.notesPublic;
    if (Object.keys(updates).length === 1) throw Object.assign(new Error("Provide at least one safe draft field to update."), { code: "INVOICE_PATCH_EMPTY" });
    const [updated] = await tx.update(invoices).set(updates as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.userId, actionType: "invoice_draft_updated", entityType: "invoice", entityId: invoice.id, entityName: String(invoice.invoiceNumber), description: "Updated safe draft invoice details through the canonical Invoice operation.", oldValues: { terms: invoice.terms, dueDate: invoice.dueDate, notesPublic: invoice.notesPublic } as any, newValues: { terms: updated.terms, dueDate: updated.dueDate, notesPublic: updated.notesPublic } as any } as any);
    if (input.patch.customDueDate !== undefined && getInvoiceAccountingApprovalState(invoice as any) === 'approved') {
      await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.userId, actionType: 'invoice_accounting_approval_revoked', entityType: 'invoice', entityId: invoice.id, entityName: String(invoice.displayNumber || invoice.invoiceNumber), description: 'Accounting approval was revoked because the QuickBooks due date changed.', oldValues: { approvedAccountingVersion: invoice.accountingApprovedVersion } as any, newValues: { currentAccountingVersion: Number((invoice as any).invoiceVersion || 1) + 1, trigger: 'invoice_due_date_updated' } as any } as any);
    }
    return { previous: invoice, updated };
  });
}

type CanonicalInvoiceSendMarkerInput = {
  organizationId: string;
  invoiceId: string;
  userId: string;
  via?: "email" | "manual" | "portal";
  bulk?: boolean;
};

export type MarkInvoicesSentCanonicalResult = {
  selected: number;
  marked: number;
  skipped: Array<{ invoiceId: string; reason: string; code: string }>;
};

export async function markInvoiceSentCanonicalInTransaction(tx: any, input: CanonicalInvoiceSendMarkerInput) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice:${input.organizationId}:${input.invoiceId}`}))`);
  const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId))).limit(1);
  if (!invoice) throw Object.assign(new Error("Invoice not found"), { code: "INVOICE_NOT_FOUND" });
  const status = String(invoice.status || "").toLowerCase();
  if (String((invoice as any).importSource || "").toLowerCase() === "quickbooks") throw Object.assign(new Error("Imported QuickBooks invoices are read-only."), { code: "INVOICE_IMPORTED_READ_ONLY" });
  const now = new Date();
  const via = input.via ?? "manual";
  const nextStatus = ["void", "paid", "partially_paid", "credit"].includes(status) ? status : "sent";
  const invoiceVersion = Number((invoice as any).invoiceVersion || 1);
  const [updated] = await tx.update(invoices).set({ status: nextStatus as any, lastSentAt: now, lastSentVersion: invoiceVersion, lastSentVia: via, updatedAt: now } as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
  stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id, previous: invoice, next: updated, origin: 'staff' });
  await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.userId, actionType: "invoice_marked_sent", entityType: "invoice", entityId: invoice.id, entityName: String(invoice.invoiceNumber), description: "Marked invoice as sent through the canonical Invoice operation.", newValues: { via, invoiceVersion, source: input.bulk ? "bulk" : "single" } as any } as any);
  return updated;
}

/** Canonical status-only send marker; never changes payment or financial state. */
export async function markInvoiceSentCanonical(input: CanonicalInvoiceSendMarkerInput) {
  return withOperationalEventScope(() => db.transaction((tx) => markInvoiceSentCanonicalInTransaction(tx, input)), { origin: 'staff' });
}

/**
 * Bounded bulk adapter for the canonical send marker. Each row retains the
 * same checkpoint and audit semantics as a single manual mark; expected
 * stale-selection failures are reported without fabricating an email event.
 */
export async function markInvoicesSentCanonical(input: {
  organizationId: string;
  invoiceIds: string[];
  userId: string;
  via?: "email" | "manual" | "portal";
}, transaction?: import('./operations').StaffOperationTransaction): Promise<MarkInvoicesSentCanonicalResult> {
  const invoiceIds = Array.from(new Set(input.invoiceIds.map((id) => String(id || "").trim()).filter(Boolean))).sort();
  if (!invoiceIds.length) throw Object.assign(new Error("Select at least one invoice to mark as sent."), { code: "INVOICE_SELECTION_REQUIRED" });

  const mark = async (tx: import('./operations').StaffOperationTransaction) => {
    const skipped: MarkInvoicesSentCanonicalResult["skipped"] = [];
    let marked = 0;
    for (const invoiceId of invoiceIds) {
      try {
        await markInvoiceSentCanonicalInTransaction(tx, { ...input, invoiceId, bulk: true });
        marked += 1;
      } catch (error: any) {
        if (error?.code === "INVOICE_NOT_FOUND" || error?.code === "INVOICE_IMPORTED_READ_ONLY") {
          skipped.push({ invoiceId, reason: error.message, code: error.code });
          continue;
        }
        throw error;
      }
    }
    return { selected: invoiceIds.length, marked, skipped };
  };
  return transaction ? mark(transaction) : withOperationalEventScope(() => db.transaction(mark), { origin: 'staff' });
}

/** Appends an internal-only billing note without touching workflow or payment state. */
export async function appendInvoiceInternalNoteCanonical(input: { organizationId: string; invoiceId: string; userId: string; note: string }) {
  return withOperationalEventScope(() => db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice:${input.organizationId}:${input.invoiceId}`}))`);
    const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId))).limit(1);
    if (!invoice) throw Object.assign(new Error("Invoice not found"), { code: "INVOICE_NOT_FOUND" });
    if (String(invoice.status || "").toLowerCase() === "void") throw Object.assign(new Error("Void invoices cannot be updated."), { code: "INVOICE_NOT_EDITABLE" });
    const note = input.note.trim();
    if (!note) throw Object.assign(new Error("An invoice note is required."), { code: "INVOICE_NOTE_REQUIRED" });
    const previous = String(invoice.notesInternal || "").trim();
    const notesInternal = previous ? `${previous}\n${note}` : note;
    const [updated] = await tx.update(invoices).set({ notesInternal, updatedAt: new Date() } as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
    stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id, previous: invoice, next: updated, origin: 'staff' });
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.userId, actionType: "invoice_internal_note_added", entityType: "invoice", entityId: invoice.id, entityName: String(invoice.invoiceNumber), description: "Added an internal invoice note through the canonical Invoice operation.", newValues: { noteLength: note.length } as any } as any);
    return { previousNotesInternal: invoice.notesInternal ?? null, updated };
  }), { origin: 'staff' });
}

export async function getInvoiceWithRelations(id: string, organizationId?: string) {
  const [invoice] = await db.select().from(invoices).where(and(eq(invoices.id, id), organizationId === undefined ? undefined : eq(invoices.organizationId, organizationId)));
  if (!invoice) return null;
  const customerContext = await getCanonicalInvoiceCustomerContext({
    organizationId: invoice.organizationId,
    invoiceId: id,
  });
  if (!customerContext) return null;
  const storedLineItems = await db.select().from(invoiceLineItems).where(eq(invoiceLineItems.invoiceId, id))
    .orderBy(asc(invoiceLineItems.sortOrder), asc(invoiceLineItems.createdAt), asc(invoiceLineItems.id));
  // Product identity is presentation enrichment only. An invoice snapshot must
  // remain readable when a historical source line/product is gone or a
  // presentation query encounters a schema/runtime mismatch.
  let lineItems: any[] = storedLineItems as any[];
  try {
    lineItems = await hydrateInvoiceLineItemsWithProductIdentity({
      organizationId: invoice.organizationId,
      lineItems: storedLineItems as any,
    });
  } catch (error: any) {
    console.warn("[InvoiceLinePresentation] enrichment failed; using invoice snapshots", {
      invoiceId: id,
      organizationId: invoice.organizationId,
      message: String(error?.message || error),
    });
  }
  const paymentRows = await db
    .select()
    .from(payments)
    .where(and(eq(payments.invoiceId, id), eq(payments.organizationId, (invoice as any).organizationId)));
  const sendTracking = await getInvoiceSendStatus(id);
  return {
    invoice: { ...customerContext.invoice, ...sendTracking },
    customer: customerContext.customer,
    contact: customerContext.contact,
    billingParty: customerContext.billingParty,
    customerContext,
    lineItems,
    payments: paymentRows,
  };
}

export async function applyPayment(invoiceId: string, userId: string, data: { amount: number; method: string; notes?: string }) {
  const result = await withOperationalEventScope(() => db.transaction(async (tx) => {
    const rel = await getInvoiceWithRelations(invoiceId);
    if (!rel) throw new Error('Invoice not found');
    const { invoice } = rel;
    if (isImportedHistoricalInvoice(invoice)) throw new Error('Record imported A/R payments through the canonical staff payment operation.');
    const currentFinancialState = computeInvoiceFinancialState(invoice as any, rel.payments as any);
    const paymentEligibility = getInvoiceFinancialPaymentEligibility({
      invoiceStatus: invoice.status,
      remainingCents: currentFinancialState.amountDueCents,
    });
    if (!paymentEligibility.payable) throw new Error(paymentEligibility.blockedReason || 'Invoice cannot accept payment');
    if (toCents(data.amount) > currentFinancialState.amountDueCents) throw new Error('Overpayment not allowed');

    const paymentInsert: InsertPayment = {
      invoiceId,
      // orgId enforced on all payment rows
      organizationId: (invoice as any).organizationId,
      provider: 'manual' as any,
      status: 'succeeded' as any,
      currency: (invoice as any).currency || 'USD',
      amount: data.amount,
      amountCents: toCents(data.amount),
      method: data.method as any,
      notes: data.notes,
      note: data.notes,
      paidAt: new Date() as any,
      createdByUserId: userId,
      syncStatus: 'pending',
    } as any;
    const [payment] = await tx.insert(payments).values(paymentInsert as any).returning();

    // Recalculate totals
    const paymentRows = await tx
      .select()
      .from(payments)
      .where(and(eq(payments.invoiceId, invoiceId), eq(payments.organizationId, (invoice as any).organizationId)));
    const nextFinancialState = computeInvoiceFinancialState(invoice as any, paymentRows as any);

    const amountPaid = centsToDecimalString(nextFinancialState.amountPaidCents);
    const balanceDue = centsToDecimalString(nextFinancialState.amountDueCents);
    const newStatus = nextFinancialState.status as any;

    const [updated] = await tx.update(invoices).set({
      amountPaid,
      balanceDue,
      status: newStatus,
      updatedAt: new Date(),
    }).where(eq(invoices.id, invoiceId)).returning();
    stageInvoiceTransition({ organizationId: String((invoice as any).organizationId), invoiceId, previous: invoice, next: updated, origin: 'staff' });

    return {
      payment,
      organizationId: String((invoice as any).organizationId),
      orderId: (invoice as any).orderId ? String((invoice as any).orderId) : null,
      becamePaid: String(newStatus).toLowerCase() === 'paid',
    };
  }), { origin: 'staff' });

  if (result.becamePaid && result.orderId) {
    const { applyWorkflowStatusPillFailSoft } = await import('./services/workflowStatusPillService');
    await applyWorkflowStatusPillFailSoft({
      organizationId: result.organizationId,
      orderId: result.orderId,
      triggerKey: 'payment_received',
      actorUserId: userId,
      actorUserName: 'System',
      source: 'system',
      reason: 'Invoice paid',
      metadata: { invoiceId, paymentId: result.payment.id },
    });
  }

  return result.payment;
}

export const assistantManualPaymentMethodValues = ["cash", "check", "wire", "bank_transfer", "other"] as const;
export type AssistantManualPaymentMethod = typeof assistantManualPaymentMethodValues[number];
export type CanonicalInternalManualPaymentMethod = AssistantManualPaymentMethod | "ach";

/**
 * Canonical assistant boundary for internal/manual payment recording. It is
 * intentionally separate from provider flows: it cannot call EPS, the portal,
 * or a card/ACH processor, and it uses the payment provider idempotency key
 * already protected by a tenant-scoped unique index.
 */
type CanonicalManualPaymentInput = {
  organizationId: string;
  invoiceId: string;
  userId: string;
  amount: number;
  method: CanonicalInternalManualPaymentMethod;
  paidAt?: Date;
  notes?: string;
  idempotencyKey: string;
  source?: "ui" | "assistant";
  reference?: string;
};
export function recordManualPaymentCanonical(input: CanonicalManualPaymentInput) {
  return withOperationalEventScope(() => db.transaction(tx => recordManualPaymentInTransaction(input, tx)), { origin: 'staff' });
}
export async function recordManualPaymentInTransaction(input: CanonicalManualPaymentInput, tx: import('./operations').StaffOperationTransaction) {
  if (!Number.isFinite(input.amount) || toCents(input.amount) <= 0) {
    throw Object.assign(new Error("Payment amount must be greater than zero."), { code: "PAYMENT_AMOUNT_INVALID" });
  }
  const allowedMethods = input.source === "ui" ? [...assistantManualPaymentMethodValues, "ach"] : [...assistantManualPaymentMethodValues];
  if (!allowedMethods.includes(input.method)) {
    throw Object.assign(new Error("This payment method is not available for assistant payment recording."), { code: "PAYMENT_METHOD_NOT_ALLOWED" });
  }

  const result = await (async () => {
    const [reviewedInvoice] = await tx.select({ invoiceVersion: invoices.invoiceVersion }).from(invoices)
      .where(and(eq(invoices.organizationId, input.organizationId), eq(invoices.id, input.invoiceId))).limit(1);
    await lockInvoicePaymentContext(tx, input.organizationId, [input.invoiceId]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`manual-payment-key:${input.organizationId}:${input.idempotencyKey}`}))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment:${input.organizationId}:${input.invoiceId}`}))`);
    const [existing] = await tx.select().from(payments).where(and(
      eq(payments.organizationId, input.organizationId),
      eq(payments.provider, "manual"),
      eq(payments.providerIdempotencyKey, input.idempotencyKey),
    )).limit(1);
    if (existing) {
      if (existing.invoiceId !== input.invoiceId || Number(existing.amountCents || 0) !== toCents(input.amount) || String(existing.method) !== input.method ||
        (existing.notes ?? '') !== (input.notes?.trim() ?? '') || ((existing.metadata as { reference?: string } | null)?.reference ?? '') !== (input.reference ?? '') ||
        (input.paidAt && existing.paidAt?.getTime() !== input.paidAt.getTime())) {
        throw Object.assign(new Error("The idempotency key was already used for a different payment request."), { code: "IDEMPOTENCY_KEY_CONFLICT" });
      }
      const [existingInvoice] = await tx.select().from(invoices).where(and(eq(invoices.id, existing.invoiceId), eq(invoices.organizationId, input.organizationId))).limit(1);
      return { payment: existing, becamePaid: String(existingInvoice?.status || "").toLowerCase() === "paid", orderId: existingInvoice?.orderId ? String(existingInvoice.orderId) : null, reused: true };
    }

    const [invoice] = await tx.select().from(invoices).where(and(
      eq(invoices.id, input.invoiceId),
      eq(invoices.organizationId, input.organizationId),
    )).limit(1);
    if (!invoice) throw Object.assign(new Error("Invoice not found."), { code: "INVOICE_NOT_FOUND" });
    if (invoice.invoiceVersion !== reviewedInvoice?.invoiceVersion) {
      throw Object.assign(new Error("Invoice changed while recording payment. Review the current billing owner and try again."), {
        code: "INVOICE_PAYMENT_CONTEXT_CHANGED", statusCode: 409,
      });
    }
    const importedBlock = importedReceivablePaymentBlockReason(invoice);
    if (importedBlock) throw Object.assign(new Error(importedBlock), { code: 'INVOICE_NOT_PAYABLE', statusCode: 409 });
    if (isImportedHistoricalInvoice(invoice)) {
      const [owner] = await tx.select({ id: customers.id }).from(customers)
        .where(and(eq(customers.organizationId, input.organizationId), eq(customers.id, invoice.customerId || ''))).limit(1);
      if (!owner) throw Object.assign(new Error('Verify the imported invoice customer before taking payment.'), { code: 'INVOICE_NOT_PAYABLE', statusCode: 409 });
    }

    if (invoice.orderId) {
      const [order] = await tx.select().from(orders).where(and(eq(orders.id, invoice.orderId), eq(orders.organizationId, input.organizationId))).limit(1);
      if (!order) throw Object.assign(new Error("The invoice order is unavailable."), { code: "ORDER_NOT_FOUND" });
      if (isImportedHistoricalInvoice(invoice) && order.customerId !== invoice.customerId) {
        throw Object.assign(new Error('The approved imported invoice customer differs from its linked Order owner.'), { code: 'INVOICE_NOT_PAYABLE', statusCode: 409 });
      }
      if (isCanceledOrder(order)) throw Object.assign(new Error("Cancelled orders cannot receive payments."), { code: "ORDER_CANCELLED" });
    }

    const paymentRows = await tx.select().from(payments).where(and(eq(payments.invoiceId, invoice.id), eq(payments.organizationId, input.organizationId)));
    const financialState = computeInvoiceFinancialState(invoice as any, paymentRows as any);
    const paymentEligibility = getInvoiceFinancialPaymentEligibility({
      invoiceStatus: invoice.status,
      remainingCents: financialState.amountDueCents,
    });
    if (!paymentEligibility.payable) {
      throw Object.assign(new Error(paymentEligibility.blockedReason || "This invoice cannot receive a manual payment."), { code: "INVOICE_NOT_PAYABLE" });
    }
    const amountCents = toCents(input.amount);
    if (financialState.amountDueCents <= 0 || amountCents > financialState.amountDueCents) {
      throw Object.assign(new Error("Overpayment not allowed."), { code: "OVERPAYMENT_NOT_ALLOWED" });
    }

    const [payment] = await tx.insert(payments).values({
      organizationId: input.organizationId,
      invoiceId: invoice.id,
      provider: "manual",
      providerIdempotencyKey: input.idempotencyKey,
      status: "succeeded",
      currency: (invoice as any).currency || "USD",
      amount: input.amount,
      amountCents,
      method: input.method,
      notes: input.notes?.trim() || null,
      note: input.notes?.trim() || null,
      paidAt: input.paidAt ?? new Date(),
      createdByUserId: input.userId,
      syncStatus: isImportedHistoricalInvoice(invoice) && invoice.importSource?.trim().toLowerCase() !== 'quickbooks' ? 'skipped' : 'pending',
      metadata: {
        source: `${input.source ?? "assistant"}_manual_payment`,
        ...(input.reference ? { reference: input.reference } : {}),
        ...(isImportedHistoricalInvoice(invoice) && invoice.importSource?.trim().toLowerCase() === 'quickbooks'
          ? { quickBooksImportedReceivable: true } : {}),
      },
    } as any).returning();
    const nextRows = [...paymentRows, payment] as any;
    const nextState = computeInvoiceFinancialState(invoice as any, nextRows);
    const [updated] = await tx.update(invoices).set({
      amountPaid: centsToDecimalString(nextState.amountPaidCents),
      balanceDue: centsToDecimalString(nextState.amountDueCents),
      status: nextState.status as any,
      updatedAt: new Date(),
    }).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
    stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id, previous: invoice, next: updated, origin: 'staff' });
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId, userId: input.userId, actionType: "manual_payment_recorded",
      entityType: "payment", entityId: payment.id, entityName: String(invoice.invoiceNumber),
      description: "Recorded an internal manual payment through the canonical Payment operation.",
      newValues: { invoiceId: invoice.id, amountCents, method: input.method, source: input.source ?? "assistant", reference: input.reference ?? null } as any,
    } as any);
    return { payment, becamePaid: String(nextState.status).toLowerCase() === "paid", orderId: !isImportedHistoricalInvoice(invoice) && invoice.orderId ? String(invoice.orderId) : null, reused: false };
  })();

  // An idempotency replay must not immediately undo a deliberate staff reopen.
  // Only the newly committed manual payment is a reconciliation trigger.
  if (result.becamePaid && result.orderId && !result.reused) {
    const orderId = result.orderId;
    afterOperationalCommit(async () => {
    const { applyWorkflowStatusPillFailSoft } = await import('./services/workflowStatusPillService');
    await applyWorkflowStatusPillFailSoft({
      organizationId: input.organizationId, orderId, triggerKey: 'payment_received', actorUserId: input.userId,
      actorUserName: 'System', source: 'system', reason: 'Invoice paid', metadata: { invoiceId: input.invoiceId, paymentId: result.payment.id },
    });
    const { reconcileOrderAutoCloseFailSoft } = await import('./services/orderAutoCloseService');
    await reconcileOrderAutoCloseFailSoft({
      organizationId: input.organizationId,
      orderId,
      actorUserId: input.userId,
      actorUserName: 'System',
      source: 'manual_payment',
      metadata: { invoiceId: input.invoiceId, paymentId: result.payment.id },
    });
    });
  }
  return result.payment;
}

/** Canonical internal note boundary; it never changes payment or invoice state. */
export async function appendPaymentNoteCanonical(input: { organizationId: string; paymentId: string; userId: string; note: string }) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`payment-note:${input.organizationId}:${input.paymentId}`}))`);
    const [payment] = await tx.select().from(payments).where(and(eq(payments.id, input.paymentId), eq(payments.organizationId, input.organizationId))).limit(1);
    if (!payment) throw Object.assign(new Error("Payment not found."), { code: "PAYMENT_NOT_FOUND" });
    const trimmed = input.note.trim();
    if (!trimmed) throw Object.assign(new Error("A payment note is required."), { code: "PAYMENT_NOTE_REQUIRED" });
    const previous = String(payment.notes ?? payment.note ?? "").trim();
    const notes = previous ? `${previous}\n${trimmed}` : trimmed;
    const [updated] = await tx.update(payments).set({ notes, note: notes, updatedAt: new Date() }).where(and(eq(payments.id, payment.id), eq(payments.organizationId, input.organizationId))).returning();
    await tx.insert(auditLogs).values({ organizationId: input.organizationId, userId: input.userId, actionType: "payment_note_added", entityType: "payment", entityId: payment.id, entityName: payment.id, description: "Added an internal payment note through the canonical Payment operation.", newValues: { noteLength: trimmed.length } as any } as any);
    return { previousNotes: payment.notes ?? payment.note ?? null, updated };
  });
}

export async function markInvoiceSent(id: string) {
  return withOperationalEventScope(() => db.transaction(async (tx) => {
    const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id)).for('update');
    if (!inv) throw new Error('Invoice not found');
    if (inv.status !== 'draft') return inv;
    const [updated] = await tx.update(invoices).set({ status: 'sent', updatedAt: new Date() }).where(eq(invoices.id, id)).returning();
    stageInvoiceTransition({ organizationId: inv.organizationId, invoiceId: id, previous: inv, next: updated, origin: 'system' });
    return updated;
  }), { origin: 'system' });
}

/** Rebuild an invoice rollup inside the payment mutation's transaction. */
export async function reconcileInvoicePaymentStateInTransaction(input: {
  tx: any;
  organizationId: string;
  invoiceId: string;
}) {
  const [invoice] = await input.tx.select().from(invoices).where(and(
    eq(invoices.id, input.invoiceId),
    eq(invoices.organizationId, input.organizationId),
  )).limit(1);
  if (!invoice) return null;
  const paymentRows = await input.tx.select().from(payments).where(and(
    eq(payments.invoiceId, input.invoiceId),
    eq(payments.organizationId, input.organizationId),
  ));
  const financialState = computeInvoiceFinancialState(invoice as any, paymentRows as any);
  let status = financialState.status;
  const isImportedFromQuickBooks = isImportedHistoricalInvoice(invoice);
  if (!isImportedFromQuickBooks && status !== 'paid' && invoice.dueDate && new Date(invoice.dueDate) < new Date()) status = 'overdue';
  if (status === invoice.status && toCents(invoice.amountPaid ?? 0) === financialState.amountPaidCents &&
      toCents(invoice.balanceDue ?? 0) === financialState.amountDueCents) {
    return { updated: invoice, invoice, status };
  }
  const [updated] = await input.tx.update(invoices).set({
    amountPaid: centsToDecimalString(financialState.amountPaidCents),
    balanceDue: centsToDecimalString(financialState.amountDueCents),
    status,
    updatedAt: new Date(),
  }).where(and(eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId))).returning();
  stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: input.invoiceId, previous: invoice, next: updated, origin: 'system' });
  return { updated, invoice, status };
}

/** Soft-void a manual payment and rebuild its invoice rollup atomically. */
type VoidManualPaymentInput = {
  organizationId: string;
  invoiceId: string;
  paymentId: string;
  userId: string;
};
export async function voidManualPaymentCanonical(input: VoidManualPaymentInput) {
  return withOperationalEventScope(() => db.transaction(tx => voidManualPaymentCanonicalInTransaction(input, tx)), { origin: 'staff' });
}
export async function voidManualPaymentCanonicalInTransaction(input: VoidManualPaymentInput, tx: import('./operations').StaffOperationTransaction) {
    await lockInvoicePaymentContext(tx, input.organizationId, [input.invoiceId]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-rollup:${input.invoiceId}`}))`);
    const [invoice] = await tx.select({ id: invoices.id, invoiceNumber: invoices.invoiceNumber }).from(invoices).where(and(
      eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId),
    )).limit(1);
    if (!invoice) throw Object.assign(new Error("Invoice not found."), { code: "INVOICE_NOT_FOUND" });
    const [payment] = await tx.select().from(payments).where(and(
      eq(payments.id, input.paymentId), eq(payments.invoiceId, input.invoiceId), eq(payments.organizationId, input.organizationId),
    )).limit(1);
    if (!payment) throw Object.assign(new Error("Payment not found."), { code: "PAYMENT_NOT_FOUND" });
    if (String((payment as any).provider || "").toLowerCase() !== "manual") {
      throw Object.assign(new Error("Only manual payments can be voided here."), { code: "PAYMENT_VOID_NOT_ALLOWED" });
    }
    if (payment.metadata?.quickBooksImportedReceivable === true || payment.metadata?.quickBooksTenderSubmission ||
      payment.metadata?.quickBooksAllocationSubmission || (payment.customerPaymentBatchId && (
        payment.externalAccountingId || payment.syncStatus === 'synced' || payment.metadata?.quickBooksReceivableTender === true))) {
      throw Object.assign(new Error('Review the QuickBooks Payment before reversing this allocation.'), {
        code: 'PAYMENT_VOID_NOT_ALLOWED', statusCode: 409,
      });
    }
    const now = new Date();
    const alreadyVoided = String((payment as any).status || "").toLowerCase() === "voided";
    const [updatedPayment] = alreadyVoided ? [payment] : await tx.update(payments).set({
      status: "voided",
      canceledAt: now,
      metadata: {
        ...(((payment as any).metadata && typeof (payment as any).metadata === "object") ? (payment as any).metadata : {}),
        voidedAt: now.toISOString(),
        voidedByUserId: input.userId,
      } as any,
      updatedAt: now,
    } as any).where(and(eq(payments.id, payment.id), eq(payments.organizationId, input.organizationId))).returning();
    const reconciled = await reconcileInvoicePaymentStateInTransaction({ tx, organizationId: input.organizationId, invoiceId: input.invoiceId });
    if (!alreadyVoided) {
      await tx.insert(auditLogs).values({
        organizationId: input.organizationId, userId: input.userId, actionType: "manual_payment_voided",
        entityType: "payment", entityId: payment.id, entityName: String(invoice.invoiceNumber),
        description: "Manual payment voided through the canonical Payment operation.",
        oldValues: { status: payment.status, amountCents: Number((payment as any).amountCents || 0) } as any,
        newValues: { status: "voided", voidedAt: now.toISOString() } as any,
      } as any);
    }
    return { payment: updatedPayment, invoice: reconciled?.updated ?? null };
}

export async function refreshInvoiceStatus(id: string, options?: {
  reconcileOrderAutoClose?: boolean;
  actorUserId?: string | null;
  actorUserName?: string | null;
  source?: string;
}, transaction?: import('./operations').StaffOperationTransaction, organizationId?: string) {
  const refresh = async (tx: import('./operations').StaffOperationTransaction) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-rollup:${id}`}))`);
    const [invoice] = await tx.select({ organizationId: invoices.organizationId }).from(invoices).where(and(eq(invoices.id, id), organizationId ? eq(invoices.organizationId, organizationId) : undefined)).limit(1);
    if (!invoice) return null;
    const result = await reconcileInvoicePaymentStateInTransaction({ tx, organizationId: invoice.organizationId, invoiceId: id });
  if (!result) return null;
  const { updated, invoice: prior, status } = result;
  if (status === 'paid' && prior.orderId && !isImportedHistoricalInvoice(prior)) afterOperationalCommit(async () => {
    const { applyWorkflowStatusPillFailSoft } = await import('./services/workflowStatusPillService');
    await applyWorkflowStatusPillFailSoft({
      organizationId: prior.organizationId, orderId: prior.orderId!,
      triggerKey: 'payment_received', actorUserId: prior.createdByUserId, actorUserName: 'System',
      source: 'system', reason: 'Invoice paid', metadata: { invoiceId: id },
    });
    if (options?.reconcileOrderAutoClose) {
      const { reconcileOrderAutoCloseFailSoft } = await import('./services/orderAutoCloseService');
      await reconcileOrderAutoCloseFailSoft({
        organizationId: prior.organizationId,
        orderId: prior.orderId!,
        actorUserId: options.actorUserId ?? null,
        actorUserName: options.actorUserName ?? 'System',
        source: options.source ?? 'invoice_payment_reconciliation',
        metadata: { invoiceId: id },
      });
    }
  });
  return updated;
  };
  return transaction ? refresh(transaction) : withOperationalEventScope(() => db.transaction(refresh), { origin: 'system' });
}

// Placeholder QuickBooks sync queueing
export async function queueInvoiceForSync(id: string) {
  await db.update(invoices).set({ syncStatus: 'pending', updatedAt: new Date() }).where(eq(invoices.id, id));
}
export async function queuePaymentForSync(id: string) {
  await db.update(payments).set({ syncStatus: 'pending', updatedAt: new Date() }).where(eq(payments.id, id));
}
