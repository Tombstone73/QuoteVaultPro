-- Keep existing internal revisions and previously published labels intact.
ALTER TABLE line_item_proof_versions ADD COLUMN customer_version_number integer;
--> statement-breakpoint
CREATE UNIQUE INDEX line_item_proof_versions_customer_version_uidx
  ON line_item_proof_versions (line_item_id, customer_version_number)
  WHERE customer_version_number IS NOT NULL;
