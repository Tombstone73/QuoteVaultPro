import { z } from 'zod';
import { shippingPartySchema } from './shippingDocuments';

export const portalShipToSchema = shippingPartySchema.omit({ email: true }).superRefine((party, ctx) => {
  for (const [field, value] of Object.entries(party)) {
    if (value && /[\x00-\x1f\x7f]/.test(value)) {
      ctx.addIssue({ code: 'custom', path: [field], message: 'Enter shipping details on a single line.' });
    }
  }
});

export const portalStorefrontFulfillmentSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('pickup') }).strict(),
  z.object({
    method: z.literal('ship'),
    destination: z.union([
      z.object({ source: z.literal('account') }).strict(),
      z.object({ source: z.literal('entered'), address: portalShipToSchema }).strict(),
    ]),
    blindShipping: z.boolean(),
  }).strict(),
]);

export type PortalStorefrontFulfillment = z.output<typeof portalStorefrontFulfillmentSchema>;

export const portalShippingChargeSchema = z.number().int().min(0).max(2_147_483_647).nullable();
export const portalShippingChargeChangeSchema = z.object({
  shippingCents: portalShippingChargeSchema,
  expectedShippingCents: portalShippingChargeSchema,
}).strict();
