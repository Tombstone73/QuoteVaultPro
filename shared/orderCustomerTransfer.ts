import { z } from "zod";

export const orderCustomerTransferTarget = z.object({
  customerId: z.string().trim().min(1).max(128),
}).strict();

export const orderCustomerTransferConfirmation = orderCustomerTransferTarget.extend({
  confirmed: z.literal(true),
  reason: z.string().trim().min(1).max(2000),
  requestId: z.string().uuid(),
  review: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

export type OrderCustomerChangeRequirement = { reviewRequired: false } | { reviewRequired: true; reason: string };

export const ORDER_CUSTOMER_TRANSFER_STALE = "ORDER_CUSTOMER_TRANSFER_STALE";

export type OrderCustomerTransferPreview = {
  orderNumber: string;
  currentCustomer: { id: string | null; name: string };
  newCustomer: { id: string; name: string };
  invoices: Array<{ id: string; number: string; status: string; reapprove: boolean; resend: boolean; quickBooksReview: boolean }>;
  blockers: Array<{ message: string; href?: string }>;
  notes: string[];
  review: string;
};

export type OrderCustomerTransferResult = {
  customerId: string;
  previousCustomerId: string | null;
  invoices: OrderCustomerTransferPreview["invoices"];
  notes: string[];
};
