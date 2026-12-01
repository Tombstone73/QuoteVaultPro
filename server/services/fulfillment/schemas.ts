import { shippingCarrierSchema } from '@shared/shippingCarrier';
import { z } from 'zod';
import { effectivePickupDateSchema } from '@shared/pickupEffectiveDate';
import { shipmentShippingContextSchema } from '@shared/shippingDocuments';

/** Canonical route identity for an order-centric fulfillment workspace. */
export const fulfillmentOrderIdSchema = z.string().uuid('Invalid order ID');

const queryBooleanSchema = z.preprocess((value) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off' || normalized === '') return false;
  }
  return value;
}, z.boolean().optional().default(false));

export const listQueueQuerySchema = z.object({
  type: z.enum(['all', 'ship', 'pickup']).optional().default('all'),
  status: z.string().optional().default('all'),
  showArchived: queryBooleanSchema,
  overdueOnly: queryBooleanSchema,
  search: z.string().optional().default(''),
  printer: z.string().trim().max(200).optional().default('all'),
  page: z.coerce.number().int().positive().optional().default(1),
  pageSize: z.coerce.number().int().positive().max(200).optional().default(50),
  sortBy: z.enum(['orderNumber', 'customer', 'fulfillmentType', 'status', 'dueDate', 'createdAt', 'readyQuantity', 'destination']).optional().default('createdAt'),
  sortDirection: z.enum(['asc', 'desc']).optional().default('asc'),
});

export const createShipmentSchema = z.object({
  scope: z.enum(['SINGLE_ORDER', 'MULTI_ORDER']),
  orderIds: z.array(z.string().min(1)).min(1),
  primaryOrderId: z.string().min(1).optional(),
});

export const shipmentItemInputSchema = z.object({
  orderId: z.string().min(1),
  orderLineItemId: z.string().min(1),
  quantity: z.coerce.number().int().positive(),
  packageId: z.string().min(1).optional().nullable(),
});

export const shipmentPackageInputSchema = z.object({
  id: z.string().min(1).optional(),
  ordinal: z.coerce.number().int().positive().optional(),
  weightLbs: z.coerce.number().min(0).optional().nullable(),
  dims: z.object({
    length: z.coerce.number().min(0).optional().nullable(),
    width: z.coerce.number().min(0).optional().nullable(),
    height: z.coerce.number().min(0).optional().nullable(),
  }).optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
  upsPackagingType: z.enum(['02', '21']).optional(),
});

export const patchShipmentSchema = z.object({
  expectedUpdatedAt: z.string().datetime({ offset: true }).optional(),
  clientRequestId: z.string().uuid().optional(),
  initializeAllocations: z.literal(true).optional(),
  carrier: shippingCarrierSchema.optional(),
  serviceLevel: z.string().trim().optional().nullable(),
  trackingNumber: z.string().trim().max(255).optional().nullable(),
  shippingContext: shipmentShippingContextSchema.optional(),
  shipDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Ship date must use YYYY-MM-DD').optional().nullable(),
  boxCount: z.coerce.number().int().min(0).optional().nullable(),
  weight: z.coerce.number().min(0).optional().nullable(),
  dims: z.object({
    length: z.coerce.number().min(0).optional().nullable(),
    width: z.coerce.number().min(0).optional().nullable(),
    height: z.coerce.number().min(0).optional().nullable(),
  }).optional(),
  internalNotes: z.string().optional().nullable(),
  shipmentItems: z.array(shipmentItemInputSchema).optional(),
  packages: z.array(shipmentPackageInputSchema.extend({ id: z.string().min(1) })).optional(),
});

export const pickupReadySchema = z.object({
  stagingLocation: z.string().optional().nullable(),
  pickupNotes: z.string().optional().nullable(),
  contactName: z.string().optional().nullable(),
  contactEmail: z.string().email().optional().nullable(),
  contactPhone: z.string().optional().nullable(),
  overrideProductionComplete: z.coerce.boolean().optional().default(false),
});

export const pickupHandoffSchema = z.object({
  effectivePickupDate: effectivePickupDateSchema.optional(),
  travelerJobIds: z.array(z.string().min(1)).max(100).optional(),
  items: z.array(z.object({
    orderLineItemId: z.string().min(1),
    quantity: z.coerce.number().int().positive(),
  })).min(1),
  notes: z.string().trim().max(2000).optional().nullable(),
  clientRequestId: z.string().trim().min(1).max(128).optional(),
});

export const pickupDetailsSchema = z.object({
  effectivePickupDate: effectivePickupDateSchema.optional(),
  note: z.string().trim().max(2000).optional(),
}).strict().refine(value => value.effectivePickupDate !== undefined || value.note !== undefined);

export const terminalFulfillmentReversalSchema = z.object({
  items: z.array(z.object({
    orderLineItemId: z.string().min(1),
    quantity: z.coerce.number().int().positive(),
  })).min(1),
  reason: z.string().trim().min(1, 'Reason is required').max(2000),
  clientRequestId: z.string().trim().min(1).max(128).optional(),
});

