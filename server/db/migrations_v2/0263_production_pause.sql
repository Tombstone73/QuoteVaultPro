ALTER TABLE production_jobs DROP CONSTRAINT IF EXISTS production_jobs_status_chk;
--> statement-breakpoint
ALTER TABLE production_jobs ADD CONSTRAINT production_jobs_status_chk
  CHECK (status IN ('queued', 'in_progress', 'paused', 'done', 'canceled', 'void', 'cancelled'));
