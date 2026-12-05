CREATE TABLE object_policy_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id),
  actor_user_id varchar NOT NULL REFERENCES users(id),
  actor_role varchar NOT NULL,
  file_record_id varchar NOT NULL REFERENCES file_records(id),
  target_digest varchar(64) NOT NULL,
  revision varchar(64) NOT NULL,
  state varchar NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','applied','stale','uncertain')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, actor_user_id, file_record_id, revision)
);
--> statement-breakpoint
CREATE UNIQUE INDEX object_policy_publications_unresolved ON object_policy_publications(file_record_id)
  WHERE state IN ('queued','claimed','uncertain');
