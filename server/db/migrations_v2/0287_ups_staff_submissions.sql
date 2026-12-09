CREATE TABLE ups_staff_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  actor_user_id varchar NOT NULL REFERENCES users(id),
  actor_role text NOT NULL,
  plan_id varchar NOT NULL REFERENCES ai_execution_plans(id),
  shipment_id varchar NOT NULL REFERENCES shipments(id),
  operation text NOT NULL CHECK (operation IN ('ups.purchaseLabel','ups.voidLabel')),
  operation_version text NOT NULL,
  reviewed_revision text NOT NULL,
  reviewed_input jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','claimed','succeeded','blocked','uncertain')),
  purchase_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(organization_id,plan_id)
);
CREATE INDEX ups_staff_submissions_pending ON ups_staff_submissions(created_at,id) WHERE state='queued';
CREATE UNIQUE INDEX ups_staff_submissions_inflight ON ups_staff_submissions(organization_id,shipment_id,operation)
  WHERE state IN ('queued','claimed');
