-- Financial writes for different customers can commit concurrently. Only
-- dependency ownership changes and maintenance acquire the exclusive scope.
CREATE TABLE customer_credit_summary_customer_locks (
  organization_id varchar NOT NULL,
  customer_id varchar NOT NULL,
  generation bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, customer_id)
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lock_customer_credit_summary(p_organization varchar) RETURNS void
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('customer_credit_summary:' || p_organization, 0));
  INSERT INTO customer_credit_summary_write_locks (organization_id)
    VALUES (p_organization)
  ON CONFLICT (organization_id) DO UPDATE
    SET generation = customer_credit_summary_write_locks.generation + 1;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION lock_customer_credit_summary_scope_shared(p_organization varchar) RETURNS void
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('customer_credit_summary:' || p_organization, 0));
  PERFORM 1 FROM customer_credit_summary_write_locks WHERE organization_id = p_organization FOR SHARE;
  IF NOT FOUND THEN
    INSERT INTO customer_credit_summary_write_locks (organization_id)
    VALUES (p_organization) ON CONFLICT DO NOTHING;
    -- The epoch also protects repeatable-read and serializable source writes.
    PERFORM 1 FROM customer_credit_summary_write_locks WHERE organization_id = p_organization FOR SHARE;
  END IF;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION track_customer_credit_summary_change() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  item record;
BEGIN
  -- Pass both sides of transfers. Resolve payment and line dependencies
  -- after taking the tenant lock so a concurrent owner change cannot be lost.
  IF TG_TABLE_NAME = 'customers' THEN
    IF TG_OP <> 'INSERT' THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'customer', OLD.id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'customer', NEW.id);
    END IF;
  ELSIF TG_TABLE_NAME = 'orders' THEN
    IF TG_OP = 'DELETE' THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'ownership', OLD.id);
    END IF;
    IF TG_OP <> 'INSERT' THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'customer', OLD.customer_id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'customer', NEW.customer_id);
    END IF;
    IF TG_OP = 'UPDATE' AND (OLD.organization_id, OLD.customer_id) IS DISTINCT FROM (NEW.organization_id, NEW.customer_id) THEN
      -- Removing the order customer can restore a linked invoice's original
      -- billing owner even when that customer is neither side of the transfer.
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'order_invoices', OLD.id);
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'order_invoices', NEW.id);
    END IF;
  ELSIF TG_TABLE_NAME = 'invoices' THEN
    IF TG_OP = 'UPDATE' AND
      (OLD.organization_id, OLD.customer_id, OLD.contact_id, OLD.order_id, OLD.import_source) IS DISTINCT FROM
      (NEW.organization_id, NEW.customer_id, NEW.contact_id, NEW.order_id, NEW.import_source)
    THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'ownership', OLD.id);
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'ownership', NEW.id);
    END IF;
    -- Standalone paid history contributes neither A/R nor order coverage.
    IF TG_OP <> 'INSERT' AND (OLD.order_id IS NOT NULL OR OLD.historical_ar_state IS DISTINCT FROM 'historical_closed') THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'customer', OLD.customer_id);
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'order', OLD.order_id);
    END IF;
    IF TG_OP <> 'DELETE' AND (NEW.order_id IS NOT NULL OR NEW.historical_ar_state IS DISTINCT FROM 'historical_closed') THEN
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'customer', NEW.customer_id);
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'order', NEW.order_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'payments' THEN
    IF TG_OP <> 'INSERT' THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'invoice', OLD.invoice_id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'invoice', NEW.invoice_id);
    END IF;
  ELSIF TG_TABLE_NAME = 'order_line_items' THEN
    FOR item IN SELECT organization_id, id FROM orders
      WHERE id = CASE WHEN TG_OP <> 'INSERT' THEN OLD.order_id END
        OR id = CASE WHEN TG_OP <> 'DELETE' THEN NEW.order_id END
    LOOP
      PERFORM queue_customer_credit_summary_change(item.organization_id, 'order', item.id);
    END LOOP;
  ELSIF TG_TABLE_NAME = 'products' THEN
    IF TG_OP <> 'INSERT' THEN
      PERFORM queue_customer_credit_summary_change(OLD.organization_id, 'product', OLD.id);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM queue_customer_credit_summary_change(NEW.organization_id, 'product', NEW.id);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION flush_customer_credit_summary_changes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  affected_organization varchar;
  affected_customer varchar;
BEGIN
  FOR affected_organization IN
    SELECT DISTINCT organization_id FROM customer_credit_summary_changes
    WHERE transaction_id = NEW.transaction_id ORDER BY organization_id
  LOOP
    -- Ownership and product changes can change which customers a dependency
    -- belongs to. Resolve those behind the exclusive scope lock. Stable
    -- writes can each refresh their own customers under the shared scope.
    IF EXISTS (
      SELECT 1 FROM customer_credit_summary_changes
      WHERE transaction_id = NEW.transaction_id AND organization_id = affected_organization
        AND source IN ('ownership', 'order_invoices', 'product')
    ) THEN
      PERFORM lock_customer_credit_summary(affected_organization);
    ELSE
      PERFORM lock_customer_credit_summary_scope_shared(affected_organization);
    END IF;
    FOR affected_customer IN
      WITH changes AS (
        SELECT source, source_id FROM customer_credit_summary_changes
        WHERE transaction_id = NEW.transaction_id AND organization_id = affected_organization
      )
      SELECT source_id FROM changes WHERE source = 'customer'
      UNION
      SELECT o.customer_id FROM changes c
      JOIN orders o ON o.id = c.source_id AND o.organization_id = affected_organization
      WHERE c.source = 'order' AND o.customer_id IS NOT NULL
      UNION
      SELECT i.customer_id FROM changes c
      JOIN invoices i ON i.order_id = c.source_id AND i.organization_id = affected_organization
      WHERE c.source = 'order_invoices' AND i.customer_id IS NOT NULL AND i.contact_id IS NULL
        AND lower(coalesce(i.import_source, '')) <> 'quickbooks'
      UNION
      SELECT coalesce(CASE WHEN i.contact_id IS NULL AND lower(coalesce(i.import_source, '')) <> 'quickbooks'
        THEN o.customer_id END, i.customer_id)
      FROM changes c JOIN invoices i ON i.id = c.source_id AND i.organization_id = affected_organization
      LEFT JOIN orders o ON o.id = i.order_id AND o.organization_id = affected_organization
      WHERE c.source = 'invoice' AND (i.customer_id IS NOT NULL OR o.customer_id IS NOT NULL)
      UNION
      SELECT o.customer_id
      FROM changes c JOIN order_line_items l ON l.product_id = c.source_id
      JOIN orders o ON o.id = l.order_id AND o.organization_id = affected_organization
      WHERE c.source = 'product' AND o.customer_id IS NOT NULL
      ORDER BY 1
    LOOP
      IF affected_customer IS NOT NULL THEN
        -- Update a durable epoch rather than taking only an advisory lock.
        -- A transaction whose snapshot predates another write for this
        -- customer must retry instead of publishing an obsolete total.
        INSERT INTO customer_credit_summary_customer_locks (organization_id, customer_id)
        VALUES (affected_organization, affected_customer)
        ON CONFLICT (organization_id, customer_id) DO UPDATE SET
          generation = customer_credit_summary_customer_locks.generation + 1;
        PERFORM refresh_customer_credit_summary(affected_organization, affected_customer);
      END IF;
    END LOOP;
  END LOOP;
  DELETE FROM customer_credit_summary_changes WHERE transaction_id = NEW.transaction_id;
  RETURN NULL;
END;
$$;
