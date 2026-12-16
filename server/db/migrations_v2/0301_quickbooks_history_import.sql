CREATE TABLE quickbooks_history_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  company_id varchar(64) NOT NULL,
  environment text NOT NULL CHECK (environment IN ('production', 'sandbox')),
  request_id uuid NOT NULL,
  authorized_by varchar NOT NULL REFERENCES users(id),
  approved_at timestamptz NOT NULL DEFAULT now(),
  cutoff timestamptz NOT NULL,
  phase text NOT NULL DEFAULT 'count' CHECK (phase IN ('count', 'scan', 'verify', 'import', 'complete')),
  paused_reason text,
  source_count integer,
  scanned integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  imported integer NOT NULL DEFAULT 0,
  already_linked integer NOT NULL DEFAULT 0,
  open_ar integer NOT NULL DEFAULT 0,
  excluded integer NOT NULL DEFAULT 0,
  exceptions integer NOT NULL DEFAULT 0,
  imported_face_cents bigint NOT NULL DEFAULT 0,
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  completed_at timestamptz,
  UNIQUE (organization_id, request_id),
  CHECK (processed = imported + already_linked + open_ar + excluded + exceptions)
);
--> statement-breakpoint
CREATE UNIQUE INDEX quickbooks_history_one_active ON quickbooks_history_runs (organization_id) WHERE phase <> 'complete';
--> statement-breakpoint
CREATE INDEX quickbooks_history_recovery ON quickbooks_history_runs (next_attempt_at) WHERE phase <> 'complete' AND paused_reason IS NULL;
--> statement-breakpoint
CREATE INDEX quickbooks_history_latest ON quickbooks_history_runs (organization_id, approved_at DESC);
--> statement-breakpoint
CREATE TABLE quickbooks_history_items (
  run_id uuid NOT NULL REFERENCES quickbooks_history_runs(id) ON DELETE CASCADE,
  source_id varchar(64) NOT NULL,
  document_number text NOT NULL,
  number_key text,
  source_digest varchar(64) NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('pending', 'imported', 'already_linked', 'open_ar', 'excluded', 'exception')),
  reason text,
  PRIMARY KEY (run_id, source_id)
);
--> statement-breakpoint
CREATE INDEX quickbooks_history_items_pending ON quickbooks_history_items (run_id, source_id) WHERE outcome = 'pending';
--> statement-breakpoint
CREATE INDEX quickbooks_history_items_exceptions ON quickbooks_history_items (run_id, source_id) WHERE outcome = 'exception';
--> statement-breakpoint
CREATE INDEX quickbooks_history_items_number ON quickbooks_history_items (run_id, number_key) WHERE number_key IS NOT NULL;
