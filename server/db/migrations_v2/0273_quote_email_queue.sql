CREATE TABLE quote_email_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  quote_id varchar NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  user_id varchar NOT NULL REFERENCES users(id),
  request_key text NOT NULL,
  fingerprint text NOT NULL,
  revision integer NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','submitting','sent','failed','needs_review')),
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id,quote_id,user_id,request_key)
);
CREATE INDEX quote_email_queue_ready ON quote_email_queue(created_at,id) WHERE status='queued';
