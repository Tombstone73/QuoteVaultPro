import { z } from 'zod';
import { deadlineDateSchema } from './orderDeadline';

export const PORTAL_ORDER_LABEL_MAX = 2000;
export const PORTAL_ORDER_PO_MAX = 64;
export const PORTAL_LINE_TITLE_MAX = 255;

const optionalText = (max: number, label: string) => z.string().trim()
  .max(max, `${label} must be ${max.toLocaleString('en-US')} characters or fewer.`)
  .nullable().transform(value => value || null);

export const portalStorefrontOrderDetailsSchema = z.object({
  label: optionalText(PORTAL_ORDER_LABEL_MAX, 'Job Label'),
  poNumber: optionalText(PORTAL_ORDER_PO_MAX, 'Customer PO'),
  requestedDate: deadlineDateSchema.nullable(),
}).strict();

export type PortalStorefrontOrderDetails = z.output<typeof portalStorefrontOrderDetailsSchema>;

export const emptyPortalStorefrontOrderDetails: PortalStorefrontOrderDetails = {
  label: null, poNumber: null, requestedDate: null,
};

export const portalStorefrontDetailsUpdateSchema = z.object({
  cartId: z.string().uuid(),
  version: z.number().int().nonnegative(),
  orderDetails: portalStorefrontOrderDetailsSchema,
  lineTitles: z.record(z.string().uuid(), optionalText(PORTAL_LINE_TITLE_MAX, 'Line job description')),
}).strict();

export type PortalStorefrontDetailsUpdate = z.input<typeof portalStorefrontDetailsUpdateSchema>;
