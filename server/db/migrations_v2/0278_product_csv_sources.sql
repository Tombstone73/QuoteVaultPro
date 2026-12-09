CREATE TABLE IF NOT EXISTS product_csv_sources (
  id uuid PRIMARY KEY,
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csv_text text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS product_csv_source_owner ON product_csv_sources(organization_id,user_id);
