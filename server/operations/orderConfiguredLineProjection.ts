import type { orderLineItems } from "@shared/schema";
import { resolvePersistedLineItemSelectionEntries } from "@shared/lineItemOptionSelections";
import { hydrateLineItemEditPricingState } from "@shared/lineItemPriceOverrides";

type Line = typeof orderLineItems.$inferSelect;
const lineIdentity = (line: Line) => ({
  id: line.id,
  productId: line.productId,
  label: (String(line.specsJson?.customTitle || line.description || "").trim() || "Order line").slice(0, 120),
  quantity: line.quantity,
  width: line.width,
  height: line.height,
  totalPrice: line.totalPrice,
  status: line.status,
  parentLineItemId: line.parentLineItemId,
  lineItemRole: line.lineItemRole,
});

export function projectOrderLinePage(lines: readonly Line[], orderId: string, offset: number, limit: number) {
  const items = lines.slice(offset, offset + limit).map((line, index) => ({ position: offset + index + 1, ...lineIdentity(line) }));
  return {
    orderId, items, total: lines.length, nextOffset: offset + items.length < lines.length ? offset + items.length : null,
    evidenceRecovery: { operation: "orders.lineItems", arguments: { orderId, offset, limit: 1 } },
  };
}

const selectionPageChars = 7_000;

export function projectOrderLineConfiguration(line: Line, offset: number) {
  const options = Object.entries(resolvePersistedLineItemSelectionEntries(line)).sort(([a], [b]) => a.localeCompare(b));
  const selected: { key: string; value?: unknown; label?: string; omitted?: true }[] = [];
  let size = 2, index = offset;
  for (; index < options.length && selected.length < 20; index++) {
    const [key, entry] = options[index];
    const row = { key, value: entry.value, ...(typeof entry.label === "string" && {label:entry.label.slice(0, 120)}) };
    const rowSize = JSON.stringify(row).length + 1;
    if (rowSize > selectionPageChars - 2) {
      const omission = { key: key.slice(0, 120), omitted: true as const };
      const omittedSize = JSON.stringify(omission).length + 1;
      if (size + omittedSize > selectionPageChars) break;
      size += omittedSize;
      selected.push(omission);
    } else {
      if (size + rowSize > selectionPageChars) break;
      size += rowSize;
      selected.push(row);
    }
  }
  const price = hydrateLineItemEditPricingState(line);
  return {
    ...lineIdentity(line),
    orderId: line.orderId, productVariantId: line.productVariantId, pbv2TreeVersionId: line.pbv2TreeVersionId,
    price: {
      effectiveTotalCents: price.effectiveTotalCents, effectiveUnitPriceCents: price.effectiveUnitPriceCents,
      overrideMode: price.priceOverrideMode, overrideValueCents: price.priceOverrideValueCents,
      overridePercent: price.priceOverrideValuePercent, overrideReason: line.overrideReason?.slice(0, 200) ?? null,
    },
    selected,
    selectionCount: options.length,
    nextOptionOffset: index < options.length ? index : null,
    ...(selected.some(option => option.omitted) && {
      oversizedSelection: "Open this order line in Order Details to inspect the full value. To reuse it, use orders.createLine with copy.sourceLineItemId.",
    }),
    evidenceRecovery: { operation: "orders.lineItem", arguments: { lineItemId: line.id, optionOffset: offset } },
  };
}
