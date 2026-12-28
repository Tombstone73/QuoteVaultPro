import { approvedImportedArSql } from '../lib/historicalArAuthoritySql';
import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { importedHistoricalInvoiceSql } from '../lib/historicalArAuthoritySql';
import { randomUUID } from "node:crypto";
import { claimQuickBooksSyncLease, releaseQuickBooksSyncLease } from './quickBooksSyncLease';
import { previousGroupedPaymentError, quickBooksTenderBlockingReason, readQuickBooksTenderBlockingReason } from './quickBooksTenderEligibility';
import { db as defaultDb } from "../db";
import type { StaffOperationTransaction } from '../operations';
const db = defaultDb;
import { withOperationalEventScope } from './operationalDependencyEvents';
import { stageInvoiceTimestampChange } from './invoiceOperationalDependencies';
import { paymentMethodFilterKey, staffPaymentMethodDefinitions } from '@shared/paymentMethodCatalog';
import { auditLogs, customers, invoices, oauthConnections, payments } from "../../shared/schema";
import { getInvoiceQuickBooksApprovalEligibility, isInvoiceApprovedForAccounting } from '../lib/invoiceAccountingApproval';
import {
  getValidAccessTokenForOrganization,
  isQuickBooksReauthRequiredForOrganization,
  syncSingleInvoiceToQuickBooksForOrganization,
  syncSinglePaymentToQuickBooksForOrganization,
  verifyPendingZeroDollarQuickBooksInvoice,
} from "../quickbooksService";
import {
  INVOICE_UNSYNCED_STATUSES,
  PAYMENT_FAILED_STATUSES,
  PAYMENT_UNSYNCED_STATUSES,
  type QuickBooksSyncQueueState,
  type QuickBooksSyncQueueView,
  invoiceQueueState,
} from "./quickbooksSyncQueueState";
import {
  getQuickBooksSyncQueueTotalPages,
  normalizeQuickBooksSyncQueueListFilters,
  type QuickBooksSyncQueueEligibilityFilter,
  type QuickBooksSyncQueueListFilters,
  type QuickBooksSyncQueueSort,
} from './quickbooksSyncQueueList';

export type QuickBooksSyncQueueCounts = {
  invoices: { unsynced: number; pending: number; failed: number; synced: number };
  payments: { unsynced: number; pending: number; failed: number; synced: number };
  nextEligibleCounts: { invoices: number; payments: number };
  settleWindowMinutes: number;
  stabilityWindowMs: number;
};

export type QuickBooksSyncWorkerRunResult = {
  settleWindowMinutes: number;
  stabilityWindowMs: number;
  ignoreSettleWindow: boolean;
  ignoreStabilityWindow: boolean;
  invoices: { attempted: number; succeeded: number; failed: number };
  payments: { attempted: number; succeeded: number; failed: number };
};

export type QuickBooksSyncQueueItem = {
  id: string;
  resourceType: 'invoice' | 'payment';
  displayNumber: string;
  customerName: string | null;
  amountCents: number;
  qbInvoiceId: string | null;
  lastQbSyncedVersion: number | null;
  lastQbSyncedAt: Date | null;
  paymentMethods: string[];
  paymentReference: string | null;
  receiptId: string | null;
  status: string;
  syncStatus: string;
  queueState: QuickBooksSyncQueueState;
  accountingUpdatedAt: Date;
  eligible: boolean;
  canTransmit: boolean;
  canManualForce: boolean;
  eligibility: QuickBooksSyncQueueEligibilityFilter;
  ineligibleReason: string | null;
  lastError: string | null;
};

export type { QuickBooksSyncQueueView } from "./quickbooksSyncQueueState";

export type QuickBooksSelectedSyncResult = {
  requested: number;
  synced: number;
  failed: number;
  skipped: number;
  rejected: number;
  results: Array<{ id: string; resourceType: 'invoice' | 'payment'; outcome: 'synced' | 'failed' | 'skipped' | 'rejected'; reason: string | null }>;
};

export type QuickBooksEnqueueSelectedResult = {
  requested: number;
  queued: number;
  skipped: number;
  rejected: number;
  results: Array<{ id: string; resourceType: 'invoice' | 'payment'; outcome: 'queued' | 'skipped' | 'rejected'; reason: string | null }>;
};

export const DEFAULT_QB_SYNC_STABILITY_WINDOW_MS = 30 * 60 * 1000;

const TERMINAL_INVOICE_STATUSES = ['void', 'canceled', 'cancelled'];

function isQuickBooksInvoiceExportableStatus(status: unknown): boolean {
  return !TERMINAL_INVOICE_STATUSES.includes(String(status ?? '').trim().toLowerCase());
}

/**
 * Retire pre-policy/stale local queue state without touching QuickBooks. A
 * pending initial sync is meaningful only while its Invoice remains approved.
 */
async function dequeueUnapprovedInitialInvoiceSyncs(organizationId: string): Promise<number> {
  const retired = await withOperationalEventScope(async () => {
  const rows = await db
    .update(invoices)
    .set({ qbSyncStatus: 'not_synced', qbLastError: null, syncStatus: 'pending', syncError: null, updatedAt: new Date() } as any)
    .where(and(
      eq(invoices.organizationId, organizationId),
      eq(invoices.qbSyncStatus, 'pending'),
      sql`coalesce(${invoices.qbInvoiceId}, '') = ''`,
      sql`coalesce(${invoices.externalAccountingId}, '') = ''`,
      sql`(${invoices.accountingApprovedAt} is null or ${invoices.accountingApprovalRevokedAt} is not null or ${invoices.accountingApprovedVersion} is distinct from ${invoices.invoiceVersion})`,
    ))
    .returning({ id: invoices.id, displayNumber: invoices.displayNumber, invoiceNumber: invoices.invoiceNumber,
      status: invoices.status, isHistorical: invoices.isHistorical });
  rows.forEach(row => stageInvoiceTimestampChange({ organizationId, invoiceId: row.id,
    status: row.status, isHistorical: row.isHistorical, origin: 'worker' }));
  return rows;
  }, { origin: 'worker' });

  if (retired.length) {
    await db.insert(auditLogs).values(retired.map((invoice) => ({
      organizationId,
      userId: null,
      userName: 'qb_queue_worker',
      actionType: 'quickbooks_invoice_queue_dequeued_unapproved',
      entityType: 'invoice',
      entityId: invoice.id,
      entityName: String(invoice.displayNumber || invoice.invoiceNumber),
      description: 'Removed unapproved initial Invoice sync work from the local QuickBooks queue without provider activity.',
      newValues: { reason: 'INVOICE_NOT_APPROVED', queueState: 'unsynced' } as any,
      createdAt: new Date(),
    } as any)));
  }
  return retired.length;
}

