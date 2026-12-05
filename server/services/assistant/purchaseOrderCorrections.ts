export type PurchaseOrderRequestedLine = {
  productName: string; quantity: number; width: number | null; height: number | null; options: string;
  versionCount?: number | null;
};
export type PurchaseOrderPrice = { basis: "unit" | "line_total" | "order_total"; amountCents: number };

/** Order totals need allocation/tax/shipping review; never silently divide them across lines. */
export function purchaseOrderLineTotal(price: PurchaseOrderPrice | null | undefined, quantity: number): number | null {
  if (!price || price.basis === "order_total" || !Number.isSafeInteger(price.amountCents) || price.amountCents < 0) return null;
  const total = price.basis === "unit" ? price.amountCents * quantity : price.amountCents;
  return Number.isSafeInteger(total) ? total : null;
}
