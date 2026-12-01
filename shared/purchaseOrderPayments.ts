import { z } from "zod";
import { formatScaledDecimal, purchaseChargeAmount, purchasePaymentMethods, scaledDecimal } from "./purchaseOrderWorkflow";
import type { StaffPaymentMethod } from "./paymentMethodCatalog";

const payableStatuses = ["issued", "sent", "partially_received", "received", "closed"];
export const canRecordPurchaseOrderPayment = (status: string) => payableStatuses.includes(status);

const paymentMethod = z.custom<StaffPaymentMethod>(value => purchasePaymentMethods.some(method => method.id === value), {
  message: "Select a payment method.",
});

export const recordPurchaseOrderPaymentSchema = z.object({
  requestId: z.string().uuid().toLowerCase(),
  amount: purchaseChargeAmount.refine(value => /[1-9]/.test(value), "Enter a positive payment amount.")
    .transform(value => formatScaledDecimal(scaledDecimal(value, 2), 2)),
  method: paymentMethod,
  paymentDate: z.string().date(),
  reference: z.string().trim().max(150).nullish().transform(value => value || null),
  notes: z.string().trim().max(1000).nullish().transform(value => value || null),
}).strict().refine(input => input.method !== "check" || input.reference, {
  path: ["reference"], message: "Enter the check number.",
});

export const voidPurchaseOrderPaymentSchema = z.object({
  reason: z.string().trim().min(1, "Enter the reason for voiding this entry.").max(1000),
}).strict();

export type RecordPurchaseOrderPayment = z.output<typeof recordPurchaseOrderPaymentSchema>;

export type PurchaseOrderPaymentEntry = {
  id: string;
  amount: string;
  currency: "USD";
  method: StaffPaymentMethod;
  paymentDate: string;
  reference: string | null;
  notes: string | null;
  recordedBy: string | null;
  createdAt: string;
  voidedAt: string | null;
  voidedBy: string | null;
  voidReason: string | null;
};

export type PurchaseOrderPaymentHistory = {
  currency: "USD";
  entries: PurchaseOrderPaymentEntry[];
  totalPayable: string | null;
  totalPaid: string;
  balance: string | null;
  status: "unpaid" | "partially_paid" | "paid" | null;
};
