import { z } from "zod";
import {
  analyticsCustomerBalanceInputSchema,
  analyticsCustomerBalanceResultSchema,
  analyticsCustomerProductSalesInputSchema,
  analyticsCustomerProductSalesResultSchema,
  analyticsCustomerUninvoicedOrdersInputSchema,
  analyticsCustomerUninvoicedOrdersResultSchema,
  analyticsResolveCustomerInputSchema,
  analyticsResolveCustomerResultSchema,
} from "@shared/aiReportingContracts";
import {
  AssistantAnalyticsReportingRepository,
  type AssistantAnalyticsCustomerRecord,
  type AssistantAnalyticsDateWindow,
  type AnalyticsGrouping,
  type AnalyticsRankingMetric,
} from "../../storage/assistantAnalyticsReporting.repo";
import type { AssistantToolAdapter, AssistantToolAdapters, AssistantTrustedToolContext } from "./toolRegistry";

type ResolveInput = z.infer<typeof analyticsResolveCustomerInputSchema>;
type CustomerProductSalesInput = z.infer<typeof analyticsCustomerProductSalesInputSchema>;
type CustomerUninvoicedOrdersInput = z.infer<typeof analyticsCustomerUninvoicedOrdersInputSchema>;

const FALLBACK_TIMEZONE = "UTC";

export interface AssistantAnalyticsReportingToolDependencies {
  repository?: Pick<AssistantAnalyticsReportingRepository, "getOrganizationTimezone" | "resolveCustomer" | "customerProductSales" | "customerUninvoicedOrders">;
  now?: () => Date;
  /** Test-only fallback when organization settings have no valid IANA zone. */
  timezone?: string;
  getAccountsReceivableReport?: typeof import("../accountsReceivableReport").getAccountsReceivableReport;
}

function validTimezone(value: string | null | undefined): string {
  try {
    if (value) new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value || FALLBACK_TIMEZONE;
  } catch {
    return FALLBACK_TIMEZONE;
  }
}

function zonedParts(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const part = (name: string) => Number(parts.find((item) => item.type === name)?.value ?? 0);
  return { year: part("year"), month: part("month"), day: part("day"), hour: part("hour"), minute: part("minute"), second: part("second") };
}

/** Convert a tenant-calendar midnight to UTC without relying on the server
 * process timezone. The second offset pass handles DST transitions. */
export function analyticsLocalMidnightToUtc(year: number, month: number, day: number, timezone: string): Date {
  const candidate = Date.UTC(year, month - 1, day);
  const initial = zonedParts(new Date(candidate), timezone);
  const observed = Date.UTC(initial.year, initial.month - 1, initial.day, initial.hour, initial.minute, initial.second);
  const adjusted = candidate - (observed - candidate);
  const final = zonedParts(new Date(adjusted), timezone);
  const finalObserved = Date.UTC(final.year, final.month - 1, final.day, final.hour, final.minute, final.second);
  return new Date(adjusted - (finalObserved - candidate));
}

export function analyticsDateWindow(start: string, end: string, timezone: string): AssistantAnalyticsDateWindow {
  const [startYear, startMonth, startDay] = start.split("-").map(Number);
  const [endYear, endMonth, endDay] = end.split("-").map(Number);
  const dayAfterEnd = new Date(Date.UTC(endYear, endMonth - 1, endDay + 1));
  return {
    start: analyticsLocalMidnightToUtc(startYear, startMonth, startDay, timezone),
    endExclusive: analyticsLocalMidnightToUtc(dayAfterEnd.getUTCFullYear(), dayAfterEnd.getUTCMonth() + 1, dayAfterEnd.getUTCDate(), timezone),
  };
}

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function customerSource(customer: AssistantAnalyticsCustomerRecord, capturedAt: string) {
  return {
    label: customer.displayName,
    href: `/customers/${customer.id}`,
    entityType: "customer" as const,
    entityId: customer.id,
    capturedAt,
  };
}

function customerResultSource(customer: AssistantAnalyticsCustomerRecord) {
  return { label: customer.displayName, href: `/customers/${customer.id}` };
}

function resolvedCustomerData(customer: AssistantAnalyticsCustomerRecord) {
  return {
    id: customer.id,
    displayName: customer.displayName,
    resolutionType: customer.resolutionType,
    contactId: customer.contactId,
    contactName: customer.contactName,
    explanation: customer.explanation,
    sourceLink: customerResultSource(customer),
  };
}

function alternativesWarning(query: string, alternatives: AssistantAnalyticsCustomerRecord[]) {
  if (!alternatives.length) return `No customer matches ${query}.`;
  return `More than one customer may match ${query}. Choose one of: ${alternatives.map((item) => item.displayName).join(", ")}.`;
}

