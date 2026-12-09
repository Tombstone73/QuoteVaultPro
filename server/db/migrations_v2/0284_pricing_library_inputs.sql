CREATE TABLE IF NOT EXISTS pricing_library_inputs (
  id uuid PRIMARY KEY,
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation varchar NOT NULL,
  target_id varchar,
  fields jsonb NOT NULL,
  revision varchar(64) NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS pricing_library_inputs_expiry ON pricing_library_inputs(expires_at);
