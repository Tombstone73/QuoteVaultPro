import { z } from 'zod';

// Keep raw native decimal strings and nulls: display defaults are not a
// snapshot of the persisted purchasing terms the operator reviewed.
export const reviewedPurchaseMaterialSchema = z.object({
  id: z.string().trim().min(1).max(200),
  conversion: z.string().nullable(), minimum: z.string().nullable(), purchaseUnit: z.string().nullable(), inventoryUnit: z.string().nullable(),
  preferredVendorId: z.string().trim().min(1).max(200).nullable().optional(),
}).strict();