async function resolveExactCustomer(
  repository: Pick<AssistantAnalyticsReportingRepository, "resolveCustomer">,
  organizationId: string,
  query: string,
) {
  const result = await repository.resolveCustomer(organizationId, query);
  return result.confidence === "exact" && result.customer ? result.customer : null;
}

/** Read-only Stage 8 tools. Inputs deliberately omit tenant, actor, route,
 * SQL, and timezone: each is supplied or derived on the server. */
export function createAssistantAnalyticsReportingToolAdapters(
  deps: AssistantAnalyticsReportingToolDependencies = {},
): AssistantToolAdapters {
  const repository = deps.repository ?? new AssistantAnalyticsReportingRepository();
  const now = deps.now ?? (() => new Date());
  const getAccountsReceivableReport = deps.getAccountsReceivableReport ?? (async (input) => {
    const service = await import("../accountsReceivableReport");
    return service.getAccountsReceivableReport(input);
  });
  const timezoneFor = async (organizationId: string) => validTimezone(
    ("getOrganizationTimezone" in repository ? await repository.getOrganizationTimezone(organizationId) : null) ?? deps.timezone,
  );

  const customerProductSales = async (rawInput: unknown, context: AssistantTrustedToolContext) => {
    const input = analyticsCustomerProductSalesInputSchema.parse(rawInput) as CustomerProductSalesInput;
    const customerQuery = input.customer.id ?? input.customer.name!;
    const resolution = await repository.resolveCustomer(context.scope.organizationId, customerQuery);
    const customer = resolution.confidence === "exact" && resolution.customer ? resolution.customer : null;
    if (!customer) return {
      status: "not_found" as const,
      data: null,
      warning: alternativesWarning(customerQuery, resolution.alternatives),
    };

    const [capturedAt, timezone] = await Promise.all([
      Promise.resolve(now().toISOString()),
      timezoneFor(context.scope.organizationId),
    ]);
    const rows = await repository.customerProductSales(
      context.scope.organizationId,
      customer.id,
      analyticsDateWindow(input.dateRange.start, input.dateRange.end, timezone),
      input.grouping as AnalyticsGrouping,
      input.rankingMetric as AnalyticsRankingMetric,
      input.limit,
    );
    const totalRevenueCents = rows[0]?.totalRevenueCents ?? 0;
    const data = analyticsCustomerProductSalesResultSchema.parse({
      customer: { id: customer.id, displayName: customer.displayName, sourceLink: customerResultSource(customer) },
      dateRange: input.dateRange,
      totalRevenueCents,
      rows: rows.map((row, index) => ({
        label: row.label,
        productId: row.productId,
        revenueCents: row.revenueCents,
        quantity: row.quantity,
        invoiceCount: row.invoiceCount,
        orderCount: row.orderCount,
        averageUnitPriceCents: row.averageUnitPriceCents,
        shareOfCustomerRevenue: totalRevenueCents ? row.revenueCents / totalRevenueCents : 0,
        rank: index + 1,
        firstPurchaseAt: iso(row.firstPurchaseAt),
        latestPurchaseAt: iso(row.latestPurchaseAt),
        sourceRecordCount: row.sourceRecordCount,
        groupingRationale: row.groupingRationale,
      })),
      warnings: ["Revenue is calculated from posted native invoice-line snapshots. Draft, void, and imported QuickBooks snapshot invoices are excluded."],
      timezone,
    });
    return {
      status: "succeeded" as const,
      data,
      provenance: { sourceLinks: [customerSource(customer, capturedAt)], freshness: { capturedAt } },
    };
  };

  const customerUninvoicedOrders = async (rawInput: unknown, context: AssistantTrustedToolContext) => {
    const input = analyticsCustomerUninvoicedOrdersInputSchema.parse(rawInput) as CustomerUninvoicedOrdersInput;
    const customerQuery = input.customer.id ?? input.customer.name!;
    const resolution = await repository.resolveCustomer(context.scope.organizationId, customerQuery);
    const customer = resolution.confidence === "exact" && resolution.customer ? resolution.customer : null;
    if (!customer) return {
      status: "not_found" as const,
      data: null,
      warning: alternativesWarning(customerQuery, resolution.alternatives),
    };
    if (!("customerUninvoicedOrders" in repository) || typeof repository.customerUninvoicedOrders !== "function") {
      throw new Error("The customer uninvoiced-orders repository adapter is not configured.");
    }
    const [capturedAt, timezone] = await Promise.all([
      Promise.resolve(now().toISOString()),
      timezoneFor(context.scope.organizationId),
    ]);
    const orders = await repository.customerUninvoicedOrders(
      context.scope.organizationId,
      customer.id,
      analyticsDateWindow(input.dateRange.start, input.dateRange.end, timezone),
      input.limit,
    );
    const data = analyticsCustomerUninvoicedOrdersResultSchema.parse({
      customer: resolvedCustomerData(customer),
      dateRange: input.dateRange,
      totalOrderValueCents: orders.reduce((total, order) => total + order.orderTotalCents, 0),
      orders: orders.map((order) => ({
        ...order,
        orderDate: iso(order.orderDate),
        sourceLink: { label: order.orderNumber, href: `/orders/${order.orderId}` },
      })),
      warnings: ["Uninvoiced order value covers only the bounded returned orders, not a complete customer total or invoice balance, and is not included in posted revenue."],
      timezone,
    });
    return {
      status: "succeeded" as const,
      data,
      provenance: {
        sourceLinks: [
          customerSource(customer, capturedAt),
          ...orders.map((order) => ({ label: order.orderNumber, href: `/orders/${order.orderId}`, entityType: "order" as const, entityId: order.orderId, capturedAt })),
        ].slice(0, 10),
        freshness: { capturedAt },
      },
    };
  };

  return {
    "analytics.customer_balance": {
      async execute(rawInput, context) {
        const input = analyticsCustomerBalanceInputSchema.parse(rawInput);
        const query = input.customer.id ?? input.customer.name!;
        const resolution = await repository.resolveCustomer(context.scope.organizationId, query);
        const customer = resolution.confidence === "exact" ? resolution.customer : null;
        if (!customer) return { status: "not_found", data: null, warning: alternativesWarning(query, resolution.alternatives) };
        const capturedAt = now().toISOString();
        const ar = await getAccountsReceivableReport({ organizationId: context.scope.organizationId, filters: { customerId: customer.id }, now: new Date(capturedAt) });
        // The canonical summary covers all qualifying rows before pagination.
        // Never sum pageRows or invoice_activity to establish customer A/R.
        const data = analyticsCustomerBalanceResultSchema.parse({
          customer: resolvedCustomerData(customer), asOf: ar.asOf,
          invoiceOutstandingCents: ar.summary.totalOutstandingCents, openInvoiceCount: ar.totalCount,
          warnings: ["Current invoice outstanding includes qualifying reconciled historical A/R. Uninvoiced work is excluded. Unapplied account credits are not deducted; this is not the net customer statement amount due."],
        });
        return { status: "succeeded", data, provenance: { sourceLinks: [customerSource(customer, capturedAt), { label: "Accounts Receivable", href: "/reports/accounts-receivable", capturedAt }], freshness: { capturedAt } } };
      },
    },
    "analytics.resolve_customer": createAssistantCustomerResolutionTool({ repository, now }),
    "analytics.customer_product_sales": { execute: customerProductSales },
    // The allowlist entry is owned by the central registry; this adapter cannot
    // become callable until it is registered with the same finance-read policy.
    "analytics.customer_uninvoiced_orders": { execute: customerUninvoicedOrders },
  } as AssistantToolAdapters;
}

