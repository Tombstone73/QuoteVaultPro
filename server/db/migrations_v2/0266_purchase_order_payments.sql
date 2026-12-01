CREATE TABLE purchase_order_payments (
    id varchar PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id varchar NOT NULL,
    purchase_order_id varchar NOT NULL,
    vendor_id varchar NOT NULL,
    request_id uuid NOT NULL,
    amount numeric(10, 2) NOT NULL,
    currency varchar(3) NOT NULL DEFAULT 'USD',
    method varchar(50) NOT NULL,
    payment_date date NOT NULL,
    reference varchar(150),
    notes text,
    recorded_by_user_id varchar NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    recorded_by_name text,
    created_at timestamptz NOT NULL DEFAULT now(),
    voided_at timestamptz,
    voided_by_user_id varchar REFERENCES users(id) ON DELETE RESTRICT,
    voided_by_name text,
    void_reason text,
    CONSTRAINT po_payment_identity_fk FOREIGN KEY (organization_id, vendor_id, purchase_order_id)
        REFERENCES purchase_orders (organization_id, vendor_id, id) ON DELETE RESTRICT,
    CONSTRAINT po_payment_amount_check CHECK (amount > 0 AND currency = 'USD'),
    CONSTRAINT po_payment_check_reference CHECK (method <> 'check' OR COALESCE(length(btrim(reference)), 0) > 0),
    CONSTRAINT po_payment_void_evidence CHECK (
        (voided_at IS NULL AND voided_by_user_id IS NULL AND voided_by_name IS NULL AND void_reason IS NULL)
        OR (voided_at IS NOT NULL AND voided_by_user_id IS NOT NULL AND COALESCE(length(btrim(void_reason)), 0) > 0)
    )
);
--> statement-breakpoint
CREATE UNIQUE INDEX po_payment_request_unique ON purchase_order_payments (organization_id, purchase_order_id, request_id);
--> statement-breakpoint
CREATE INDEX po_payment_recorded_by_idx ON purchase_order_payments (recorded_by_user_id);
--> statement-breakpoint
CREATE INDEX po_payment_voided_by_idx ON purchase_order_payments (voided_by_user_id) WHERE voided_by_user_id IS NOT NULL;
--> statement-breakpoint
CREATE FUNCTION protect_purchase_order_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'Purchase order payment evidence cannot be deleted';
    END IF;
    IF OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL OR
        (to_jsonb(OLD) - ARRAY['voided_at', 'voided_by_user_id', 'voided_by_name', 'void_reason'])
        IS DISTINCT FROM
        (to_jsonb(NEW) - ARRAY['voided_at', 'voided_by_user_id', 'voided_by_name', 'void_reason']) THEN
        RAISE EXCEPTION 'Only the first void may update a purchase order payment';
    END IF;
    RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_purchase_order_payment
    BEFORE UPDATE OR DELETE ON purchase_order_payments
    FOR EACH ROW EXECUTE FUNCTION protect_purchase_order_payment();