export const fulfillmentReadyQuantityAdjustmentReasonSchema = z.string().trim().min(10).max(500);

export const fulfillmentReadyQuantityAdjustmentSchema = z.union([z.object({
  items: z.array(z.object({
    orderLineItemId: z.string().min(1),
    quantityDelta: z.coerce.number().int().refine((value) => value !== 0, 'Quantity adjustment cannot be zero'),
  })).min(1),
  reason: fulfillmentReadyQuantityAdjustmentReasonSchema,
  expectedReadyByLine: z.record(z.string().min(1).max(128), z.number().int().min(0).max(2147483647))
    .refine(value => Object.keys(value).length > 0 && Object.keys(value).length <= 100, 'Review between 1 and 100 lines').optional(),
  clientRequestId: z.string().uuid().optional(),
}).strict(), z.object({
  action: z.literal('confirm_stock'),
  clientRequestId: z.string().uuid(),
  items: z.array(z.object({
    orderLineItemId: z.string().min(1),
    quantityDelta: z.number().int().positive().max(2147483647),
  }).strict()).length(1),
}).strict().transform(({ items, clientRequestId }) => ({
  items, clientRequestId, stockConfirmation: true, reason: 'Physical stock confirmed in Fulfillment', expectedReadyByLine: undefined,
}))]);

/** Legacy items/reason callers remain unchanged. Reviewed HTTP requests bind
 * every expected value to an actual requested line. A retry key requires this
 * complete expectation so native event previous/next quantities can bind its
 * payload even though the native ledger does not persist the request options. */
export const fulfillmentReadyQuantityAdjustmentHttpSchema = fulfillmentReadyQuantityAdjustmentSchema.superRefine((value, ctx) => {
  // DEV stock confirmation is a separate native operation: its strict action
  // payload has a retry key but never supplied a reviewed ready-pool snapshot.
  if ('stockConfirmation' in value && value.stockConfirmation) return;
  if (value.clientRequestId && !value.expectedReadyByLine) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedReadyByLine'], message: 'A retry key requires reviewed ready quantities' });
  }
  if (value.expectedReadyByLine) {
    const ids = value.items.map(item => item.orderLineItemId);
    if (ids.length > 100 || new Set(ids).size !== ids.length || ids.some(id => id.length > 128)
      || Object.keys(value.expectedReadyByLine).length !== ids.length
      || ids.some(id => !Object.prototype.hasOwnProperty.call(value.expectedReadyByLine, id))
      || value.items.some(item => !Number.isSafeInteger(item.quantityDelta) || Math.abs(item.quantityDelta) > 2147483647)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['expectedReadyByLine'], message: 'Review each requested line exactly once with bounded integer quantities' });
    }
  }
});

export const fulfillmentProductionCompletionSchema = z.object({
  jobId: z.string().min(1),
  quantity: z.number().int().positive(),
  clientRequestId: z.string().uuid(),
}).strict();

export const fulfillmentNoteSchema = z.object({
  note: z.string().trim().min(1).max(2000),
});

export const fulfillmentChecklistItemSchema = z.object({
  checked: z.boolean().optional(),
  verified: z.boolean().optional(),
  fulfilledQuantity: z.coerce.number().int().min(0).optional(),
  notes: z.string().trim().max(2000).optional().nullable(),
}).superRefine((value, ctx) => {
  if (typeof value.checked !== 'boolean' && typeof value.verified !== 'boolean' && value.fulfilledQuantity === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'checked is required',
      path: ['checked'],
    });
  }
}).transform((value) => ({
  checked: value.checked ?? value.verified ?? false,
  fulfilledQuantity: value.fulfilledQuantity,
  notes: value.notes ?? null,
}));

export const fulfillmentUnreadySchema = z.object({
  reason: z.string().trim().min(1, "Reason is required").max(2000),
});

export type ListQueueQueryInput = z.infer<typeof listQueueQuerySchema>;
export type CreateShipmentInput = z.infer<typeof createShipmentSchema>;
export type PatchShipmentInput = z.infer<typeof patchShipmentSchema>;
export type PickupReadyInput = z.infer<typeof pickupReadySchema>;
export type PickupHandoffInput = z.infer<typeof pickupHandoffSchema>;
export type TerminalFulfillmentReversalInput = z.infer<typeof terminalFulfillmentReversalSchema>;
export type FulfillmentReadyQuantityAdjustmentInput = z.infer<typeof fulfillmentReadyQuantityAdjustmentSchema>;
export type FulfillmentNoteInput = z.infer<typeof fulfillmentNoteSchema>;
export type FulfillmentChecklistItemInput = z.infer<typeof fulfillmentChecklistItemSchema>;
export type FulfillmentUnreadyInput = z.infer<typeof fulfillmentUnreadySchema>;
