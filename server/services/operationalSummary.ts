/**
 * operationalSummary.ts
 *
 * Canonical operational counts aggregation for the TitanOS sidebar badges.
 * One function, parallel count queries, one response shape.
 *
 * Counts are derived from existing canonical workflow states only.
 * No new states are introduced, no counts are persisted.
 */

import { and, eq, inArray, notInArray, or, sql } from "drizzle-orm";
import { READY_TO_FINALIZE_JOB_STATUSES, READY_TO_FINALIZE_SEND_STATUS } from "@shared/invoiceReadyToFinalize";
import { db } from "../db";
import {
  customers,
  inboundOrderRecords,
  invoiceEmailLogs,
  invoices,
  orderLineItems,
  orders,
  productionJobs,
  quotes,
} from "../../shared/schema";
import { getProductionConfigForOrganization } from "../routes/production.shared";
import { resolveProductionStationWork } from "./productionStationPopulation";
import { listProofingQueue } from "./proofingService";
import type { ProofingQueueRow } from "@shared/proofing";
import { FulfillmentDashboardRepo } from "./fulfillment/repository";
import { resolvePrepressQueueEligibility } from "./prepressQueueEligibility";
import { countDistinctActiveProductionOverviewWork, filterActiveProductionOverviewRows } from "./productionOverviewPopulation";
import { TERMINAL_PRODUCTION_STATUSES } from "@shared/operationalState";
import { canonicalOpenOrderBucketPredicate } from "./orderListBuckets";
import type { OperationalDependency } from "./operationalDependencyEvents";

export interface OperationalSummary {
  orders: number;
  inboundOrders: number;
  overview: number;
  design: number;
  proofing: number;
  prepress: number;
  flatbed: number;
  roll: number;
  fulfillment: number;
  invoices: {
    /** Same server-side working set as Invoices → Ready to Finalize + Never Sent. */
    readyToFinalizeNeverSent?: number;
    pendingSend: number;
    unpaid: number;
  };
}

const CLOSED_ORDER_STATES = ["closed", "canceled", "production_complete"];

function count(rows: { count: number }[]): number {
  return rows[0]?.count ?? 0;
}

export function countAwaitingProofQueueRows(rows: Array<Pick<ProofingQueueRow, "currentQueueStatus">>): number {
  return rows.filter((row) =>
    row.currentQueueStatus === "awaiting_send" ||
    row.currentQueueStatus === "revision_requested" ||
    row.currentQueueStatus === "no_active_proof"
  ).length;
}

async function countVisibleProductionJobs(organizationId: string, stationKey: "flatbed" | "roll"): Promise<number> {
  const config = await getProductionConfigForOrganization(organizationId);
  if (!config.enabledViews.includes(stationKey)) return 0;
  return (await resolveProductionStationWork(organizationId, stationKey)).count;
}

async function countCanonicalProductionOverviewJobs(organizationId: string): Promise<number> {
  // Match the Overview route's base population, then run its shared active
  // owner, grouped-run and canonical Fulfillment gates. The sidebar follows
  // the board's default "Only production" scope.
  const candidates = await db.select({
    id: productionJobs.id,
    lineItemId: productionJobs.lineItemId,
    stationKey: productionJobs.stationKey,
    status: productionJobs.status,
  }).from(productionJobs)
    .innerJoin(orders, eq(productionJobs.orderId, orders.id))
    .innerJoin(customers, eq(orders.customerId, customers.id))
    .where(and(
      eq(productionJobs.organizationId, organizationId),
      notInArray(productionJobs.status, [...TERMINAL_PRODUCTION_STATUSES]),
      sql`lower(coalesce(${productionJobs.stationKey}, '')) <> 'fulfillment'`,
    ));
  const active = await filterActiveProductionOverviewRows(organizationId, candidates);
  return countDistinctActiveProductionOverviewWork(active, true);
}