function toOneLineHumanMessage(input: unknown, maxLen = 220): string {
  const text = String(input || "")
    .replace(/\s+/g, " ")
    .replace(/\u0000/g, "")
    .trim();
  if (!text) return "QuickBooks sync failed";
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function getQuickBooksSyncStabilityWindowMs(): number {
  const explicit = Number(process.env.QUICKBOOKS_SYNC_STABILITY_WINDOW_MS);
  if (Number.isFinite(explicit) && explicit >= 0) return explicit;

  const legacyMinutes = Number(process.env.QB_SYNC_SETTLE_WINDOW_MINUTES);
  if (Number.isFinite(legacyMinutes) && legacyMinutes >= 0) {
    return legacyMinutes * 60 * 1000;
  }

  return DEFAULT_QB_SYNC_STABILITY_WINDOW_MS;
}

export function isAccountingUpdatedBeforeQuickBooksStabilityCutoff(accountingUpdatedAt: Date, now: Date, stabilityWindowMs: number): boolean {
  return accountingUpdatedAt.getTime() <= now.getTime() - Math.max(0, stabilityWindowMs);
}

// Compatibility export: its value is now explicitly the accounting clock.
export const isUpdatedBeforeQuickBooksStabilityCutoff = isAccountingUpdatedBeforeQuickBooksStabilityCutoff;

function cutoffDate({ now, stabilityWindowMs, ignoreStabilityWindow }: { now: Date; stabilityWindowMs: number; ignoreStabilityWindow: boolean }) {
  if (ignoreStabilityWindow) return now;
  const ms = Math.max(0, stabilityWindowMs);
  return new Date(now.getTime() - ms);
}

export async function listQuickBooksConnectedOrganizationIds(): Promise<string[]> {
  const rows = await db
    .selectDistinct({ organizationId: oauthConnections.organizationId })
    .from(oauthConnections)
    .where(eq(oauthConnections.provider, "quickbooks" as any));

  return rows.map((r) => String(r.organizationId));
}

const managedImportedPaymentSql = sql`coalesce((
  ${approvedImportedArSql} and lower(btrim(${invoices.importSource})) = 'quickbooks'
  and (${payments.metadata}->>'quickBooksImportedReceivable' = 'true' or ${payments.customerPaymentBatchId} is not null)
), false)`;
function automaticTenderEligible(batchId: ReturnType<typeof sql>, status: ReturnType<typeof sql>, metadata: ReturnType<typeof sql>) {
  return sql`(${batchId} is null or (${status} = 'pending' and coalesce(
    ${metadata}->>'quickBooksReceivableTender' = 'true' or ${metadata}->>'quickBooksBatchQueued' = 'true', false)
    and not exists (select 1 from payments tender_sibling where tender_sibling.customer_payment_batch_id = ${batchId}
      and (tender_sibling.external_accounting_id is not null or tender_sibling.sync_status <> 'pending'))))`;
}
const tenderBlockingReason = quickBooksTenderBlockingReason(sql`${payments.customerPaymentBatchId}`, sql`${payments.organizationId}`);
const paymentAutomaticTenderEligible = automaticTenderEligible(sql`${payments.customerPaymentBatchId}`, sql`${payments.syncStatus}`, sql`${payments.metadata}`);
const paymentAccountingReadySql = sql`case when ${payments.customerPaymentBatchId} is not null then ${tenderBlockingReason} = '' else (
  (${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovalRevokedAt} is null
    and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion}) or ${managedImportedPaymentSql}
) end`;

export async function getQuickBooksSyncQueueCountsForOrg(params: {
  organizationId: string;
  settleWindowMinutes?: number;
  stabilityWindowMs?: number;
}): Promise<QuickBooksSyncQueueCounts> {
  const { organizationId } = params;
  const stabilityWindowMs = params.stabilityWindowMs ?? (
    typeof params.settleWindowMinutes === "number"
      ? Math.max(0, params.settleWindowMinutes) * 60 * 1000
      : getQuickBooksSyncStabilityWindowMs()
  );
  const settleWindowMinutes = Math.round(stabilityWindowMs / 60_000);
  const now = new Date();
  const cutoff = cutoffDate({ now, stabilityWindowMs, ignoreStabilityWindow: false });
  const approvedInvoice = sql`${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovalRevokedAt} is null and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion}`;
  const linkedInvoice = sql`coalesce(${invoices.qbInvoiceId}, ${invoices.externalAccountingId}, '') <> ''`;
  const invoiceUnsynced = and(
    inArray(invoices.qbSyncStatus, INVOICE_UNSYNCED_STATUSES as any),
    sql`lower(${invoices.status}) not in ('void', 'canceled', 'cancelled')`,
    or(approvedInvoice, linkedInvoice),
  );
  const paymentQueuePrerequisites = sql`
    lower(${payments.status}) in ('succeeded', 'captured')
    and coalesce(${invoices.qbInvoiceId}, '') <> ''
    and ${paymentAccountingReadySql}
    and ${paymentAutomaticTenderEligible}
  `;
  const paymentUnsynced = and(
    isNull(payments.externalAccountingId),
    or(
      and(
        inArray(payments.syncStatus, PAYMENT_UNSYNCED_STATUSES as any),
        sql`lower(${payments.status}) in ('succeeded', 'captured')`,
      ),
      and(eq(payments.syncStatus, 'pending'), sql`not (${paymentQueuePrerequisites})`),
    ),
  );
  // Pending is only queued after the related invoice is a valid QuickBooks
  // receivable. Before then it remains visible as blocked unsynced work.
  const paymentQueued = and(isNull(payments.externalAccountingId), eq(payments.syncStatus, 'pending'), paymentQueuePrerequisites);
  const paymentFailed = and(isNull(payments.externalAccountingId), inArray(payments.syncStatus, PAYMENT_FAILED_STATUSES as any));
  const paymentSynced = or(isNotNull(payments.externalAccountingId), eq(payments.syncStatus, 'synced'));

  const [invoiceCounts] = await db
    .select({
      unsynced: sql<number>`coalesce(sum(case when ${invoiceUnsynced} then 1 else 0 end), 0)::int`,
      pending: sql<number>`coalesce(sum(case when ${eq(invoices.qbSyncStatus, 'pending')} and (${approvedInvoice} or ${linkedInvoice}) then 1 else 0 end), 0)::int`,
      failed: sql<number>`coalesce(sum(case when ${invoices.qbSyncStatus} in ('failed','verification_pending') and (${approvedInvoice} or ${linkedInvoice}) then 1 else 0 end), 0)::int`,
      synced: sql<number>`coalesce(sum(case when ${eq(invoices.qbSyncStatus, 'synced')} then 1 else 0 end), 0)::int`,
      eligible: sql<number>`sum(case when ${invoices.qbSyncStatus} in ('pending','failed') and lower(${invoices.status}) not in ('void', 'canceled', 'cancelled') and ${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovalRevokedAt} is null and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion} and ${invoices.accountingUpdatedAt} <= ${cutoff} then 1 else 0 end)::int`,
    })
    .from(invoices)
    .where(and(
      eq(invoices.organizationId, organizationId),
      sql`not (${importedHistoricalInvoiceSql})`,
    ));

  const [paymentCounts] = await db
    .select({
      unsynced: sql<number>`coalesce(sum(case when ${paymentUnsynced} then 1 else 0 end), 0)::int`,
      pending: sql<number>`coalesce(sum(case when ${paymentQueued} then 1 else 0 end), 0)::int`,
      failed: sql<number>`coalesce(sum(case when ${paymentFailed} then 1 else 0 end), 0)::int`,
      synced: sql<number>`coalesce(sum(case when ${paymentSynced} then 1 else 0 end), 0)::int`,
      eligible: sql<number>`sum(case when ${payments.syncStatus} in ('pending','failed') and ${payments.accountingUpdatedAt} <= ${cutoff} and lower(${payments.status}) in ('succeeded','captured') and coalesce(${invoices.qbInvoiceId}, '') <> '' and ${paymentAutomaticTenderEligible} and ${paymentAccountingReadySql} then 1 else 0 end)::int`,
    })
    .from(payments)
    .innerJoin(invoices, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, invoices.organizationId)))
    .where(and(
      eq(payments.organizationId, organizationId),
      sql`not (${importedHistoricalInvoiceSql}) or ${managedImportedPaymentSql}`,
    ));

  return {
    settleWindowMinutes,
    stabilityWindowMs,
    invoices: { unsynced: Number(invoiceCounts?.unsynced || 0), pending: Number(invoiceCounts?.pending || 0), failed: Number(invoiceCounts?.failed || 0), synced: Number(invoiceCounts?.synced || 0) },
    payments: { unsynced: Number(paymentCounts?.unsynced || 0), pending: Number(paymentCounts?.pending || 0), failed: Number(paymentCounts?.failed || 0), synced: Number(paymentCounts?.synced || 0) },
    nextEligibleCounts: { invoices: Number(invoiceCounts?.eligible || 0), payments: Number(paymentCounts?.eligible || 0) },
  };
}

