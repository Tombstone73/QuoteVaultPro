-- A null designation preserves existing attachments and supporting documents.
ALTER TABLE "order_attachments" ADD COLUMN "customer_po_current" boolean;