export type OperationalCountValues = Partial<Record<OperationalDependency, number>>;
export const OPERATIONAL_COUNT_DEPENDENCIES = ['orders.open','inbound.queue','design.queue','proofing.queue','prepress.queue','production.overview','production.flatbed','production.roll','fulfillment.queue','invoices.ready','invoices.pendingSend','invoices.unpaid'] as const;
export const SIDEBAR_COUNT_DEPENDENCIES = OPERATIONAL_COUNT_DEPENDENCIES.filter(
  dependency => dependency !== 'invoices.pendingSend' && dependency !== 'invoices.unpaid',
);
export async function computeOperationalCounts(organizationId: string, dependencies: readonly OperationalDependency[]): Promise<OperationalCountValues> {
  const tasks: Partial<Record<OperationalDependency, () => Promise<number>>> = {
    'quotes.approvals': async () => count(await db.select({ count: sql<number>`count(*)::int` }).from(quotes)
      .where(and(eq(quotes.organizationId, organizationId), eq(quotes.status, 'pending_approval')))),
    'orders.open': async () => count(await (db.select({ count: sql<number>`count(*)::int` }).from(orders).where(and(
      eq(orders.organizationId, organizationId),
      canonicalOpenOrderBucketPredicate(organizationId),
    )))),
    'inbound.queue': async () => count(await (db
      .select({ count: sql<number>`count(*)::int` })
      .from(inboundOrderRecords)
      .where(
        and(
          eq(inboundOrderRecords.organizationId, organizationId),
          inArray(inboundOrderRecords.status as any, ["received", "processing", "needs_review"]),
        ),
      ))),
    'design.queue': async () => count(await (db
      .select({ count: sql<number>`count(*)::int` })
      .from(orderLineItems)
      .innerJoin(orders, eq(orderLineItems.orderId, orders.id))
      .where(
        and(
          eq(orders.organizationId, organizationId),
          inArray(orderLineItems.workflowState as any, ["needs_design", "in_design"]),
          notInArray(orders.state as any, CLOSED_ORDER_STATES),
        ),
      ))),
    'proofing.queue': async () => countAwaitingProofQueueRows((await listProofingQueue(db, {
      organizationId,
      slice: "all",
    })).rows),
    'prepress.queue': async () => (await resolvePrepressQueueEligibility(db, {
      organizationId,
      debugLabel: "operational-summary-prepress",
    })).lineItemIds.length,
    'production.overview': async () => await countCanonicalProductionOverviewJobs(organizationId),
    'production.flatbed': async () => await countVisibleProductionJobs(organizationId, "flatbed"),
    'production.roll': async () => await countVisibleProductionJobs(organizationId, "roll"),
    'fulfillment.queue': async () => await new FulfillmentDashboardRepo(db).countFulfillmentQueue(organizationId),
    'invoices.pendingSend': async () => count(await (db
      .select({ count: sql<number>`count(*)::int` })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          eq(invoices.isHistorical, false),
          notInArray(invoices.status as any, ["paid", "void"]),
          or(
            inArray(invoices.status as any, ["draft"]),
            and(
              inArray(invoices.status as any, ["finalized", "billed", "sent", "partially_paid", "overdue"]),
              sql`not exists (
                select 1
                from ${invoiceEmailLogs}
                where ${invoiceEmailLogs.organizationId} = ${organizationId}
                  and ${invoiceEmailLogs.invoiceId} = ${invoices.id}
                  and ${invoiceEmailLogs.type} = 'invoice_send'
                  and ${invoiceEmailLogs.status} = 'sent'
                  and ${invoiceEmailLogs.sentAt} >= ${invoices.updatedAt}
              )`,
            ),
            sql`exists (
              select 1
              from ${invoiceEmailLogs}
              where ${invoiceEmailLogs.organizationId} = ${organizationId}
                and ${invoiceEmailLogs.invoiceId} = ${invoices.id}
                and ${invoiceEmailLogs.type} = 'invoice_send'
                and ${invoiceEmailLogs.status} = 'failed'
                and (${invoices.lastSentAt} is null or ${invoiceEmailLogs.sentAt} > ${invoices.lastSentAt})
            )`,
          ),
        ),
      ))),
    'invoices.unpaid': async () => count(await (db
      .select({ count: sql<number>`count(*)::int` })
      .from(invoices)
      .where(
        and(
          eq(invoices.organizationId, organizationId),
          inArray(invoices.status as any, ["finalized", "billed", "sent", "partially_paid", "overdue"]),
        ),
      ))),
    'invoices.ready': async () => (await (await import('../invoicesService')).listInvoicesPageForOrganization({
      organizationId,
      limit: 1,
      offset: 0,
      includePaidHistorical: false,
      includeCanceled: false,
      columnFilters: {
        jobStatus: [...READY_TO_FINALIZE_JOB_STATUSES],
        sendStatus: READY_TO_FINALIZE_SEND_STATUS,
      },
    })).totalCount,
  };
  const selected = dependencies.filter(d => tasks[d]);
  const values = await Promise.all(selected.map(d => tasks[d]!()));
  return Object.fromEntries(selected.map((d,i)=>[d,values[i]])) as OperationalCountValues;
}
export async function computeOperationalSummary(organizationId: string): Promise<OperationalSummary> {
  const v = await computeOperationalCounts(organizationId, OPERATIONAL_COUNT_DEPENDENCIES);
  return { orders:v['orders.open']!, inboundOrders:v['inbound.queue']!, design:v['design.queue']!, proofing:v['proofing.queue']!, prepress:v['prepress.queue']!, overview:v['production.overview']!, flatbed:v['production.flatbed']!, roll:v['production.roll']!, fulfillment:v['fulfillment.queue']!, invoices:{readyToFinalizeNeverSent:v['invoices.ready']!,pendingSend:v['invoices.pendingSend']!,unpaid:v['invoices.unpaid']!} };
}
