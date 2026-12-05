CREATE TABLE product_planning_provider_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_role text NOT NULL,
  operation text NOT NULL,
  revision text NOT NULL,
  input jsonb NOT NULL,
  provider_request jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','succeeded','uncertain','stale')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  finished_at timestamptz,
  UNIQUE (organization_id,actor_user_id,operation,revision)
);
