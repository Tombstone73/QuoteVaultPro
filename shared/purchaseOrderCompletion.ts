import { z } from 'zod';

export const purchaseOrderCompletionSchema = z.object({
  action: z.string().min(1).max(160),
  number: z.string().min(1).max(100),
  href: z.string().regex(/^\/purchase-orders\/[a-zA-Z0-9_-]+$/),
}).strict();

export const purchaseOrderLink = (id: string, number: string) => ({
  entityId: id, label: number, href: `/purchase-orders/${encodeURIComponent(id)}`,
});
