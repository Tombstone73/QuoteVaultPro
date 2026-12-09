import { z } from "zod";

export const purchasingCommandNames = ["purchasing.attach_vendor_document", "purchasing.create_draft_from_vendor_document"] as const;
export type PurchasingCommandName = typeof purchasingCommandNames[number];
export function isPurchasingCommand(name: unknown): name is PurchasingCommandName {
  return purchasingCommandNames.some(command => command === name);
}

// 100 reviewed lines, their individual field overrides, and header/charge decisions.
export const purchasingReviewSchema = z.array(z.object({
  label:z.string().min(1).max(512),value:z.string().min(1).max(128_000),
}).strict()).min(1).max(1_200);