export function createAssistantCustomerResolutionTool(deps: {
  repository?: Pick<AssistantAnalyticsReportingRepository, "resolveCustomer">;
  now?: () => Date;
} = {}): AssistantToolAdapter<ResolveInput> {
  const repository = deps.repository ?? new AssistantAnalyticsReportingRepository();
  const now = deps.now ?? (() => new Date());
  return { async execute(rawInput, context) {
    const input = analyticsResolveCustomerInputSchema.parse(rawInput);
    const capturedAt = now().toISOString();
    const resolution = await repository.resolveCustomer(context.scope.organizationId, input.query);
    if (resolution.confidence === "none") return { status: "not_found", data: null, warning: alternativesWarning(input.query, []) };
    const data = analyticsResolveCustomerResultSchema.parse({
      customer: resolution.customer ? resolvedCustomerData(resolution.customer) : null,
      alternatives: resolution.alternatives.map(resolvedCustomerData),
      confidence: resolution.confidence,
    });
    const sourceLinks = [
      ...(resolution.customer ? [customerSource(resolution.customer, capturedAt)] : []),
      ...resolution.alternatives.map((customer) => customerSource(customer, capturedAt)),
    ].slice(0, 10);
    return {
      status: resolution.confidence === "exact" ? "succeeded" : "partial",
      data,
      provenance: { sourceLinks, freshness: { capturedAt } },
      ...(resolution.confidence === "ambiguous" ? { warning: alternativesWarning(input.query, resolution.alternatives) } : {}),
    };
  } };
}

export { resolveExactCustomer };
