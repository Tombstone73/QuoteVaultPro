export const inboundOrderBulkActionSchema = z.object({ action: z.enum(['reject','reopen']) });
