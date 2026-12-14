ALTER TABLE quotes ADD COLUMN IF NOT EXISTS source_order_id varchar;
--> statement-breakpoint
ALTER TABLE quote_line_items ADD COLUMN IF NOT EXISTS planned_printer jsonb;
--> statement-breakpoint
ALTER TABLE quote_attachments ADD COLUMN IF NOT EXISTS side file_side;
