CREATE UNIQUE INDEX purchase_orders_org_vendor_id_unique ON purchase_orders (organization_id, vendor_id, id);

CREATE TABLE purchase_order_vendor_documents (
  id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id varchar NOT NULL,
  vendor_id varchar NOT NULL,
  purchase_order_id varchar NOT NULL,
  invoice_ref varchar(200),
  invoice_key varchar(200),
  document_type varchar(30) NOT NULL DEFAULT 'vendor_document',
  document_date date,
  attachment_id varchar(200) NOT NULL,
  sha256 varchar(64) NOT NULL,
  file_name varchar(255) NOT NULL,
  mime_type varchar(128) NOT NULL,
  original_bytes bytea NOT NULL,
  created_by_user_id varchar NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT po_vendor_doc_ref_ck CHECK ((invoice_ref IS NULL) = (invoice_key IS NULL) AND (invoice_ref IS NOT NULL OR document_type = 'estimate')),
  CONSTRAINT po_vendor_doc_target_fk FOREIGN KEY (organization_id,vendor_id,purchase_order_id)
    REFERENCES purchase_orders (organization_id,vendor_id,id) ON DELETE RESTRICT,
  CONSTRAINT po_vendor_doc_bytes_ck CHECK (octet_length(original_bytes) BETWEEN 1 AND 10485760
    AND sha256 = encode(sha256(original_bytes), 'hex'))
);
CREATE UNIQUE INDEX po_vendor_doc_invoice_unique ON purchase_order_vendor_documents (organization_id,vendor_id,invoice_key);
CREATE UNIQUE INDEX po_vendor_doc_source_unique ON purchase_order_vendor_documents (organization_id,attachment_id);
CREATE UNIQUE INDEX po_vendor_doc_hash_unique ON purchase_order_vendor_documents (organization_id,sha256);
CREATE INDEX po_vendor_doc_target_idx ON purchase_order_vendor_documents (organization_id,purchase_order_id);

CREATE FUNCTION reject_purchase_order_vendor_document_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Linked purchasing evidence is immutable';
END;
$$;
CREATE TRIGGER po_vendor_doc_immutable BEFORE UPDATE OR DELETE ON purchase_order_vendor_documents
FOR EACH ROW EXECUTE FUNCTION reject_purchase_order_vendor_document_change();
