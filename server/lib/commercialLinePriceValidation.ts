import { and, eq, inArray } from "drizzle-orm";
import { orderLineItems, products } from "@shared/schema";
import { getBillableBundleRoots, isCommerciallyRemovedLine } from "@shared/billableBundleLines";
import { getPersistedBaseCalculatedTotalCents, resolvePersistedLineItemPricing } from "./lineItemPricingPersistence";
import type { db } from "../db";
import { StaffOperationError } from "../operations";

type CommercialLine = {
  id?: string | null;
  parentLineItemId?: string | null;
  lineItemRole?: string | null;
  status?: string | null;
  productId: string;
  description?: string | null;
  productName?: string | null;
  quantity: number;
  totalPrice?: unknown;
  linePrice?: unknown;
  specsJson?: unknown;
  priceOverride?: unknown;
  overridePriceCents?: unknown;
};

export class UnpricedCommercialLineError extends StaffOperationError {
  readonly statusCode = 422;

  constructor(line: Pick<CommercialLine, "description" | "productName">) {
    super(422, `“${line.description || line.productName || "Line item"}” has no selling price. Calculate a price or set an explicit no-charge override before saving.`, "UNPRICED_COMMERCIAL_LINE");
  }
}

export function hasExplicitZeroLinePrice(line: CommercialLine): boolean {
  const pricing = resolvePersistedLineItemPricing({
    baseCalculatedTotalCents: getPersistedBaseCalculatedTotalCents(line),
    quantity: line.quantity,
    body: { ...line, priceOverride: line.priceOverride ?? undefined, overridePriceCents: line.overridePriceCents ?? undefined },
    specsJson: line.specsJson,
    legacyOverridePriceCents: line.overridePriceCents,
  });
  if (pricing.effectiveTotalCents !== 0 || !pricing.hasPriceOverride) return false;
  if (pricing.priceOverrideMode?.startsWith("override_")) return pricing.priceOverrideValueCents === 0;
  return pricing.priceOverrideMode === "apply_discount" &&
    (pricing.priceOverrideValuePercent === 100 ||
      (pricing.baseCalculatedTotalCents > 0 &&
       (pricing.priceOverrideValueCents ?? 0) >= pricing.baseCalculatedTotalCents));
}

export function needsCommercialPrice(line: CommercialLine): boolean {
  const total = line.totalPrice ?? line.linePrice;
  const amount = total == null || total === "" ? NaN : Number(total);
  return !Number.isFinite(amount) || (Math.round(amount * 100) <= 0 &&
    !(amount === 0 && hasExplicitZeroLinePrice(line)));
}

/** Validate customer-charge lines only. Artwork placeholders and historic
 * cancelled lines never enter this validation as prospective charges. */
export async function assertBillableLinePrices(
  executor: Pick<typeof db, "select">,
  organizationId: string,
  lines: CommercialLine[],
): Promise<void> {
  const unpriced = getBillableBundleRoots(lines).filter(needsCommercialPrice);
  if (!unpriced.length) return;
  const allowedProducts = await executor.select({ id: products.id }).from(products).where(and(
    eq(products.organizationId, organizationId),
    eq(products.allowZeroPrice, true),
    inArray(products.id, Array.from(new Set(unpriced.map(line => line.productId)))),
  ));
  const allowed = new Set(allowedProducts.map(product => product.id));
  const invalid = unpriced.find(line => {
    const total = line.totalPrice ?? line.linePrice;
    return !(allowed.has(line.productId) && total != null && total !== "" && Number(total) === 0);
  });
  if (invalid) throw new UnpricedCommercialLineError(invalid);
}

export async function assertSavedOrderLinePrice(
  executor: Pick<typeof db, "select">,
  organizationId: string,
  line: CommercialLine & { orderId: string },
): Promise<void> {
  if (!needsCommercialPrice(line) || isCommerciallyRemovedLine(line)) return;
  if (line.parentLineItemId) {
    const [parent] = await executor.select({
      lineItemRole: orderLineItems.lineItemRole, status: orderLineItems.status,
    }).from(orderLineItems).where(and(
      eq(orderLineItems.id, line.parentLineItemId), eq(orderLineItems.orderId, line.orderId),
    )).limit(1);
    if (parent?.lineItemRole === "parent" && !isCommerciallyRemovedLine(parent)) return;
  }
  await assertBillableLinePrices(executor, organizationId, [line]);
}
