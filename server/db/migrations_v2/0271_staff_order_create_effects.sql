CREATE TABLE public.staff_order_create_effects (
  organization_id varchar NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  order_id varchar NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  actor_user_id varchar NOT NULL,
  effect jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','started','linked','done','needs_review')),
  attachment_id varchar,
  result jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, order_id, ordinal)
);
CREATE INDEX staff_order_create_effects_pending_idx ON public.staff_order_create_effects(updated_at) WHERE state IN ('pending','linked');