export async function runQuickBooksSyncWorkerForOrg(params: {
  organizationId: string;
  settleWindowMinutes?: number;
  stabilityWindowMs?: number;
  limitPerRun: number;
  ignoreSettleWindow?: boolean;
  ignoreStabilityWindow?: boolean;
  includeFailed?: boolean;
  log?: boolean;
}): Promise<QuickBooksSyncWorkerRunResult> {
  const {
    organizationId,
    limitPerRun,
    ignoreSettleWindow = false,
    ignoreStabilityWindow = ignoreSettleWindow,
    includeFailed = true,
    log = false,
  } = params;
  const stabilityWindowMs = params.stabilityWindowMs ?? (
    typeof params.settleWindowMinutes === "number"
      ? Math.max(0, params.settleWindowMinutes) * 60 * 1000
      : getQuickBooksSyncStabilityWindowMs()
  );
  const settleWindowMinutes = Math.round(stabilityWindowMs / 60_000);

  const now = new Date();
  // Reconcile any stale local initial-sync work before considering provider
  // execution. This has no QuickBooks side effect and preserves synced rows.
  const dequeuedUnapproved = await dequeueUnapprovedInitialInvoiceSyncs(organizationId);
  // A worker run is always automatic.  Manual force-sync has its own bounded
  // endpoint and may not leak into background processing.
  const cutoff = cutoffDate({ now, stabilityWindowMs, ignoreStabilityWindow: false });
  const invoiceStatuses = includeFailed ? ["pending", "failed"] : ["pending"];
  const paymentStatuses = includeFailed ? ["pending", "failed"] : ["pending"];

  // Query eligible items first. IMPORTANT: do not call QuickBooks at all if nothing is eligible.
  const eligibleInvoices = await db
    .select({ id: invoices.id, invoiceVersion: invoices.invoiceVersion, totalCents: invoices.totalCents, qbInvoiceId: invoices.qbInvoiceId, syncedAt: invoices.syncedAt, lastQbSyncedVersion: invoices.lastQbSyncedVersion })
    .from(invoices)
    .where(
      and(
        eq(invoices.organizationId, organizationId),
        inArray(invoices.qbSyncStatus, invoiceStatuses as any),
        sql`lower(${invoices.status}) not in ('void', 'canceled', 'cancelled')`,
        sql`${invoices.accountingApprovedAt} is not null and ${invoices.accountingApprovalRevokedAt} is null and ${invoices.accountingApprovedVersion} = ${invoices.invoiceVersion}`,
        sql`${invoices.accountingUpdatedAt} <= ${cutoff}`
      )
    )
    .orderBy(asc(invoices.accountingUpdatedAt))
    .limit(Math.max(0, limitPerRun));

  const eligiblePayments = await db
    .select({ id: payments.id, batchId: payments.customerPaymentBatchId })
    .from(payments)
    .innerJoin(invoices, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, invoices.organizationId)))
    .where(
      and(
        eq(payments.organizationId, organizationId),
        inArray(payments.syncStatus, paymentStatuses as any),
        sql`${payments.accountingUpdatedAt} <= ${cutoff}`,
        sql`lower(${payments.status}) in ('succeeded','captured')`,
        sql`coalesce(${invoices.qbInvoiceId}, '') <> ''`,
        isNull(payments.externalAccountingId),
        paymentAutomaticTenderEligible,
        paymentAccountingReadySql
      )
    )
    .orderBy(asc(payments.accountingUpdatedAt))
    .limit(Math.max(0, limitPerRun));

  if (eligibleInvoices.length === 0 && eligiblePayments.length === 0) {
    return {
      settleWindowMinutes,
      stabilityWindowMs,
      ignoreSettleWindow,
      ignoreStabilityWindow: false,
      invoices: { attempted: 0, succeeded: 0, failed: 0 },
      payments: { attempted: 0, succeeded: 0, failed: 0 },
    };
  }

  if (log) {
    console.log(`[QB Queue] start org=${organizationId} ignoreStability=${ignoreStabilityWindow} cutoff=${cutoff.toISOString()} inv=${eligibleInvoices.length} pay=${eligiblePayments.length} dequeuedUnapproved=${dequeuedUnapproved}`);
  }

  const result: QuickBooksSyncWorkerRunResult = {
    settleWindowMinutes,
    stabilityWindowMs,
    ignoreSettleWindow,
    ignoreStabilityWindow: false,
    invoices: { attempted: 0, succeeded: 0, failed: 0 },
    payments: { attempted: 0, succeeded: 0, failed: 0 },
  };

  const reauth = await isQuickBooksReauthRequiredForOrganization(organizationId);
  if (reauth.needsReauth) {
    if (log) {
      console.log(`[QB Queue] skip org=${organizationId} needs_reauth`);
    }
    return result;
  }

  // Ensure QB connected only once we have work to do.
  const token = await getValidAccessTokenForOrganization(organizationId);
  if (!token) {
    const reauthAfter = await isQuickBooksReauthRequiredForOrganization(organizationId);
    if (reauthAfter.needsReauth) {
      if (log) {
        console.log(`[QB Queue] skip org=${organizationId} needs_reauth`);
      }
      return result;
    }

    if (log) {
      console.log(`[QB Queue] deferred org=${organizationId} not-connected; retained local queue work`);
    }

    return result;
  }

  // Invoices
  for (const row of eligibleInvoices) {
    const invoiceId = String(row.id);
    const leaseOwner = `automatic:${randomUUID()}`;
    if (!await claimQuickBooksSyncLease({ organizationId, resourceType: 'invoice', resourceId: invoiceId, leaseOwner })) continue;
    result.invoices.attempted += 1;

    try {
      const qb = await syncSingleInvoiceToQuickBooksForOrganization(organizationId, invoiceId);
      const committed = await withOperationalEventScope(async () => {
      const rows = await db
        .update(invoices)
        .set({
          qbInvoiceId: qb.qbInvoiceId,
          externalAccountingId: qb.qbInvoiceId,
          qbSyncStatus: "synced",
          qbLastError: null,
          syncStatus: "synced",
          syncError: null,
          syncedAt: new Date(),
          lastQbSyncedVersion: qb.invoiceVersion,
          updatedAt: new Date(),
        } as any)
        .where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId), eq(invoices.invoiceVersion, qb.invoiceVersion)))
        .returning({ id: invoices.id, status: invoices.status, isHistorical: invoices.isHistorical });
      rows.forEach(row => stageInvoiceTimestampChange({ organizationId, invoiceId: row.id,
        status: row.status, isHistorical: row.isHistorical, origin: 'worker' }));
      return rows;
      }, { origin: 'worker' });
      if (!committed.length) throw new Error('Invoice changed during QuickBooks reconciliation. Review and approve the current revision before retrying.');

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: null,
          userName: "qb_queue_worker",
          actionType: "invoice_qb_sync_worker",
          entityType: "invoice",
          entityId: invoiceId,
          entityName: String(invoiceId),
          description: "QuickBooks invoice sync succeeded (worker)",
          newValues: { qbInvoiceId: qb.qbInvoiceId, invoiceVersion: qb.invoiceVersion, localTotalCents: row.totalCents, previousQbInvoiceId: row.qbInvoiceId, previousSyncedAt: row.syncedAt, previousQbSyncedVersion: row.lastQbSyncedVersion, verifiedQuickBooks: qb.verifiedQuickBooks ?? null } as any,
          createdAt: new Date(),
        } as any);
      } catch {}

      result.invoices.succeeded += 1;
    } catch (e: any) {
      const msg = toOneLineHumanMessage(e?.message || e);
      await withOperationalEventScope(async () => {
      const rows = await db
        .update(invoices)
        .set({
          qbSyncStatus: e?.code === 'QB_ZERO_INVOICE_READBACK_PENDING' ? "verification_pending" : "failed",
          qbLastError: msg,
          syncStatus: e?.code === 'QB_ZERO_INVOICE_READBACK_PENDING' ? "pending" : "error",
          syncError: msg,
          updatedAt: new Date(),
        } as any)
        .where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId), eq(invoices.invoiceVersion, row.invoiceVersion)))
        .returning({ id: invoices.id, status: invoices.status, isHistorical: invoices.isHistorical });
      rows.forEach(changed => stageInvoiceTimestampChange({ organizationId, invoiceId: changed.id,
        status: changed.status, isHistorical: changed.isHistorical, origin: 'worker' }));
      }, { origin: 'worker' });

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: null,
          userName: "qb_queue_worker",
          actionType: "invoice_qb_sync_failed",
          entityType: "invoice",
          entityId: invoiceId,
          entityName: String(invoiceId),
          description: "QuickBooks invoice sync failed (worker)",
          newValues: { error: msg } as any,
          createdAt: new Date(),
        } as any);
      } catch {}

      result.invoices.failed += 1;
    } finally {
      await releaseQuickBooksSyncLease({ organizationId, resourceType: 'invoice', resourceId: invoiceId, leaseOwner }).catch(() => undefined);
    }
  }

  // Payments
  const attemptedBatches = new Set<string>();
  for (const row of eligiblePayments) {
    if (row.batchId && attemptedBatches.has(row.batchId)) continue;
    if (row.batchId) attemptedBatches.add(row.batchId);
    const paymentId = String(row.id);
    const leaseOwner = `automatic:${randomUUID()}`;
    if (!await claimQuickBooksSyncLease({ organizationId, resourceType: 'payment', resourceId: paymentId, leaseOwner })) continue;
    result.payments.attempted += 1;

    try {
      const qb = await syncSinglePaymentToQuickBooksForOrganization(organizationId, paymentId);
      await db
        .update(payments)
        .set({
          externalAccountingId: qb.qbPaymentId,
          syncStatus: "synced",
          syncError: null,
          syncedAt: new Date(),
          updatedAt: new Date(),
        } as any)
        .where(and(eq(payments.organizationId, organizationId), eq(payments.id, paymentId), isNull(payments.externalAccountingId)));

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: null,
          userName: "qb_queue_worker",
          actionType: "quickbooks.payment.sync.succeeded",
          entityType: "payment",
          entityId: paymentId,
          entityName: String(paymentId),
          description: "QuickBooks payment sync succeeded (worker)",
          newValues: { qbPaymentId: qb.qbPaymentId } as any,
          createdAt: new Date(),
        } as any);
      } catch {}

      result.payments.succeeded += 1;
    } catch (e: any) {
      if (e?.code === 'QB_TENDER_BUSY') { result.payments.attempted -= 1; continue; }
      const msg = toOneLineHumanMessage(e?.message || e);
      await db
        .update(payments)
        .set({
          syncStatus: "failed",
          syncError: msg,
          updatedAt: new Date(),
        } as any)
        .where(and(eq(payments.organizationId, organizationId), eq(payments.id, paymentId), isNull(payments.externalAccountingId)));

      try {
        await db.insert(auditLogs).values({
          organizationId,
          userId: null,
          userName: "qb_queue_worker",
          actionType: "quickbooks.payment.sync.failed",
          entityType: "payment",
          entityId: paymentId,
          entityName: String(paymentId),
          description: "QuickBooks payment sync failed (worker)",
          newValues: { error: msg } as any,
          createdAt: new Date(),
        } as any);
      } catch {}

      result.payments.failed += 1;
    } finally {
      await releaseQuickBooksSyncLease({ organizationId, resourceType: 'payment', resourceId: paymentId, leaseOwner }).catch(() => undefined);
    }
  }

  if (log) {
    console.log(
      `[QB Queue] end org=${organizationId} inv=${result.invoices.succeeded}/${result.invoices.failed} pay=${result.payments.succeeded}/${result.payments.failed}`
    );
  }

  return result;
}

