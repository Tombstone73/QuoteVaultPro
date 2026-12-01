import { z } from 'zod';

export const upsPurchaseRejectionSchema = z.object({
  httpStatus: z.number().int().min(400).max(499).nullable(),
  providerCode: z.string().regex(/^[A-Za-z0-9_-]{1,24}$/).nullable(),
  providerDescription: z.string().min(1).max(240).nullable(),
  affectedField: z.string().min(1).max(100).nullable(),
  requestReference: z.string().regex(/^[a-f0-9]{32}$/i).nullable(),
  failedAt: z.string().datetime(),
}).strict();

export type UpsPurchaseRejection = z.infer<typeof upsPurchaseRejectionSchema>;
