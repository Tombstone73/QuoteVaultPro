CREATE TABLE portal_mail_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_key uuid NOT NULL,
  input_digest text NOT NULL,
  batch_id varchar REFERENCES customer_portal_onboarding_batches(id),
  UNIQUE (organization_id, actor_user_id, request_key)
);
CREATE TABLE portal_mail_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES portal_mail_requests(id) ON DELETE CASCADE,
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_key text NOT NULL,
  target jsonb NOT NULL,
  revision text NOT NULL,
  item_id varchar REFERENCES customer_portal_onboarding_batch_items(id),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','sending','sent','stale','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Ambiguous or interrupted submissions are never reclaimed, even by another admin or batch.
CREATE UNIQUE INDEX portal_mail_open_target ON portal_mail_submissions (organization_id,target_key)
  WHERE state IN ('queued','claimed','sending','uncertain');
CREATE INDEX portal_mail_pending ON portal_mail_submissions(created_at) WHERE state='queued';
