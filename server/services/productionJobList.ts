import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { customers, orderLineItems, orders, productionJobs } from "@shared/schema";
import { isTerminalProductionStatus, TERMINAL_PRODUCTION_STATUSES } from "@shared/operationalState";
import { normalizeProductionStationKey } from "@shared/productionStations";
import type { ProductionJobListInput } from "@shared/productionJobList";
import { sortProductionQueueJobs } from "@shared/productionQueueSort";
import { db } from "../db";
import { getProductionConfigForOrganization } from "../routes/production.shared";
import { stationResolver } from "./stations/stationResolver";
import { resolveProductionStationWork } from "./productionStationPopulation";
import { filterActiveProductionOverviewRows } from "./productionOverviewPopulation";

export type ProductionJobListFilters = Partial<Omit<ProductionJobListInput, "page" | "pageSize">> & { productionOnly?: boolean };

/** Native Production list population, before cockpit file/timer hydration.
 * Both HTTP and assistant reads use this query and the existing owner/run gates.
 * No commercial/fulfillment completion is inferred from membership in this list.
 */
export async function listProductionJobs(organizationId: string, filters: ProductionJobListFilters = {}) {
  const { status, orderId, customerId, productionOnly = false } = filters;
  const completion = filters.completion ?? (status && isTerminalProductionStatus(status) ? "terminal" : "unfinished");
  const station = normalizeProductionStationKey(filters.station) ?? filters.station;
  const config = await getProductionConfigForOrganization(organizationId);
  if (station && !config.enabledViews.includes(station)) return { rows: [], stationIssues: [], config };
  const resolvedStationId = station ? await stationResolver.resolveStationId({ organizationId, stationKey: station }) : null;
  const stationAliases = station === "roll" ? ["roll", "wide_roll"] : station ? [station] : [];
  const activeBoardQuery = completion === "unfinished";
  const stationWork = activeBoardQuery && (station === "flatbed" || station === "roll")
    ? await resolveProductionStationWork(organizationId, station) : null;
  const direction = filters.sortDirection === "desc" ? desc : asc;
  const dbOrderBy = (() => {
    switch (filters.sortBy ?? "due_date") {
      case "newest": return [desc(productionJobs.createdAt), asc(productionJobs.id)];
      case "oldest": return [asc(productionJobs.createdAt), asc(productionJobs.id)];
      case "due_date": return [direction(orders.dueDate), asc(orders.orderNumber), asc(productionJobs.id)];
      case "customer": return [direction(customers.companyName), asc(orders.orderNumber), asc(productionJobs.id)];
      case "priority": return [direction(orders.priority), asc(orders.orderNumber), asc(productionJobs.id)];
      case "status": return [direction(productionJobs.status), asc(orders.orderNumber), asc(productionJobs.id)];
    }
  })();
  const rows = await db.select({
    id: productionJobs.id, orderId: productionJobs.orderId, lineItemId: orderLineItems.id,
    stationKey: productionJobs.stationKey, stepKey: productionJobs.stepKey, status: productionJobs.status,
    assignedPrinterId: productionJobs.assignedPrinterId, assignedPrinterName: productionJobs.assignedPrinterName,
    assignedPrinterByUserId: productionJobs.assignedPrinterByUserId, assignedPrinterAt: productionJobs.assignedPrinterAt,
    startedAt: productionJobs.startedAt, completedAt: productionJobs.completedAt, completedByUserId: productionJobs.completedByUserId,
    previousStatus: productionJobs.previousStatus, previousStation: productionJobs.previousStation,
    restoreUntil: productionJobs.restoreUntil, restoredAt: productionJobs.restoredAt, restoredByUserId: productionJobs.restoredByUserId,
    restoreReason: productionJobs.restoreReason, totalSeconds: productionJobs.totalSeconds,
    createdAt: productionJobs.createdAt, updatedAt: productionJobs.updatedAt,
    orderNumber: orders.orderNumber, displayNumber: orders.displayNumber, numberCore: orders.numberCore,
    poNumber: orders.poNumber, notesInternal: orders.notesInternal, dueDate: orders.dueDate,
    deadlineJson: orders.deadlineJson, priority: orders.priority, fulfillmentStatus: orders.fulfillmentStatus, routingTarget: orders.routingTarget,
    orderState: orders.state, orderStatus: orders.status,
    customerId: customers.id, customerName: customers.companyName,
    lineItemRequiresPrepress: orderLineItems.requiresPrepress, lineItemStatus: orderLineItems.status,
    lineItemProductionNotes: orderLineItems.productionNotes,
    standaloneProductionCompletedQuantity: orderLineItems.standaloneProductionCompletedQuantity,
  }).from(productionJobs)
    .innerJoin(orders, and(eq(productionJobs.orderId, orders.id), eq(orders.organizationId, organizationId)))
    .leftJoin(customers, and(eq(orders.customerId, customers.id), eq(customers.organizationId, organizationId)))
    .leftJoin(orderLineItems, and(eq(productionJobs.lineItemId, orderLineItems.id), eq(orderLineItems.orderId, orders.id)))
    .where(and(
      eq(productionJobs.organizationId, organizationId),
      stationWork ? undefined : sql`${customers.id} is not null`,
      stationWork ? inArray(productionJobs.id, Array.from(stationWork.jobIds)) : station
        ? (resolvedStationId ? orStation(resolvedStationId, stationAliases) : inArray(productionJobs.stationKey, stationAliases)) : undefined,
      status ? eq(productionJobs.status, status) : undefined,
      completion === "terminal" ? inArray(productionJobs.status, [...TERMINAL_PRODUCTION_STATUSES]) : undefined,
      productionOnly ? sql`lower(coalesce(${productionJobs.stationKey}, '')) <> 'fulfillment'` : undefined,
      orderId ? eq(productionJobs.orderId, orderId) : undefined,
      filters.orderState ? eq(orders.state, filters.orderState as any) : undefined,
      customerId ? eq(customers.id, customerId) : undefined,
    )).orderBy(...dbOrderBy);
  const populatedRows = stationWork ? rows.filter(row => stationWork.jobIds.has(row.id))
    : activeBoardQuery ? await filterActiveProductionOverviewRows(organizationId, rows) : rows;
  const sortable = populatedRows.map(row => ({...row, order: {customerName:row.customerName,dueDate:row.dueDate,priority:row.priority,orderNumber:row.orderNumber}}));
  return {
    config,
    rows: sortProductionQueueJobs(sortable, filters.sortBy ?? "due_date", filters.sortDirection ?? "asc").map(({order, ...row})=>row),
    stationIssues: stationWork?.issues ?? [],
  };
}

function orStation(stationId: string, aliases: string[]) {
  return sql`(production_jobs.station_id = ${stationId} or ${inArray(productionJobs.stationKey, aliases)})`;
}
