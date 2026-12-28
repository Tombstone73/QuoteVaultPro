import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";

import { customerCreditSummaries, invoices, orderLineItems, orders, payments, products } from "@shared/schema";
import { buildCustomerCreditExposure, creditExposureFromTotals, parseMoneyToCents, type CustomerCreditExposure, type CustomerExposureInvoice } from "@shared/customerCreditExposure";
import { unbilledOrderExposureCents } from "@shared/orderCreditHold";
import { db } from "../db";
import { customerReceivableDaysOverdue, customerReceivableDueDate, projectCustomerExposureInvoice } from "../lib/customerInvoiceReceivables";
import { canonicalInvoiceCustomerId } from "./invoiceCustomerProjection";

export type CreditCustomer = { id: string; creditLimit?: unknown; creditLimitConfiguredAt?: unknown };
type ExposureReader = Pick<typeof db, 'select'>;

const inactiveInvoiceStatuses = ["void", "voided", "cancelled", "canceled"];
const activeOrderStates = ["open", "production_complete"];
const inactiveOrderStatuses = ["cancelled", "canceled"];

function isCreditLimitConfigured(customer: CreditCustomer): boolean {
  return customer.creditLimitConfiguredAt != null;
}

function emptyExposure(customer: CreditCustomer): CustomerCreditExposure {
  return buildCustomerCreditExposure(customer.creditLimit, [], {
    creditLimitConfigured: isCreditLimitConfigured(customer),
  });
}

async function paymentRowsByInvoice(organizationId: string, invoiceIds: string[], runner: ExposureReader) {
  const result = new Map<string, any[]>();
  for (let index = 0; index < invoiceIds.length; index += 500) {
    const batch = invoiceIds.slice(index, index + 500);
    const rows = await runner.select().from(payments).where(and(
      eq(payments.organizationId, organizationId),
      inArray(payments.invoiceId, batch),
    ));
    for (const payment of rows) result.set(payment.invoiceId, [...(result.get(payment.invoiceId) ?? []), payment]);
  }
  return result;
}

/**
 * Tenant-scoped financial position read model. Invoice classification uses the
 * canonical approval state and payment rollup. Active Order value not covered by active
 * invoices contributes pending billing; Open Work is separate.
 */
export async function getCustomerCreditExposures(
  organizationId: string,
  customers: CreditCustomer[],
  runner: ExposureReader = db,
  aging?: { businessDate: string; timezone: string },
): Promise<Map<string, CustomerCreditExposure & { overdueArCents?: number }>> {
  const result = new Map<string, CustomerCreditExposure & { overdueArCents?: number }>();
  if (customers.length === 0) return result;

  const customerIds = Array.from(new Set(customers.map((customer) => customer.id))).filter(Boolean);
  if (customerIds.length === 0) return result;

  const [invoiceRows, activeOrders, physicalOrderRows] = await Promise.all([
    runner.select({ invoice: invoices, canonicalCustomerId: canonicalInvoiceCustomerId })
      .from(invoices)
      .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
      .where(and(eq(invoices.organizationId, organizationId), inArray(canonicalInvoiceCustomerId, customerIds))),
    runner.select({ id: orders.id, customerId: orders.customerId, total: orders.total })
      .from(orders).where(and(
        eq(orders.organizationId, organizationId),
        inArray(orders.customerId, customerIds),
        inArray(orders.state, activeOrderStates as any),
        isNull(orders.canceledAt),
        notInArray(orders.status, inactiveOrderStatuses as any),
      )),
    runner.select({ orderId: orderLineItems.orderId })
      .from(orderLineItems)
      .innerJoin(orders, eq(orders.id, orderLineItems.orderId))
      .innerJoin(products, eq(products.id, orderLineItems.productId))
      .where(and(
        eq(orders.organizationId, organizationId),
        eq(products.organizationId, organizationId),
        inArray(orders.customerId, customerIds),
        inArray(orders.state, activeOrderStates as any),
        isNull(orders.canceledAt),
        notInArray(orders.status, inactiveOrderStatuses as any),
        notInArray(products.workflowIntent, ["service_fee"] as any),
        notInArray(orderLineItems.lineItemRole, ["parent"] as any),
      )),
  ]);

  const paymentsByInvoice = await paymentRowsByInvoice(organizationId, invoiceRows.map((row) => row.invoice.id), runner);
  // Coverage for one customer cannot depend on who else was on the same page.
  const activeOrderOwners = new Map(activeOrders.map((order) => [order.id, order.customerId]));
  const activeInvoiceTotals = new Map<string, number>();
  const invoiceRowsByCustomer = new Map<string, CustomerExposureInvoice[]>();
  const overdueByCustomer = new Map<string, number>();
  for (const row of invoiceRows) {
    const invoice = row.invoice;
    const status = String(invoice.status || "").toLowerCase();

    const customerId = row.canonicalCustomerId;
    if (!customerId || !customerIds.includes(customerId)) continue;
    const { display, exposure, bucket } = projectCustomerExposureInvoice(invoice, paymentsByInvoice.get(invoice.id) ?? []);
    if (aging && bucket === 'outstanding_ar') {
      const dueDate = customerReceivableDueDate(invoice, aging.timezone);
      if ((customerReceivableDaysOverdue(dueDate, aging.businessDate, bucket) ?? 0) > 0) {
        overdueByCustomer.set(customerId, (overdueByCustomer.get(customerId) ?? 0) + exposure.remainingCents);
      }
    }
    if (invoice.orderId && activeOrderOwners.get(invoice.orderId) === customerId && !inactiveInvoiceStatuses.includes(status)) {
      activeInvoiceTotals.set(invoice.orderId, (activeInvoiceTotals.get(invoice.orderId) ?? 0) + display.totalCents);
    }
    const customerInvoices = invoiceRowsByCustomer.get(customerId) ?? [];
    customerInvoices.push(exposure);
    invoiceRowsByCustomer.set(customerId, customerInvoices);
  }

  const physicalOrderIds = new Set(physicalOrderRows.map((row) => row.orderId));
  const unbilledByCustomer = new Map<string, number>();
  const openWorkByCustomer = new Map<string, number>();
  for (const order of activeOrders) {
    if (!order.customerId) continue;
    const totalCents = Math.max(0, parseMoneyToCents(order.total));
    const unbilledCents = unbilledOrderExposureCents(totalCents, activeInvoiceTotals.get(order.id) ?? 0);
    unbilledByCustomer.set(order.customerId, (unbilledByCustomer.get(order.customerId) ?? 0) + unbilledCents);
    if (physicalOrderIds.has(order.id)) {
      openWorkByCustomer.set(order.customerId, (openWorkByCustomer.get(order.customerId) ?? 0) + totalCents);
    }
  }

  for (const customer of customers) {
    const position = buildCustomerCreditExposure(customer.creditLimit, invoiceRowsByCustomer.get(customer.id) ?? [], {
      creditLimitConfigured: isCreditLimitConfigured(customer),
      unbilledOpenOrdersCents: unbilledByCustomer.get(customer.id) ?? 0,
      openWorkCents: openWorkByCustomer.get(customer.id) ?? 0,
    });
    result.set(customer.id, { ...position, ...(aging ? { overdueArCents: overdueByCustomer.get(customer.id) ?? 0 } : {}) });
  }
  return result;
}

