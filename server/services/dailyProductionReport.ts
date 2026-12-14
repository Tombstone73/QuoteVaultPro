import { and, eq, isNull, or } from "drizzle-orm";
import { db } from "../db";
import { getOrganizationTimezone } from "./orderDueDateService";
import {
  customers,
  orderLineItems,
  orders,
  orderStatusPills,
  organizations,
  products,
  productTypes,
  productionJobs,
} from "@shared/schema";
import type { DailyProductionReport } from "@shared/dailyProductionReport";
import { buildDailyProductionReport } from "@shared/dailyProductionReportProjection";
import { currentProductionStatusPillPredicate, filterCanonicalProductionReportRows } from "./dailyProductionReportStatus";
import { FulfillmentDashboardRepo } from "./fulfillment/repository";

export { buildDailyProductionReport, getDailyProductionDueState, sortDailyProductionRows } from "@shared/dailyProductionReportProjection";

function calendarDateInTimezone(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: string) => parts.find((part) => part.type === type)?.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

/** Reads report data only after the authenticated endpoint is requested. */
export async function getDailyProductionReport(organizationId: string): Promise<DailyProductionReport> {
  const isQualifiedCurrentStatus = currentProductionStatusPillPredicate();

  const [organization, timezone, rows, fulfillmentCandidates] = await Promise.all([
    db.select({ name: organizations.name }).from(organizations).where(eq(organizations.id, organizationId)).limit(1),
    getOrganizationTimezone(organizationId),
    db
      .select({
        orderId: orders.id,
        customerId: orders.customerId,
        orderNumber: orders.orderNumber,
        displayNumber: orders.displayNumber,
        jobNumber: orders.jobNumber,
        label: orders.label,
        poNumber: orders.poNumber,
        customerName: customers.companyName,
        dueDate: orders.dueDate,
        shippingMethod: orders.shippingMethod,
        status: orders.status,
        state: orders.state,
        statusPillId: orders.statusPillId,
        statusPillKey: orderStatusPills.key,
        statusPillValue: orders.statusPillValue,
        statusPillName: orderStatusPills.name,
        statusPillColor: orderStatusPills.color,
        lineItemId: orderLineItems.id,
        quantity: orderLineItems.quantity,
        productionBypassed: orderLineItems.productionBypassed,
        lineItemRole: orderLineItems.lineItemRole,
        workflowState: orderLineItems.workflowState,
        lifecycleStatus: orderLineItems.status,
        isService: products.isService,
        requiresProductionJob: products.requiresProductionJob,
        workflowIntent: products.workflowIntent,
        defaultStationKey: productTypes.defaultStationKey,
        jobStationKey: productionJobs.stationKey,
        jobId: productionJobs.id,
        jobStatus: productionJobs.status,
      })
      .from(orders)
      .leftJoin(orderStatusPills, and(
        eq(orderStatusPills.id, orders.statusPillId),
        eq(orderStatusPills.organizationId, orders.organizationId),
      ))
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .leftJoin(orderLineItems, eq(orderLineItems.orderId, orders.id))
      .leftJoin(products, eq(products.id, orderLineItems.productId))
      .leftJoin(productTypes, eq(productTypes.id, products.productTypeId))
      .leftJoin(productionJobs, and(
        eq(productionJobs.lineItemId, orderLineItems.id),
        eq(productionJobs.organizationId, organizationId),
      ))
      .where(and(
        eq(orders.organizationId, organizationId),
        or(isQualifiedCurrentStatus, eq(orders.status, 'operationally_complete'), eq(orders.state, 'closed')),
        isNull(orders.canceledAt),
      )),
    db
      .select({
        orderId: orders.id,
        customerId: orders.customerId,
        orderNumber: orders.orderNumber,
        displayNumber: orders.displayNumber,
        jobNumber: orders.jobNumber,
        label: orders.label,
        poNumber: orders.poNumber,
        customerName: customers.companyName,
        dueDate: orders.dueDate,
        shippingMethod: orders.shippingMethod,
        status: orders.status,
        state: orders.state,
        statusPillId: orders.statusPillId,
        statusPillValue: orders.statusPillValue,
        statusPillName: orderStatusPills.name,
        statusPillColor: orderStatusPills.color,
      })
      .from(orders)
      .leftJoin(orderStatusPills, and(
        eq(orderStatusPills.id, orders.statusPillId),
        eq(orderStatusPills.organizationId, orders.organizationId),
      ))
      .leftJoin(customers, eq(customers.id, orders.customerId))
      .where(and(eq(orders.organizationId, organizationId), isNull(orders.canceledAt))),
  ]);

  // Fulfillment is deliberately independent of production/order status. The canonical
  // eligibility projection owns the remaining-quantity semantics for physical work.
  const eligibility = fulfillmentCandidates.length
    ? await new FulfillmentDashboardRepo(db).listLineEligibility(organizationId, { orderIds: fulfillmentCandidates.map((order) => order.orderId) })
    : [];
  const remainingByOrderId = new Map<string, number>();
  for (const line of eligibility) {
    if (!line.projection.requiresFulfillment || line.projection.remainingQuantity <= 0) continue;
    remainingByOrderId.set(line.orderId, (remainingByOrderId.get(line.orderId) ?? 0) + line.projection.remainingQuantity);
  }

  const canonicalProduction = filterCanonicalProductionReportRows(rows);
  const report = buildDailyProductionReport({
    organizationName: organization[0]?.name || "PrintersHero",
    asOf: calendarDateInTimezone(new Date(), timezone),
    timezone,
    rows: canonicalProduction.rows,
    fulfillmentRows: fulfillmentCandidates.map((order) => ({
      ...order,
      remainingQuantity: remainingByOrderId.get(order.orderId) ?? 0,
    })),
  });

  return {
    ...report,
    diagnostics: {
      ...report.diagnostics,
      activeOrdersOutsideReportStatus: 0,
      completedOrdersWithOutstandingProduction: canonicalProduction.conflictOrderIds.length,
      completedOrderConflictIds: canonicalProduction.conflictOrderIds,
    },
  };
}
