import { z } from "zod";
import { purchaseChargeAmount } from "./purchaseOrderWorkflow";

export const vendorCheckOffsetLimitMm = 10;
// The memo baseline must stay above the clear band at the bottom of the top check.
export const vendorCheckMaxDownMm = 4;
const offset = z.number().finite().min(-vendorCheckOffsetLimitMm).max(vendorCheckOffsetLimitMm);

export const vendorCheckAlignmentSchema = z.object({ horizontalMm: offset, verticalMm: z.number().finite().min(-vendorCheckOffsetLimitMm).max(vendorCheckMaxDownMm) }).strict();
export const vendorCheckSchema = vendorCheckAlignmentSchema.extend({
  payee: z.string().trim().min(1, "Enter a payee.").max(160).regex(/^[^\p{Cc}\p{Cf}]+$/u, "Enter the payee on one line."),
  date: z.string().date("Enter a valid check date."),
  amount: purchaseChargeAmount.refine(value => /[1-9]/.test(value), "Enter a positive check amount."),
  memo: z.string().trim().max(160).regex(/^[^\p{Cc}\p{Cf}]*$/u, "Enter the memo on one line."),
  testPrint: z.boolean(),
});

export type VendorCheckAlignment = z.output<typeof vendorCheckAlignmentSchema>;
export type VendorCheck = z.output<typeof vendorCheckSchema>;
