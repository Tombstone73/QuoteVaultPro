import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { orders } from "@shared/schema";
import { db } from "../db";
import { defineStaffProtected, StaffOperationError } from "./index";
import { fingerprint } from "./readEvidence";
import { canDuplicateOrderAsQuote, duplicateOrderAsQuote, prepareOrderQuoteCopy } from "../services/orderQuoteCopyService";

export const orderQuoteCopy = defineStaffProtected({
  id: "orders.duplicate_as_quote",
  version: "1",
  description: "Create a new editable draft quote from an order's saved commercial lines and original artwork.",
  input: z.object({ orderId: z.string().min(1).max(128), idempotencyKey: z.string().trim().min(1).max(255) }).strict(),
  transports: [{ method: "POST", path: "/api/orders/:id/duplicate-as-quote" }],
  available: canDuplicateOrderAsQuote,
  async authorize(actor, input, tx) {
    const [order] = await (tx ?? db).select({ id: orders.id }).from(orders)
      .where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, input.orderId)));
    if (!order) throw new StaffOperationError(404, "Order not found.");
  },
  effects: ["Create a draft quote with saved line pricing, printer choices and linked artwork originals."],
  async preview(actor, input, tx) {
    const inspect = async (executor: NonNullable<typeof tx>) => {
      const prepared = await prepareOrderQuoteCopy(executor, actor, input.orderId);
      const { order, payload, orderCopy, artwork, totals, sourceLineIds } = prepared;
      const orderNumber = order.displayNumber ?? order.orderNumber;
      const details = { orderId: order.id, orderNumber, total: totals.totalPrice,
        lines: payload.lineItems.map((line, index) => ({
          sourceLineId: sourceLineIds[index], description: line.description, quantity: line.quantity, linePrice: line.linePrice,
          printer: orderCopy.lines[index].plannedPrinter?.printerName ?? null,
        })), artworkCount: artwork.length };
      return { summary: `Create a draft quote from order ${orderNumber}`, details,
        revision: fingerprint([order, payload, orderCopy.lines.map(({ id, parentLineItemId, ...line }, index) => ({
          ...line, sourceLineId: sourceLineIds[index], parent: orderCopy.lines.findIndex(item => item.id === parentLineItemId),
        })), artwork.map(({ file, ...link }) => ({ ...link, checksum: file.checksum }))]) };
    };
    return tx ? inspect(tx) : db.transaction(inspect);
  },
  execute: (actor, input, tx) => duplicateOrderAsQuote(tx, actor, input),
});