/** Read the ready projection only. Missing rows must never appear as zero debt. */
export async function getPersistedCustomerCreditExposures(
  organizationId: string,
  customers: CreditCustomer[],
  runner: ExposureReader = db,
): Promise<Map<string, CustomerCreditExposure>> {
  if (!customers.length) return new Map();

  // The persisted projection holds the approved cutover balance for imports.
  // When a customer has post-import ledger activity, use the same canonical
  // read as Customer Detail so credit policy sees the settled balance too.
  const customerIds = customers.map(customer => customer.id);
  const importedSettlement = runner.select({ customerId: canonicalInvoiceCustomerId.as('effective_customer_id') })
    .from(invoices)
    .leftJoin(orders, and(eq(orders.id, invoices.orderId), eq(orders.organizationId, organizationId)))
    .innerJoin(payments, and(eq(payments.invoiceId, invoices.id), eq(payments.organizationId, organizationId)))
    .where(and(eq(invoices.organizationId, organizationId), inArray(canonicalInvoiceCustomerId, customerIds),
      eq(invoices.historicalArState, 'historical_open_ar_reconciled')))
    .groupBy(canonicalInvoiceCustomerId).as('imported_settlements');
  const rows = await runner.select({
    summary: customerCreditSummaries,
    hasImportedSettlement: sql<boolean>`${importedSettlement.customerId} is not null`,
  }).from(customerCreditSummaries).leftJoin(importedSettlement, eq(importedSettlement.customerId, customerCreditSummaries.customerId)).where(and(
    eq(customerCreditSummaries.organizationId, organizationId),
    inArray(customerCreditSummaries.customerId, customerIds),
  ));
  const byCustomer = new Map(rows.map(({ summary, hasImportedSettlement }) => [summary.customerId, { summary, hasImportedSettlement }]));
  const live = await getCustomerCreditExposures(organizationId, customers.filter(customer => byCustomer.get(customer.id)?.hasImportedSettlement), runner);
  const result = new Map<string, CustomerCreditExposure>();
  for (const customer of customers) {
    const row = byCustomer.get(customer.id);
    if (!row) {
      throw Object.assign(new Error("Customer credit totals are unavailable. Retry or contact support."), { statusCode: 503 });
    }
    result.set(customer.id, live.get(customer.id) ?? creditExposureFromTotals(customer.creditLimit, row.summary, isCreditLimitConfigured(customer)));
  }
  return result;
}

export async function getListCustomerCreditExposures(
  organizationId: string,
  customers: CreditCustomer[],
  runner: ExposureReader = db,
) {
  const enabled = (process.env.CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS ?? "").split(",").map((id) => id.trim());
  return enabled.includes(organizationId)
    ? getPersistedCustomerCreditExposures(organizationId, customers, runner)
    : getCustomerCreditExposures(organizationId, customers, runner);
}

export async function getCustomerCreditExposure(organizationId: string, customer: CreditCustomer, runner: ExposureReader = db, aging?: { businessDate: string; timezone: string }) {
  return (await getCustomerCreditExposures(organizationId, [customer], runner, aging)).get(customer.id)
    ?? { ...emptyExposure(customer), overdueArCents: aging ? 0 : undefined };
}