export async function listQuickBooksSyncQueueItemsForOrg(params: {
  organizationId: string;
  page: number;
  pageSize: number;
  search?: string;
  view?: QuickBooksSyncQueueView;
  filters?: QuickBooksSyncQueueListFilters;
}): Promise<{ items: QuickBooksSyncQueueItem[]; total: number; totalCount: number; totalPages: number; page: number; pageSize: number }> {
  const stabilityWindowMs = getQuickBooksSyncStabilityWindowMs();
  const cutoff = cutoffDate({ now: new Date(), stabilityWindowMs, ignoreStabilityWindow: false });
  const requestedPage = Number(params.page);
  const requestedPageSize = Number(params.pageSize);
  const page = Number.isFinite(requestedPage) ? Math.max(1, Math.floor(requestedPage)) : 1;
  const pageSize = Number.isFinite(requestedPageSize) ? Math.max(1, Math.min(100, Math.floor(requestedPageSize))) : 25;
  const view: QuickBooksSyncQueueView = ['unsynced', 'queued', 'failed', 'synced'].includes(String(params.view))
    ? params.view as QuickBooksSyncQueueView
    : 'all';
  const filters = normalizeQuickBooksSyncQueueListFilters(params.filters ?? {});
  const needle = String(params.search || '').trim();
  const searchPattern = `%${needle}%`;
  // The top-level view is the sole state predicate.  Keeping it separate from
  // eligibility avoids a stale secondary state query parameter changing what a
  // row's canonical queue_state means in this console.
  const effectiveState = view;
  const conditions = [sql`true`];
  if (effectiveState !== 'all') conditions.push(sql`queue_state = ${effectiveState}`);
  if (filters.type !== 'all') conditions.push(sql`resource_type = ${filters.type}`);
  if (filters.paymentMethod !== 'all') conditions.push(sql`resource_type = 'payment' and ${filters.paymentMethod} = any(payment_method_keys)`);
  if (filters.eligibility !== 'all') conditions.push(sql`eligibility_key = ${filters.eligibility}`);
  if (filters.error === 'has_error') conditions.push(sql`last_error is not null and btrim(last_error) <> ''`);
  if (filters.error === 'no_error') conditions.push(sql`(last_error is null or btrim(last_error) = '')`);
  if (needle) conditions.push(sql`(
    display_number ilike ${searchPattern}
    or customer_name ilike ${searchPattern}
    or coalesce(reference, '') ilike ${searchPattern}
    or coalesce(payment_reference, '') ilike ${searchPattern}
      or coalesce(receipt_id, '') ilike ${searchPattern}
  )`);
  const where = sql.join(conditions, sql` and `);
  const sortColumns: Record<QuickBooksSyncQueueSort, string> = {
    record: 'lower(display_number)',
    customer: "lower(coalesce(customer_name, ''))",
    type: 'resource_type',
    state: 'queue_state',
    eligibility: 'eligibility_key',
    amount: 'amount_cents',
    updatedAt: 'accounting_updated_at',
    createdAt: 'created_at',
  };
  const sortColumn = sql.raw(sortColumns[filters.sortBy]);
  const sortDirection = sql.raw(filters.sortDir);
  const offset = (page - 1) * pageSize;
  const invoiceOwnerAligned = sql`(i.contact_id is not null
    or lower(coalesce(i.import_source, '')) = 'quickbooks'
    or o.customer_id is null or i.customer_id is not distinct from o.customer_id)`;

  const accountingWorkCte = sql`
    with recorded_method_catalog(method, filter_key) as (
      values ${sql.join(staffPaymentMethodDefinitions.map(method => sql`(${method.id}::text, ${paymentMethodFilterKey(method.id)}::text)`), sql`, `)}
    ), batch_method_evidence as (
      select grouped.customer_payment_batch_id as batch_id,
        array_agg(distinct coalesce(catalog.method, 'unknown') order by coalesce(catalog.method, 'unknown')) as methods
      from payments grouped
      left join recorded_method_catalog catalog on catalog.method = regexp_replace(lower(btrim(grouped.method)), '[ -]+', '_', 'g')
      where grouped.organization_id = ${params.organizationId} and grouped.customer_payment_batch_id is not null
      group by grouped.customer_payment_batch_id
    ), source_projection as (
      select
        i.id::text as id,
        'invoice'::text as resource_type,
        ${invoiceOwnerAligned} as ownership_aligned,
        coalesce(i.display_number, i.invoice_number::text) as display_number,
        coalesce(c.company_name, '')::text as customer_name,
        coalesce(i.total_cents, round(coalesce(i.total, 0)::numeric * 100)::int)::int as amount_cents,
        nullif(coalesce(i.qb_invoice_id, i.external_accounting_id, ''), '')::text as qb_invoice_id,
        i.last_qb_synced_version::int as last_qb_synced_version,
        i.synced_at as last_qb_synced_at,
        array[]::text[] as payment_methods, array[]::text[] as payment_method_keys,
        null::text as payment_reference, null::text as receipt_id,
        i.status::text as status,
        i.qb_sync_status::text as sync_status,
        case
          when i.qb_sync_status = 'pending' then 'queued'
          when i.qb_sync_status in ('failed', 'verification_pending') then 'failed'
          when i.qb_sync_status = 'synced' then 'synced'
          else 'unsynced'
        end::text as queue_state,
        i.accounting_updated_at as accounting_updated_at,
        i.created_at as created_at,
        i.qb_last_error::text as last_error,
        coalesce(i.job_number::text, i.invoice_number::text, '')::text as reference,
        (lower(i.status) not in ('void', 'canceled', 'cancelled') and i.qb_sync_status <> 'synced' and i.accounting_approved_at is not null and i.accounting_approval_revoked_at is null and i.accounting_approved_version = i.invoice_version) as eligible,
        (lower(i.status) not in ('void', 'canceled', 'cancelled') and i.qb_sync_status in ('pending', 'failed') and i.accounting_updated_at <= ${cutoff} and i.accounting_approved_at is not null and i.accounting_approval_revoked_at is null and i.accounting_approved_version = i.invoice_version) as can_transmit,
        (lower(i.status) not in ('void', 'canceled', 'cancelled') and i.qb_sync_status in ('pending', 'failed', 'verification_pending') and i.accounting_approved_at is not null and i.accounting_approval_revoked_at is null and i.accounting_approved_version = i.invoice_version) as can_manual_force,
        case when i.qb_sync_status <> 'synced' and (i.accounting_approved_at is null or i.accounting_approval_revoked_at is not null or i.accounting_approved_version is distinct from i.invoice_version) then 'Waiting for Approval: approve the current Invoice revision before QuickBooks reconciliation.' else null end::text as ineligible_reason
      from invoices i
      left join orders o on o.id = i.order_id and o.organization_id = i.organization_id
      left join customers c on c.id = i.customer_id and c.organization_id = i.organization_id
      where i.organization_id = ${params.organizationId}
        and nullif(trim(coalesce(i.import_source, '')), '') is null
        and i.imported_at is null
        and i.is_historical = false
        and i.historical_ar_state is null
        and (
          i.qb_sync_status = 'synced'
          or (i.accounting_approved_at is not null and i.accounting_approval_revoked_at is null and i.accounting_approved_version = i.invoice_version)
          or (coalesce(i.qb_invoice_id, i.external_accounting_id, '') <> '' and i.qb_sync_status in ('needs_resync', 'pending', 'failed', 'verification_pending'))
        )
        and (
          (
            i.qb_sync_status in ('not_synced', 'needs_resync')
            and lower(i.status) not in ('void', 'canceled', 'cancelled')
          )
          or i.qb_sync_status in ('pending', 'failed', 'synced', 'verification_pending')
        )

      union all

      select
        p.id::text as id,
        'payment'::text as resource_type,
        (${invoiceOwnerAligned} and (p.customer_payment_batch_id is null
          or (b.id is not null and b.customer_id is not distinct from i.customer_id))) as ownership_aligned,
        ('Payment ' || coalesce(nullif(p.quickbooks_payment_reference, ''), left(p.id::text, 8)) || ' for ' || coalesce(i.display_number, i.invoice_number::text))::text as display_number,
        (case when p.external_accounting_id is null and p.sync_status <> 'synced' and b.id is not null
          then coalesce(bc.company_name, '') else coalesce(c.company_name, '') end)::text as customer_name,
        coalesce(p.amount_cents, round(coalesce(p.amount, 0)::numeric * 100)::int)::int as amount_cents,
        null::text as qb_invoice_id, null::int as last_qb_synced_version, null::timestamptz as last_qb_synced_at,
        method_evidence.methods as payment_methods,
        array(select distinct coalesce(catalog.filter_key, 'unknown') from unnest(method_evidence.methods) as recorded(method)
          left join recorded_method_catalog catalog on catalog.method = recorded.method) as payment_method_keys,
        coalesce(case when b.customer_id is not distinct from i.customer_id then nullif(btrim(b.reference), '') end,
          nullif(btrim(p.metadata->>'reference'), ''), nullif(btrim(p.provider_transaction_id), ''), nullif(btrim(p.quickbooks_payment_reference), ''))::text as payment_reference,
        p.customer_payment_batch_id::text as receipt_id,
        p.status::text as status,
        p.sync_status::text as sync_status,
        case
          when p.external_accounting_id is not null or p.sync_status = 'synced' then 'synced'
          when p.sync_status = 'pending'
            and lower(p.status) in ('succeeded', 'captured')
            and coalesce(i.qb_invoice_id, '') <> ''
            and accounting_gate.approved and accounting_gate.auto_ready
            then 'queued'
          when p.sync_status in ('failed', 'error') then 'failed'
          else 'unsynced'
        end::text as queue_state,
        p.accounting_updated_at as accounting_updated_at,
        p.created_at as created_at,
        p.sync_error::text as last_error,
        coalesce(p.quickbooks_payment_reference, p.provider_transaction_id, i.display_number, i.invoice_number::text, '')::text as reference,
        (lower(p.status) in ('succeeded', 'captured')
          and p.external_accounting_id is null
          and p.sync_status <> 'synced'
          and coalesce(i.qb_invoice_id, '') <> ''
          and accounting_gate.approved) as eligible,
        (lower(p.status) in ('succeeded', 'captured')
          and p.external_accounting_id is null
          and p.sync_status in ('pending', 'failed')
          and coalesce(i.qb_invoice_id, '') <> ''
          and accounting_gate.approved and accounting_gate.auto_ready
          and p.accounting_updated_at <= ${cutoff}) as can_transmit,
        (lower(p.status) in ('succeeded', 'captured')
          and p.external_accounting_id is null
          and p.sync_status in ('pending', 'failed')
          and coalesce(i.qb_invoice_id, '') <> ''
          and accounting_gate.approved) as can_manual_force,
        case
          when lower(p.status) not in ('succeeded', 'captured') then 'Only captured or succeeded payments can sync.'
          when coalesce(i.qb_invoice_id, '') = '' then 'Invoice must sync first.'
          when p.external_accounting_id is not null or p.sync_status = 'synced' then 'Already synchronized.'
          when nullif(accounting_gate.tender_reason, '') is not null then accounting_gate.tender_reason
          when not coalesce(accounting_gate.approved, false) then 'Awaiting accounting approval.'
          else null
        end::text as ineligible_reason
      from payments p
      inner join invoices i on i.id = p.invoice_id and i.organization_id = p.organization_id
      left join orders o on o.id = i.order_id and o.organization_id = i.organization_id
      left join customer_payment_batches b on b.id = p.customer_payment_batch_id and b.organization_id = p.organization_id
      left join customers bc on bc.id = b.customer_id and bc.organization_id = b.organization_id
      left join customers c on c.id = i.customer_id and c.organization_id = i.organization_id
      left join recorded_method_catalog payment_catalog on payment_catalog.method = regexp_replace(lower(btrim(p.method)), '[ -]+', '_', 'g')
      left join recorded_method_catalog batch_catalog on batch_catalog.method = regexp_replace(lower(btrim(b.method)), '[ -]+', '_', 'g')
      left join batch_method_evidence batch_evidence on batch_evidence.batch_id = b.id
      cross join lateral (select case
        when p.customer_payment_batch_id is null then array[coalesce(payment_catalog.method, 'unknown')]
        when b.id is null or b.customer_id is distinct from i.customer_id then array['unknown']::text[]
        when nullif(btrim(b.method), '') is not null then array[coalesce(batch_catalog.method, 'unknown')]
        when cardinality(array_remove(batch_evidence.methods, 'unknown')) > 1 then batch_evidence.methods
        else array['unknown']::text[] end as methods) method_evidence
      cross join lateral (
        select coalesce((i.historical_ar_state = 'historical_open_ar_reconciled' and lower(i.import_source) = 'quickbooks'
            and (p.customer_payment_batch_id is not null or p.metadata->>'quickBooksImportedReceivable' = 'true')), false) as managed_import,
          case when p.customer_payment_batch_id is not null then gate.reason = '' else
            coalesce((i.accounting_approved_at is not null and i.accounting_approval_revoked_at is null and i.accounting_approved_version = i.invoice_version)
              or (i.historical_ar_state = 'historical_open_ar_reconciled' and lower(i.import_source) = 'quickbooks' and p.metadata->>'quickBooksImportedReceivable' = 'true'), false)
            end as approved,
          ${automaticTenderEligible(sql`p.customer_payment_batch_id`, sql`p.sync_status`, sql`p.metadata`)} as auto_ready,
          gate.reason as tender_reason
        from lateral (select ${quickBooksTenderBlockingReason(sql`p.customer_payment_batch_id`, sql`p.organization_id`)} as reason) gate
      ) accounting_gate
      where p.organization_id = ${params.organizationId}
        and ((nullif(trim(coalesce(i.import_source, '')), '') is null and i.imported_at is null and i.is_historical = false and i.historical_ar_state is null) or accounting_gate.managed_import)
        and (
          p.external_accounting_id is not null
          or p.sync_status in ('synced', 'pending', 'failed', 'error')
          or (
            p.sync_status in ('not_synced', 'skipped')
            and lower(p.status) in ('succeeded', 'captured')
          )
        )
    ), source_work as (
      select id, resource_type, display_number, customer_name, amount_cents, qb_invoice_id, last_qb_synced_version, last_qb_synced_at, payment_methods, payment_method_keys, payment_reference, receipt_id, status, sync_status,
        case when not ownership_aligned and queue_state = 'queued' then 'unsynced' else queue_state end as queue_state,
        accounting_updated_at, created_at, last_error, reference,
        (eligible and ownership_aligned) as eligible,
        (can_transmit and ownership_aligned) as can_transmit,
        (can_manual_force and ownership_aligned) as can_manual_force,
        case when not ownership_aligned then 'Billing ownership mismatch. Accounting reconciliation required.'
          else ineligible_reason end as ineligible_reason
      from source_projection
    ), accounting_work as (
      select *, case
        when queue_state = 'unsynced' and eligible then 'queueable'
        when can_transmit then 'syncable'
        else 'blocked'
      end::text as eligibility_key
      from source_work
    )`;

  const [rowResult, countResult] = await Promise.all([
    db.execute(sql`${accountingWorkCte}
      select id, resource_type, display_number, customer_name, amount_cents, qb_invoice_id, last_qb_synced_version, last_qb_synced_at, payment_methods, payment_reference, receipt_id, status, sync_status,
        queue_state, accounting_updated_at, created_at, eligible, can_transmit, can_manual_force, eligibility_key, last_error,
        case
          when eligible and (can_transmit or can_manual_force or queue_state = 'unsynced') then null
          when ineligible_reason is not null then ineligible_reason
          when eligible then 'Waiting for automatic sync window.'
          else 'Void, canceled, or synchronized records cannot sync.'
        end as ineligible_reason
      from accounting_work where ${where}
      order by ${sortColumn} ${sortDirection}, accounting_updated_at desc, resource_type asc, id asc
      limit ${pageSize} offset ${offset}`),
    db.execute(sql`${accountingWorkCte}
      select count(*)::int as count from accounting_work where ${where}`),
  ]);
  const rows = ((rowResult as any).rows ?? rowResult) as any[];
  const countRows = ((countResult as any).rows ?? countResult) as Array<{ count: number }>;
  const totalCount = Number(countRows[0]?.count || 0);
  const items: QuickBooksSyncQueueItem[] = rows.map((row) => ({
    id: String(row.id),
    resourceType: row.resource_type as 'invoice' | 'payment',
    displayNumber: String(row.display_number),
    customerName: String(row.customer_name || '') || null,
    amountCents: Number(row.amount_cents || 0),
    qbInvoiceId: row.qb_invoice_id == null ? null : String(row.qb_invoice_id),
    lastQbSyncedVersion: row.last_qb_synced_version == null ? null : Number(row.last_qb_synced_version),
    lastQbSyncedAt: row.last_qb_synced_at == null ? null : new Date(row.last_qb_synced_at),
    paymentMethods: Array.isArray(row.payment_methods) ? row.payment_methods.map(String) : [],
    paymentReference: row.payment_reference == null ? null : String(row.payment_reference),
    receiptId: row.receipt_id == null ? null : String(row.receipt_id),
    status: String(row.status),
    syncStatus: String(row.sync_status),
    queueState: row.queue_state as QuickBooksSyncQueueState,
    accountingUpdatedAt: new Date(row.accounting_updated_at),
    eligible: Boolean(row.eligible),
    canTransmit: Boolean(row.can_transmit),
    canManualForce: Boolean(row.can_manual_force),
    eligibility: row.eligibility_key as QuickBooksSyncQueueEligibilityFilter,
    ineligibleReason: row.ineligible_reason == null ? null : String(row.ineligible_reason),
    lastError: row.last_error == null ? null : String(row.last_error),
  }));
  return {
    items,
    total: totalCount,
    totalCount,
    totalPages: getQuickBooksSyncQueueTotalPages(totalCount, pageSize),
    page,
    pageSize,
  };
}

