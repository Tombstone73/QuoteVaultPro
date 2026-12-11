import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { type db } from "../db";
import { inboundOrderRecords, orderLineItems, orders, quoteLineItems, quotes } from "@shared/schema";
import { groupQuoteLines } from "@shared/quoteLineOrder";
import type { QuoteConversionLine, QuoteConversionPreview } from "@shared/quoteConversionSelection";
import { fingerprint } from "../operations/readEvidence";
import { getBillableBundleRoots } from "../services/lineItemBundles";
import { enrichLineItemWithEffectivePricing } from "../lib/lineItemPricingPersistence";

type Quote = typeof quotes.$inferSelect;
type QuoteLine = typeof quoteLineItems.$inferSelect;
type OrderLink = { id: string; quoteId: string | null; number: string };
type Selection = Awaited<ReturnType<typeof readQuoteConversionSelection>>;
type Amounts = { subtotal: number; discount: number; shipping: number; tax: number; taxableSubtotal: number };

export class QuoteConversionSelectionError extends Error {
  readonly statusCode = 409;
}

const active = (line: QuoteLine) => line.status !== "canceled" && line.status !== "draft";
const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

function bundleGroups(lines: QuoteLine[]) {
  const activeById = new Map(lines.filter(active).map(line => [line.id, line]));
  const roots = new Map<string, string>();
  let broken = false;
  for (const line of Array.from(activeById.values())) {
    let root = line;
    const visited = new Set([line.id]);
    while (root.parentLineItemId) {
      const parent = activeById.get(root.parentLineItemId);
      if (!parent || visited.has(parent.id)) { broken = true; break; }
      visited.add(parent.id);
      root = parent;
    }
    if (root.lineItemRole === "child") broken = true;
    roots.set(line.id, root.id);
  }
  return { roots, broken };
}

/** Successive rounded boundaries keep every cent, independent of conversion order. */
function apportion(amount: number, weights: number[]): number[] {
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  let weightSoFar = 0;
  let amountSoFar = 0;
  return weights.map((weight, index) => {
    weightSoFar += weight;
    const throughHere = weightTotal ? Math.round(amount * (weightSoFar / weightTotal)) : index === 0 ? amount : amountSoFar;
    const share = throughHere - amountSoFar;
    amountSoFar = throughHere;
    return share;
  });
}

function quoteAmounts(quote: Quote, roots: Array<QuoteLine & { effectiveTotalCents: number }>) {
  const weights = roots.map(line => line.effectiveTotalCents);
  const subtotal = weights.reduce((sum, weight) => sum + weight, 0);
  const taxableWeights = roots.map(line => line.isTaxableSnapshot !== false ? line.effectiveTotalCents : 0);
  const taxableGross = taxableWeights.reduce((sum, weight) => sum + weight, 0);
  const discount = cents(quote.discountAmount);
  const shipping = quote.shippingCents ?? 0;
  const tax = cents(quote.taxAmount);
  const taxableSubtotal = quote.taxableSubtotal == null ? taxableGross - Math.min(discount, taxableGross) : cents(quote.taxableSubtotal);
  const valid = [...weights, discount, shipping, tax, taxableSubtotal].every(amount => Number.isSafeInteger(amount) && amount >= 0)
    && discount <= subtotal && taxableSubtotal <= taxableGross
    && cents(quote.subtotal) === subtotal && cents(quote.totalPrice) === subtotal - discount + tax + shipping;
  const taxableDiscount = apportion(Math.min(discount, taxableGross), taxableWeights);
  const otherDiscount = apportion(discount - Math.min(discount, taxableGross), weights.map((weight, index) => weight - taxableWeights[index]));
  const taxableNet = taxableWeights.map((weight, index) => weight - taxableDiscount[index]);
  const shippingShares = apportion(shipping, weights);
  const taxShares = apportion(tax, taxableNet);
  const taxableShares = apportion(taxableSubtotal, taxableNet);
  return {
    valid,
    apportionsQuoteAmounts: Boolean(discount || shipping || tax),
    byId: new Map<string, Amounts>(roots.map((line, i) => [line.id, {
      subtotal: weights[i], discount: taxableDiscount[i] + otherDiscount[i],
      shipping: shippingShares[i], tax: taxShares[i], taxableSubtotal: taxableShares[i],
    }])),
  };
}

