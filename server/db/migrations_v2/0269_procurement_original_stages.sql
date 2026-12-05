CREATE TABLE procurement_original_stages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename varchar(255) NOT NULL,
  mime_type varchar(128) NOT NULL,
  sha256 varchar(64) NOT NULL,
  original_bytes bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE(organization_id, user_id),
  CHECK(octet_length(original_bytes) BETWEEN 1 AND 10485760 AND sha256=encode(sha256(original_bytes),'hex'))
);
