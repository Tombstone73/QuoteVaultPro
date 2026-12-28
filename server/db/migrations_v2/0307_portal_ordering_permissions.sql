ALTER TABLE public.organizations
  ADD COLUMN portal_ordering_enabled boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE public.customer_portal_company_settings
  ADD COLUMN portal_ordering_enabled boolean NOT NULL DEFAULT false;