export async function readQuoteConversionSelection(executor: Pick<typeof db, 'select'>, quote: Quote): Promise<{
  preview: QuoteConversionPreview;
  lines: QuoteLine[];
  batches: NonNullable<Quote["conversionManifest"]>["batches"];
  oldOrder: OrderLink | null;
  orderById: Map<string, OrderLink>;
  byId: Map<string, Amounts>;
}> {
  const scope = eq(orders.organizationId, quote.organizationId);
  const [storedLines, linkedOrders, inbound] = await Promise.all([
    executor.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quote.id))
      .orderBy(asc(quoteLineItems.displayOrder), asc(quoteLineItems.id)),
    executor.select({ id: orders.id, quoteId: orders.quoteId, number: sql<string>`coalesce(${orders.displayNumber}, ${orders.orderNumber})` })
      .from(orders).where(and(scope, or(eq(orders.quoteId, quote.id), quote.convertedToOrderId ? eq(orders.id, quote.convertedToOrderId) : undefined)))
      .orderBy(asc(orders.createdAt), asc(orders.id)),
    executor.select({ id: inboundOrderRecords.id }).from(inboundOrderRecords)
      .where(and(eq(inboundOrderRecords.organizationId, quote.organizationId), eq(inboundOrderRecords.createdQuoteId, quote.id))).limit(1),
  ]);
  const orderById = new Map(linkedOrders.map(order => [order.id, order]));
  const lines = groupQuoteLines(storedLines);
  const current = lines.filter(active);
  const activeIds = new Set(current.map(line => line.id));
  const batches = quote.conversionManifest?.batches ?? [];
  const old = !batches.length && Boolean(quote.convertedToOrderId || linkedOrders.length);
  const oldOrder = old ? (quote.convertedToOrderId ? orderById.get(quote.convertedToOrderId) ?? null : linkedOrders.length === 1 ? linkedOrders[0] : null) : null;
  const historicalLinks = old && linkedOrders.length ? await executor.select({ lineId: orderLineItems.quoteLineItemId, orderId: orderLineItems.orderId })
    .from(orderLineItems).where(inArray(orderLineItems.orderId, linkedOrders.filter(order => order.quoteId === quote.id || order.quoteId == null).map(order => order.id))) : [];
  const orderLinks = batches.length
    ? batches.map(batch => ({ id: orderById.has(batch.orderId) ? batch.orderId : null, number: orderById.get(batch.orderId)?.number ?? batch.orderNumber }))
    : linkedOrders.filter(order => order.quoteId === quote.id || order.quoteId == null).map(order => ({ id: order.id, number: order.number }));
  const linkByLine = new Map<string, QuoteConversionLine["order"]>();
  batches.forEach((batch, i) => {
    for (const id of batch.lineIds) linkByLine.set(id, orderLinks[i]);
  });
  for (const id of Array.from(activeIds)) {
    const historicalOrderIds = new Set(historicalLinks.filter(row => row.lineId === id).map(row => row.orderId));
    if (historicalOrderIds.size === 1) {
      linkByLine.set(id, orderLinks.find(order => order.id === historicalOrderIds.values().next().value) ?? null);
    }
  }

  const { roots, broken } = bundleGroups(lines);
  const priced = current.map(enrichLineItemWithEffectivePricing);
  const amounts = quoteAmounts(quote, getBillableBundleRoots(priced));
  const sourceFingerprint = fingerprint([quote.customerId, quote.contactId, quote.label, quote.discountAmount, quote.shippingCents,
    quote.taxRate, quote.taxAmount, quote.taxableSubtotal, quote.subtotal, quote.totalPrice, current], 4_000_000);
  const complete = old || Boolean(quote.convertedToOrderId) || Boolean(batches.length && current.every(line => linkByLine.has(line.id)));
  const changed = Boolean(quote.conversionManifest && sourceFingerprint !== quote.conversionManifest.sourceFingerprint);
  const blockReason = old ? "This quote has a historical order link. Its remaining lines cannot be verified."
    : complete ? null
    : quote.status === "canceled" ? "This quote is canceled."
    : !current.length ? "This quote has no active lines."
    : changed ? "The quote changed after conversion began. Review the linked orders before converting more lines."
    : broken ? "An active line has a missing or invalid bundle relationship. Correct the bundle before converting."
    : null;
  const splitBlockReason = inbound.length ? "An inbound-linked quote must be converted together to keep its source order link accurate."
    : !amounts.valid ? "The saved totals do not reconcile with the active lines. Convert together or review the quote pricing before splitting." : null;
  return {
    lines, batches, oldOrder, orderById, byId: amounts.byId,
    preview: { sourceFingerprint, complete, blockReason, splitBlockReason, orders: orderLinks, apportionsQuoteAmounts: amounts.apportionsQuoteAmounts,
      lines: lines.map((line, index) => {
        const subtotal = amounts.byId.get(line.id)?.subtotal ?? 0;
        return {
          id: line.id, number: index + 1, description: line.description || line.productName,
          width: line.width == null ? null : Number(line.width), height: line.height == null ? null : Number(line.height),
          quantity: line.quantity, totalCents: enrichLineItemWithEffectivePricing(line).effectiveTotalCents, subtotalCents: subtotal,
          groupId: roots.get(line.id) ?? line.id,
          state: linkByLine.has(line.id) ? "converted" : !active(line) ? "inactive" : complete || blockReason ? "unavailable" : "eligible",
          order: linkByLine.get(line.id) ?? null,
        };
      }),
    },
  };
}

