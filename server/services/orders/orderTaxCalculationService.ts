import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";

import { companySettings, customers, orderLineItems, orders, organizations, portalStorefrontCarts, products } from "@shared/schema";
import { calculateQuoteOrderTotals, getOrganizationTaxSettings, type LineItemInput, type OrderTaxPolicy } from "../../quoteOrderPricing";
import { db } from "../../db";
import { synchronizeOrderBackedInvoiceFromOrderInTransaction } from "../../invoicesService";
import { scopedOrderLine, scopedOrderLineId } from "../../lib/financialRepairTenantScope";
import { getBillableBundleRoots } from "../lineItemBundles";
import { validateDirectOrderDiscount } from "./directOrderDiscount";
import type { TaxAddress } from "../../pricingService";

type TaxableOrderLine = {
  id?: string;
  productId: string;
  totalPrice: string | number | null | undefined;
  parentLineItemId?: string | null;
  lineItemRole?: string | null;
  taxCategoryId?: string | null;
  taxabilityOverride?: boolean | null;
};

export function resolveEffectiveLineTaxability(
  taxabilityOverride: boolean | null | undefined,
  productIsTaxable: boolean | null | undefined,
) {
  return typeof taxabilityOverride === "boolean" ? taxabilityOverride : productIsTaxable ?? true;
}

export function resolveOrderTaxPolicy(
  taxOverrideMode: "auto" | "exempt" | "rate" | string | null | undefined,
  taxRateOverride: string | number | null | undefined,
): OrderTaxPolicy {
  const rawMode = String(taxOverrideMode ?? "auto").toLowerCase();
  if (rawMode === "exempt") return { mode: "exempt" };
  if (rawMode === "rate") {
    const parsedRate = Number(taxRateOverride ?? 0);
    return { mode: "rate", rate: Number.isFinite(parsedRate) ? Math.max(0, Math.min(1, parsedRate)) : 0 };
  }
  return { mode: "auto" };
}

async function calculateTaxForLines(executor: any, input: {
  organizationId: string;
  customerId?: string | null;
  lines: TaxableOrderLine[];
  taxOverrideMode?: "auto" | "exempt" | "rate" | string | null;
  taxRateOverride?: string | number | null;
  discount?: number;
  shippingTaxAddresses?: { shipFrom: TaxAddress | null; shipTo: TaxAddress };
}) {
  const [organization] = await executor.select().from(organizations)
    .where(eq(organizations.id, input.organizationId)).limit(1);
  if (!organization) throw new Error("Organization not found for order tax calculation.");

  const billableLines = getBillableBundleRoots(input.lines);
  const productIds = Array.from(new Set(billableLines.map((line) => String(line.productId)).filter(Boolean)));
  const productRows = productIds.length
    ? await executor.select().from(products).where(and(
      eq(products.organizationId, input.organizationId),
      inArray(products.id, productIds),
    ))
    : [];
  const productMap = new Map<string, any>(productRows.map((product: any) => [String(product.id), product]));

  let customer: any = null;
  if (input.customerId) {
    [customer] = await executor.select().from(customers)
      .where(and(eq(customers.organizationId, input.organizationId), eq(customers.id, input.customerId))).limit(1);
  }

  const taxLines: LineItemInput[] = billableLines.map((line) => ({
    productId: String(line.productId),
    linePrice: Number(line.totalPrice) || 0,
    isTaxable: resolveEffectiveLineTaxability(
      line.taxabilityOverride,
      productMap.get(String(line.productId))?.isTaxable,
    ),
    taxCategoryId: line.taxCategoryId ?? null,
  }));
  const shipTo = customer ? {
    country: customer.country || "US",
    state: customer.state || (organization.settings as any)?.timezone?.split("/")[0] || "CA",
    city: customer.city,
    postalCode: customer.postalCode,
  } : null;
  const taxPolicy = resolveOrderTaxPolicy(input.taxOverrideMode, input.taxRateOverride);
  const totals = await calculateQuoteOrderTotals(taxLines, getOrganizationTaxSettings(organization), customer,
    input.shippingTaxAddresses?.shipFrom ?? null, input.shippingTaxAddresses?.shipTo ?? shipTo, taxPolicy, input.discount);
  return { billableLines, totals };
}

/** The sole server-side tax path for inbound conversion and editable saved-order rollups. */
export async function calculateAuthoritativeOrderTax(input: {
  organizationId: string;
  customerId?: string | null;
  lines: TaxableOrderLine[];
  taxOverrideMode?: "auto" | "exempt" | "rate" | string | null;
  taxRateOverride?: string | number | null;
  executor?: any;
}) {
  return calculateTaxForLines(input.executor ?? db, input);
}

/** Read-only canonical financial projection for an existing Order. Repair and
 * diagnostic tooling must use this rather than recreate Order arithmetic. */