export async function runSelectedQuickBooksSyncForOrg(params: {
  organizationId: string;
  items: Array<{ id: string; resourceType: 'invoice' | 'payment' }>;
  syncMode: 'manual_force';
  actor: { userId: string | null; userName: string | null };
}): Promise<QuickBooksSelectedSyncResult> {
  if (params.syncMode !== 'manual_force') throw new Error('Selected QuickBooks sync requires explicit manual force intent.');
  const unique = Array.from(new Map(params.items.map((item) => [`${item.resourceType}:${item.id}`, item])).values());
  const result: QuickBooksSelectedSyncResult = { requested: unique.length, synced: 0, failed: 0, skipped: 0, rejected: 0, results: [] };
  const selectedBatches = new Set<string>();
  if (unique.length === 0) return result;
  const reauth = await isQuickBooksReauthRequiredForOrganization(params.organizationId);
  const auditForce = async (item: { id: string; resourceType: 'invoice' | 'payment' }, outcome: string, reason: string | null, wasStabilityBlocked: boolean, details: Record<string, unknown> = {}) => {
    try {
      await db.insert(auditLogs).values({
        organizationId: params.organizationId,
        userId: params.actor.userId,
        userName: params.actor.userName || 'quickbooks_manual_force',
        actionType: 'quickbooks_manual_force_sync',
        entityType: item.resourceType,
        entityId: item.id,
        entityName: item.id,
        description: `Manual QuickBooks force sync ${outcome}${reason ? `: ${reason}` : ''}`,
        newValues: { source: 'manual_force', outcome, reason, wasStabilityBlocked, ...details } as any,
        createdAt: new Date(),
      } as any);
    } catch {}
  };
  if (reauth.needsReauth) {
    for (const item of unique) {
      const reason = 'QuickBooks authorization requires reconnection. The local queue item was retained.';
      result.results.push({ ...item, outcome: 'skipped', reason });
      await auditForce(item, 'skipped', reason, false);
    }
    result.skipped = unique.length;
    return result;
  }
  const token = await getValidAccessTokenForOrganization(params.organizationId);
  if (!token) {
    for (const item of unique) {
      const reason = 'QuickBooks is not connected. The local queue item was retained.';
      result.results.push({ ...item, outcome: 'skipped', reason });
      await auditForce(item, 'skipped', reason, false);
    }
    result.skipped = unique.length;
    return result;
  }
  const now = new Date();
  const stabilityWindowMs = getQuickBooksSyncStabilityWindowMs();

  for (const item of unique) {
    if (item.resourceType === 'invoice') {
      const [invoice] = await db.select().from(invoices).where(and(eq(invoices.id, item.id), eq(invoices.organizationId, params.organizationId))).limit(1);
      if (!invoice) { const reason = 'Record not found or not permitted.'; result.rejected++; result.results.push({ ...item, outcome: 'rejected', reason }); await auditForce(item, 'rejected', reason, false); continue; }
      const wasStabilityBlocked = !isAccountingUpdatedBeforeQuickBooksStabilityCutoff(new Date(invoice.accountingUpdatedAt), now, stabilityWindowMs);
      if (!['pending', 'failed', 'verification_pending'].includes(String(invoice.qbSyncStatus))) { const reason = 'Invoice is no longer pending sync.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
      if (!isQuickBooksInvoiceExportableStatus(invoice.status)) { const reason = 'Void or canceled invoices cannot sync.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
      const approvalEligibility = getInvoiceQuickBooksApprovalEligibility(invoice as any);
      if (!approvalEligibility.eligible) { const reason = approvalEligibility.reason || 'Approve invoice for accounting before syncing.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
      const leaseOwner = `manual_force:${params.actor.userId || 'unknown'}:${randomUUID()}`;
      if (!await claimQuickBooksSyncLease({ organizationId: params.organizationId, resourceType: 'invoice', resourceId: item.id, leaseOwner })) {
        const reason = 'Another QuickBooks synchronization is already in progress.';
        result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue;
      }
      try {
        const qb = invoice.qbSyncStatus === 'verification_pending'
          ? await verifyPendingZeroDollarQuickBooksInvoice(params.organizationId, item.id)
          : await syncSingleInvoiceToQuickBooksForOrganization(params.organizationId, item.id);
        const committed = await withOperationalEventScope(async () => {
          const rows = await db.update(invoices).set({ qbInvoiceId: qb.qbInvoiceId, externalAccountingId: qb.qbInvoiceId, qbSyncStatus: 'synced', qbLastError: null, syncStatus: 'synced', syncError: null, syncedAt: new Date(), lastQbSyncedVersion: qb.invoiceVersion, updatedAt: new Date() } as any).where(and(eq(invoices.id, item.id), eq(invoices.organizationId, params.organizationId), eq(invoices.invoiceVersion, qb.invoiceVersion))).returning({ id: invoices.id });
          rows.forEach(row => stageInvoiceTimestampChange({ organizationId: params.organizationId, invoiceId: row.id,
            status: invoice.status, isHistorical: invoice.isHistorical, origin: 'staff' }));
          return rows;
        }, { origin: 'staff' });
        if (!committed.length) throw new Error('Invoice changed during QuickBooks reconciliation. Review and approve the current revision before retrying.');
        result.synced++; result.results.push({ ...item, outcome: 'synced', reason: null }); await auditForce(item, 'synced', null, wasStabilityBlocked, { qbInvoiceId: qb.qbInvoiceId, invoiceVersion: qb.invoiceVersion, localTotalCents: invoice.totalCents, previousQbInvoiceId: invoice.qbInvoiceId, previousSyncedAt: invoice.syncedAt, previousQbSyncedVersion: invoice.lastQbSyncedVersion, verifiedQuickBooks: qb.verifiedQuickBooks ?? null });
      } catch (error: any) {
        const reason = toOneLineHumanMessage(error?.message || error);
        const pendingVerification = invoice.qbSyncStatus === 'verification_pending' || error?.code === 'QB_ZERO_INVOICE_READBACK_PENDING';
        await withOperationalEventScope(async () => {
          const rows = await db.update(invoices).set({ qbSyncStatus: pendingVerification ? 'verification_pending' : 'failed', qbLastError: reason, syncStatus: pendingVerification ? 'pending' : 'error', syncError: reason, updatedAt: new Date() } as any).where(and(eq(invoices.id, item.id), eq(invoices.organizationId, params.organizationId), eq(invoices.invoiceVersion, invoice.invoiceVersion))).returning({ id: invoices.id });
          rows.forEach(row => stageInvoiceTimestampChange({ organizationId: params.organizationId, invoiceId: row.id,
            status: invoice.status, isHistorical: invoice.isHistorical, origin: 'staff' }));
        }, { origin: 'staff' });
        result.failed++; result.results.push({ ...item, outcome: 'failed', reason }); await auditForce(item, 'failed', reason, wasStabilityBlocked);
      } finally {
        await releaseQuickBooksSyncLease({ organizationId: params.organizationId, resourceType: 'invoice', resourceId: item.id, leaseOwner }).catch(() => undefined);
      }
      continue;
    }

    const [payment] = await db.select({ id: payments.id, batchId: payments.customerPaymentBatchId, managedReceivable: managedImportedPaymentSql, status: payments.status, syncStatus: payments.syncStatus, accountingUpdatedAt: payments.accountingUpdatedAt, qbInvoiceId: invoices.qbInvoiceId, invoiceVersion: invoices.invoiceVersion, accountingApprovedAt: invoices.accountingApprovedAt, accountingApprovedVersion: invoices.accountingApprovedVersion, accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt, qbSyncStatus: invoices.qbSyncStatus, externalAccountingId: invoices.externalAccountingId }).from(payments).innerJoin(invoices, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, invoices.organizationId))).where(and(eq(payments.id, item.id), eq(payments.organizationId, params.organizationId))).limit(1);
    if (!payment) { const reason = 'Record not found or not permitted.'; result.rejected++; result.results.push({ ...item, outcome: 'rejected', reason }); await auditForce(item, 'rejected', reason, false); continue; }
    const wasStabilityBlocked = !isAccountingUpdatedBeforeQuickBooksStabilityCutoff(new Date(payment.accountingUpdatedAt), now, stabilityWindowMs);
    if (payment.batchId) {
      if (selectedBatches.has(payment.batchId)) {
        result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'This tender is included in another selected allocation.' }); continue;
      }
      const reason = await readQuickBooksTenderBlockingReason(params.organizationId, payment.id);
      if (reason) { result.rejected++; result.results.push({ ...item, outcome: 'rejected', reason }); await auditForce(item, 'rejected', reason, wasStabilityBlocked); continue; }
    }
    if (!['pending', 'failed'].includes(String(payment.syncStatus))) { const reason = 'Payment is no longer pending sync.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
    if (!['succeeded', 'captured'].includes(String(payment.status).toLowerCase())) { const reason = 'Only captured or succeeded payments can sync.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
    if (!payment.qbInvoiceId) { const reason = 'Invoice must sync first.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
    if (!payment.batchId && !payment.managedReceivable && !isInvoiceApprovedForAccounting(payment as any)) { const reason = 'Approve the invoice for accounting before syncing its payment.'; result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue; }
    if (payment.batchId) selectedBatches.add(payment.batchId);
    const leaseOwner = `manual_force:${params.actor.userId || 'unknown'}:${randomUUID()}`;
    if (!await claimQuickBooksSyncLease({ organizationId: params.organizationId, resourceType: 'payment', resourceId: item.id, leaseOwner })) {
      const reason = 'Another QuickBooks synchronization is already in progress.';
      result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); await auditForce(item, 'skipped', reason, wasStabilityBlocked); continue;
    }
    try {
      const qb = await syncSinglePaymentToQuickBooksForOrganization(params.organizationId, item.id);
      await db.update(payments).set({ externalAccountingId: qb.qbPaymentId, syncStatus: 'synced', syncError: null, syncedAt: new Date(), updatedAt: new Date() } as any).where(and(eq(payments.id, item.id), eq(payments.organizationId, params.organizationId)));
      result.synced++; result.results.push({ ...item, outcome: 'synced', reason: null }); await auditForce(item, 'synced', null, wasStabilityBlocked);
    } catch (error: any) {
      const reason = toOneLineHumanMessage(error?.message || error);
      if (error?.code === 'QB_TENDER_BUSY') { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason }); continue; }
      await db.update(payments).set({ syncStatus: 'failed', syncError: reason, updatedAt: new Date(),
        ...(payment.batchId ? { metadata: sql`case when ${payments.syncError} = ${previousGroupedPaymentError}
          then ${payments.metadata} || '{"quickBooksTenderSyncChecked":true}'::jsonb else ${payments.metadata} end` } : {}),
      }).where(and(eq(payments.id, item.id), eq(payments.organizationId, params.organizationId), isNull(payments.externalAccountingId)));
      result.failed++; result.results.push({ ...item, outcome: 'failed', reason }); await auditForce(item, 'failed', reason, wasStabilityBlocked);
    } finally {
      await releaseQuickBooksSyncLease({ organizationId: params.organizationId, resourceType: 'payment', resourceId: item.id, leaseOwner }).catch(() => undefined);
    }
  }
  return result;
}