export function planQuoteConversion(selection: Selection, selectedLineIds?: readonly string[], expectedSourceFingerprint?: string) {
  const { preview, lines, batches, oldOrder, byId } = selection;
  const requested = selectedLineIds && new Set(selectedLineIds);
  if (requested && (!requested.size || requested.size !== selectedLineIds?.length)) {
    throw new QuoteConversionSelectionError("Select each quote line only once.");
  }
  const replay = requested && batches.find(batch => batch.lineIds.length === requested.size && batch.lineIds.every(id => requested.has(id)));
  if (replay) return { reuse: replay.orderId, lines: [], amounts: null, completes: preview.complete };
  if (!requested && preview.complete) {
    const reuse = oldOrder?.id ?? batches.at(-1)?.orderId;
    if (reuse) return { reuse, lines: [], amounts: null, completes: true };
  }
  if (preview.blockReason || preview.complete) throw new QuoteConversionSelectionError(preview.blockReason ?? "The selected lines are already converted.");
  if (expectedSourceFingerprint && expectedSourceFingerprint !== preview.sourceFingerprint) {
    throw new QuoteConversionSelectionError("The quote changed since you opened the conversion. Reopen the review and try again.");
  }
  const eligible = preview.lines.filter(line => line.state === "eligible");
  const selected = requested ? eligible.filter(line => requested.has(line.id)) : eligible;
  if (requested && selected.length !== requested.size) throw new QuoteConversionSelectionError("A selected line is unavailable or was already converted. Refresh the quote.");
  const ids = new Set(selected.map(line => line.id));
  const groupIds = new Set(selected.map(line => line.groupId));
  if (eligible.some(line => groupIds.has(line.groupId) && !ids.has(line.id))) {
    throw new QuoteConversionSelectionError("Select every active line in the bundle together.");
  }
  const completes = selected.length === eligible.length;
  const split = batches.length > 0 || !completes;
  if (split && preview.splitBlockReason) throw new QuoteConversionSelectionError(preview.splitBlockReason);
  const amounts = split ? selected.reduce<Amounts>((sum, line) => {
    const share = byId.get(line.id);
    if (!share) return sum;
    return { subtotal: sum.subtotal + share.subtotal, discount: sum.discount + share.discount,
      shipping: sum.shipping + share.shipping, tax: sum.tax + share.tax, taxableSubtotal: sum.taxableSubtotal + share.taxableSubtotal };
  }, { subtotal: 0, discount: 0, shipping: 0, tax: 0, taxableSubtotal: 0 }) : null;
  return { reuse: null, lines: lines.filter(line => ids.has(line.id)), amounts, completes };
}