export async function calculateEditableOrderFinancialSnapshot(executor: any, input: {
  organizationId: string;
  orderId: string;
  proposedLineTotal?: { lineItemId:string; totalPrice:string;productId?:string };
  projectedLines?: (typeof orderLineItems.$inferSelect)[];
  proposedHeader?: Partial<Pick<typeof orders.$inferSelect,'customerId'|'discount'|'shippingCents'|'taxOverrideMode'|'taxRateOverride'>>;
}) {
  const [stored] = await executor.select({
    ...getTableColumns(orders),
    storefrontShipping: sql<boolean>`exists (select 1 from ${portalStorefrontCarts}
      where ${portalStorefrontCarts.organizationId} = ${orders.organizationId} and ${portalStorefrontCarts.orderId} = ${orders.id}
      and ${portalStorefrontCarts.status} = 'submitted' and ${portalStorefrontCarts.fulfillment}->>'method' = 'ship')`,
  }).from(orders).where(and(
    eq(orders.id, input.orderId),
    eq(orders.organizationId, input.organizationId),
  )).limit(1);
  if (!stored) return null;
  const { storefrontShipping, ...storedOrder } = stored;
  const order={...storedOrder,...input.proposedHeader};
  // Keep storefront shipping edits on the same destination-based tax path as
  // checkout. Staff and converted pickup Orders retain their existing source.
  let shippingTaxAddresses: { shipFrom: TaxAddress | null; shipTo: TaxAddress } | undefined;
  if (order.shippingMethod === 'ship' && storefrontShipping) {
    const [settings] = await executor.select({ address: companySettings.physicalAddress }).from(companySettings)
      .where(eq(companySettings.organizationId, input.organizationId)).limit(1);
    const origin = settings?.address;
    shippingTaxAddresses = { shipFrom: origin ? {
      country: origin.country || 'US', state: origin.state, city: origin.city, postalCode: origin.postalCode,
    } : null, shipTo: {
      country: order.shipToCountry, state: order.shipToState, city: order.shipToCity, postalCode: order.shipToPostalCode,
    } };
  }
  const storedLines = input.projectedLines ?? await executor.select().from(orderLineItems).where(scopedOrderLine(input.orderId, input.organizationId)).orderBy(orderLineItems.sortOrder, orderLineItems.id);
  const lines = input.proposedLineTotal ? storedLines.map((line:typeof orderLineItems.$inferSelect) => line.id===input.proposedLineTotal!.lineItemId ? {...line,totalPrice:input.proposedLineTotal!.totalPrice,productId:input.proposedLineTotal!.productId??line.productId}:line) : storedLines;
  const { billableLines, totals } = await calculateTaxForLines(executor, {
    organizationId: input.organizationId,
    customerId: order.customerId,
    lines,
    taxOverrideMode: (order as any).taxOverrideMode,
    taxRateOverride: (order as any).taxRateOverride,
    discount: Number(order.discount) || 0,
    shippingTaxAddresses,
  });
  // A later price edit may shrink the selling amount below a saved fixed
  // discount. Abort its transaction rather than persist mismatched tax/total.
  const discount = validateDirectOrderDiscount(order.discount, totals.subtotal);
  const shipping = Math.max(0, Number(order.shippingCents) || 0) / 100;
  return {
    order,
    lines,
    billableLines,
    totals,
    discount,
    shipping,
    total: totals.subtotal - discount + totals.taxAmount + shipping,
  };
}

/**
 * Recomputes commercial order totals from persisted lines and synchronizes its
 * one native editable draft invoice in the same database transaction.
 */
export async function recalculateEditableOrderFinancialsInTransaction(executor: any, input: {
  organizationId: string;
  orderId: string;
  actorUserId?: string | null;
  requireDiscountParity?: boolean;
  requireInvoiceParity?: boolean;
  requireShippingOnlyParity?: boolean;
}) {
    const snapshot = await calculateEditableOrderFinancialSnapshot(executor, input);
    if (!snapshot) return null;
    const { order, billableLines, totals, total } = snapshot;
    await Promise.all(billableLines.map((line, index) => executor.update(orderLineItems).set({
      taxAmount: totals.lineItemsWithTax[index]!.taxAmount.toFixed(2),
      isTaxableSnapshot: totals.lineItemsWithTax[index]!.isTaxableSnapshot,
      updatedAt: new Date(),
    } as any).where(scopedOrderLineId(line.id!, input.organizationId))));
    const [updated] = await executor.update(orders).set({
      subtotal: totals.subtotal.toFixed(2),
      tax: totals.taxAmount.toFixed(2),
      taxRate: totals.taxRate.toFixed(6),
      taxAmount: totals.taxAmount.toFixed(2),
      taxableSubtotal: totals.taxableSubtotal.toFixed(2),
      total: total.toFixed(2),
      updatedAt: new Date(),
    } as any).where(and(eq(orders.id, input.orderId), eq(orders.organizationId, input.organizationId))).returning();
    const invoiceSync = await synchronizeOrderBackedInvoiceFromOrderInTransaction(executor, input);
    if ((input.requireDiscountParity || input.requireInvoiceParity) && invoiceSync.status !== "updated" && invoiceSync.status !== "unchanged") {
      throw Object.assign(new Error("reason" in invoiceSync && invoiceSync.reason
        ? invoiceSync.reason : "The linked Invoice could not be synchronized. Review billing before changing the Order."), {
        code: input.requireInvoiceParity ? "ORDER_INVOICE_SYNC_BLOCKED" : "ORDER_DISCOUNT_INVOICE_BLOCKED", statusCode: 409,
      });
    }
    return updated ?? null;
}

export async function recalculateEditableOrderFinancials(input: {
  organizationId: string;
  orderId: string;
  actorUserId?: string | null;
}) {
  return db.transaction((tx) => recalculateEditableOrderFinancialsInTransaction(tx, input));
}
