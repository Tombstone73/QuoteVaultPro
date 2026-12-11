ALTER TABLE "inbound_order_records"
  ADD COLUMN "purchase_order_email_id" varchar REFERENCES "inbound_order_records"("id") ON DELETE CASCADE,
  ADD COLUMN "purchase_order_source_file_id" varchar REFERENCES "inbound_order_files"("id"),
  ADD CONSTRAINT "inbound_po_review_source_pair" CHECK (("purchase_order_email_id" IS NULL) = ("purchase_order_source_file_id" IS NULL));
--> statement-breakpoint
CREATE UNIQUE INDEX "inbound_po_review_source_uidx"
  ON "inbound_order_records" ("organization_id", "purchase_order_email_id", "purchase_order_source_file_id")
  WHERE "purchase_order_email_id" IS NOT NULL;
