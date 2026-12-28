ALTER TABLE public.portal_storefront_carts ADD COLUMN fulfillment jsonb;
--> statement-breakpoint
CREATE INDEX portal_storefront_carts_order_idx ON public.portal_storefront_carts (organization_id, order_id) WHERE order_id IS NOT NULL;
--> statement-breakpoint
ALTER TABLE public.customer_portal_company_settings
  ADD COLUMN portal_shipping_charge_cents integer,
  ADD CONSTRAINT portal_shipping_charge_nonnegative CHECK (portal_shipping_charge_cents >= 0);
