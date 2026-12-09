CREATE TABLE IF NOT EXISTS artifact_stage_submissions (
  id varchar PRIMARY KEY REFERENCES ai_execution_plans(id),
  organization_id varchar NOT NULL REFERENCES organizations(id),
  actor_user_id varchar NOT NULL REFERENCES users(id),
  actor_role text NOT NULL,
  operation text NOT NULL,
  operation_version text NOT NULL,
  target_id varchar NOT NULL,
  source_refs jsonb NOT NULL,
  reviewed_revision text NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','blocked','uncertain','ready')),
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  claimed_at timestamptz,
  finished_at timestamptz
);
CREATE INDEX IF NOT EXISTS artifact_stage_queue_idx ON artifact_stage_submissions(created_at,id) WHERE state='queued';