/**
 * Convert locally discoverable accounting work into the derived outbox. This
 * deliberately makes no Intuit call, so operators can repair/backfill their
 * queue even while QuickBooks authorization is disconnected or needs reauth.
 */
export async function enqueueSelectedQuickBooksSyncForOrg(params: {
  organizationId: string;
  items: Array<{ id: string; resourceType: 'invoice' | 'payment' }>;
}, db: typeof defaultDb | StaffOperationTransaction = defaultDb): Promise<QuickBooksEnqueueSelectedResult> {
  const unique = Array.from(new Map(params.items.map((item) => [`${item.resourceType}:${item.id}`, item])).values());
  const result: QuickBooksEnqueueSelectedResult = { requested: unique.length, queued: 0, skipped: 0, rejected: 0, results: [] };
  const queuedBatches = new Set<string>();

  for (const item of unique) {
    if (item.resourceType === 'invoice') {
      const [invoice] = await db.select().from(invoices).where(and(eq(invoices.id, item.id), eq(invoices.organizationId, params.organizationId))).limit(1);
      if (!invoice) { result.rejected++; result.results.push({ ...item, outcome: 'rejected', reason: 'Record not found or not permitted.' }); continue; }
      if (resolveHistoricalArState(invoice) !== null) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Imported invoices are not exported to QuickBooks through native sync.' }); continue; }
      if (!isQuickBooksInvoiceExportableStatus(invoice.status)) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Void or canceled invoices cannot sync.' }); continue; }
      const approvalEligibility = getInvoiceQuickBooksApprovalEligibility(invoice as any);
      if (!approvalEligibility.eligible) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: approvalEligibility.reason || 'Approve invoice for accounting before syncing.' }); continue; }
      const state = invoiceQueueState(invoice.qbSyncStatus);
      if (invoice.qbSyncStatus === 'verification_pending') { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Verify the existing QuickBooks transaction before queueing another update.' }); continue; }
      if (state === 'synced') { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Invoice is already synchronized.' }); continue; }
      await withOperationalEventScope(async () => {
        const rows = await db.update(invoices).set({ qbSyncStatus: 'pending', qbLastError: null, syncStatus: 'pending', syncError: null, updatedAt: new Date() } as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, params.organizationId))).returning({ id: invoices.id });
        rows.forEach(row => stageInvoiceTimestampChange({ organizationId: params.organizationId, invoiceId: row.id,
          status: invoice.status, isHistorical: invoice.isHistorical, origin: 'staff' }));
      }, { origin: 'staff' });
      result.queued++; result.results.push({ ...item, outcome: 'queued', reason: null });
      continue;
    }

    const [payment] = await db.select({ id: payments.id, batchId: payments.customerPaymentBatchId, managedReceivable: managedImportedPaymentSql, status: payments.status, syncStatus: payments.syncStatus, externalAccountingId: payments.externalAccountingId, qbInvoiceId: invoices.qbInvoiceId, importSource: invoices.importSource, importedAt: invoices.importedAt, isHistorical: invoices.isHistorical, historicalArState: invoices.historicalArState, invoiceVersion: invoices.invoiceVersion, accountingApprovedAt: invoices.accountingApprovedAt, accountingApprovedVersion: invoices.accountingApprovedVersion, accountingApprovalRevokedAt: invoices.accountingApprovalRevokedAt, qbSyncStatus: invoices.qbSyncStatus }).from(payments).innerJoin(invoices, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, invoices.organizationId))).where(and(eq(payments.id, item.id), eq(payments.organizationId, params.organizationId))).limit(1);
    if (!payment) { result.rejected++; result.results.push({ ...item, outcome: 'rejected', reason: 'Record not found or not permitted.' }); continue; }
    if (payment.batchId) {
      const reason = await readQuickBooksTenderBlockingReason(params.organizationId, payment.id, db);
      if (reason || queuedBatches.has(payment.batchId) || payment.externalAccountingId) {
        result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: reason || (payment.externalAccountingId ? 'Payment is already synchronized.' : 'This tender is included in another selected allocation.') }); continue;
      }
      const queued = await db.update(payments).set({ syncStatus: 'pending', syncError: null, updatedAt: new Date(),
        metadata: sql`${payments.metadata} || '{"quickBooksBatchQueued":true}'::jsonb`,
      }).where(and(eq(payments.organizationId, params.organizationId), eq(payments.customerPaymentBatchId, payment.batchId),
        isNull(payments.externalAccountingId), sql`${payments.syncStatus} <> 'synced'`)).returning({ id: payments.id });
      if (!queued.length) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'The tender is already synchronized.' }); continue; }
      queuedBatches.add(payment.batchId);
      result.queued++; result.results.push({ ...item, outcome: 'queued', reason: null });
      continue;
    }
    if (!payment.managedReceivable && resolveHistoricalArState(payment) !== null) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Payments on imported invoices require reconciliation.' }); continue; }
    if (!['succeeded', 'captured'].includes(String(payment.status).toLowerCase())) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Only captured or succeeded payments can sync.' }); continue; }
    if (!payment.qbInvoiceId) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Invoice must synchronize before its payment can queue.' }); continue; }
    if (!payment.managedReceivable && !isInvoiceApprovedForAccounting(payment as any)) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Approve the invoice for accounting before syncing its payment.' }); continue; }
    if (String(payment.externalAccountingId || '').trim()) { result.skipped++; result.results.push({ ...item, outcome: 'skipped', reason: 'Payment is already synchronized.' }); continue; }
    await db.update(payments).set({ syncStatus: 'pending', syncError: null, updatedAt: new Date() } as any).where(and(eq(payments.id, payment.id), eq(payments.organizationId, params.organizationId)));
    result.queued++; result.results.push({ ...item, outcome: 'queued', reason: null });
  }

  return result;
}
