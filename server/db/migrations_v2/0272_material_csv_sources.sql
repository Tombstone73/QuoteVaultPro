CREATE TABLE material_csv_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename varchar(255), csv_text text NOT NULL, sha256 varchar(64) NOT NULL,
  expires_at timestamptz NOT NULL, UNIQUE (organization_id, user_id),
  CONSTRAINT material_csv_source_size_ck CHECK (octet_length(csv_text) BETWEEN 1 AND 3145728)
);
