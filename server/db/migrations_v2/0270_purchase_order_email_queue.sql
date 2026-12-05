CREATE TABLE purchase_order_email_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  purchase_order_id varchar NOT NULL REFERENCES purchase_orders(id), user_id varchar NOT NULL REFERENCES users(id),
  request_key uuid NOT NULL, fingerprint varchar(64) NOT NULL, payload jsonb NOT NULL,
  status varchar(20) NOT NULL DEFAULT 'queued', provider_message_id text,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(organization_id,purchase_order_id,request_key)
);
CREATE INDEX purchase_order_email_queue_pending ON purchase_order_email_queue(created_at) WHERE status='queued';
