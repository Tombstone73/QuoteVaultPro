CREATE TABLE gmail_browser_states (
  state_hash char(64) PRIMARY KEY,
  session_hash char(64) NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('inbound','outbound')),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reconnect_mailbox_id varchar,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 minutes')
);
CREATE INDEX gmail_browser_states_expiry_idx ON gmail_browser_states (expires_at);
