ALTER TABLE ups_staff_submissions ADD COLUMN origin text NOT NULL DEFAULT 'reviewed';
ALTER TABLE ups_staff_submissions ALTER COLUMN plan_id DROP NOT NULL;
ALTER TABLE ups_staff_submissions ADD CONSTRAINT ups_submission_origin_binding CHECK (
  (origin='reviewed' AND plan_id IS NOT NULL) OR (origin='browser' AND plan_id IS NULL)
);
