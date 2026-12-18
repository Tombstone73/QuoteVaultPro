-- Read model only. Install transaction maintenance first, then backfill and
-- reconcile a tenant explicitly before enabling that tenant's list reads.
CREATE TABLE IF NOT EXISTS customer_credit_summaries (
  organization_id varchar NOT NULL,
  customer_id varchar NOT NULL,
  outstanding_ar_cents bigint NOT NULL,
  invoice_pending_billing_cents bigint NOT NULL,
  unbilled_open_orders_cents bigint NOT NULL,
  open_work_cents bigint NOT NULL,
  PRIMARY KEY (organization_id, customer_id)
);
--> statement-breakpoint
-- These rows serialize summary refreshes in commit order. Updating a row
-- also makes a stale REPEATABLE READ writer fail with a serialization error.
CREATE TABLE customer_credit_summary_write_locks (
  organization_id varchar PRIMARY KEY,
  generation bigint NOT NULL DEFAULT 0
);
--> statement-breakpoint
-- Pending dependencies live only within the source write's transaction. No
-- worker, timer, or polling is needed. Deleted dependency rows are vacuumed
-- normally. No FK here: flushing must not lock a concurrently changed source.
CREATE TABLE customer_credit_summary_changes (
  transaction_id xid8 NOT NULL,
  organization_id varchar NOT NULL,
  source text NOT NULL,
  source_id varchar NOT NULL,
  PRIMARY KEY (transaction_id, organization_id, source, source_id)
);
--> statement-breakpoint
CREATE FUNCTION lock_customer_credit_summary(p_organization varchar) RETURNS void
LANGUAGE sql VOLATILE AS $$
  INSERT INTO customer_credit_summary_write_locks (organization_id)
    VALUES (p_organization)
  ON CONFLICT (organization_id) DO UPDATE
    SET generation = customer_credit_summary_write_locks.generation + 1;
$$;
--> statement-breakpoint
CREATE FUNCTION refresh_customer_credit_summary(p_organization varchar, p_customer varchar) RETURNS void
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM customers WHERE organization_id = p_organization AND id = p_customer
  ) THEN
    DELETE FROM customer_credit_summaries
      WHERE organization_id = p_organization AND customer_id = p_customer;
    RETURN;
  END IF;

  -- Matches customerCreditExposureService.ts, invoiceCustomerProjection.ts,
  -- invoiceAccountingApproval.ts and the invoice payment and historical A/R
  -- projections. Keep the differential PostgreSQL test current with them.
  WITH customer_orders AS (
    SELECT id, greatest(0, (total * 100)::bigint) AS total_cents
    FROM orders
    WHERE organization_id = p_organization AND customer_id = p_customer
      AND state IN ('open', 'production_complete') AND canceled_at IS NULL
      AND status NOT IN ('canceled', 'cancelled')
  ),
  owned_invoices AS (
    SELECT i.*
    FROM invoices i
    LEFT JOIN orders o ON o.id = i.order_id AND o.organization_id = p_organization
    WHERE i.organization_id = p_organization AND i.customer_id = p_customer
      AND (i.order_id IS NOT NULL OR i.historical_ar_state IS DISTINCT FROM 'historical_closed')
      AND (o.customer_id IS NULL OR i.contact_id IS NOT NULL OR lower(coalesce(i.import_source, '')) = 'quickbooks')
    UNION ALL
    SELECT i.*
    FROM orders o
    JOIN invoices i ON i.order_id = o.id AND i.organization_id = p_organization
    WHERE o.organization_id = p_organization AND o.customer_id = p_customer
      AND i.contact_id IS NULL AND lower(coalesce(i.import_source, '')) <> 'quickbooks'
  ),
  invoice_positions AS (
    SELECT i.order_id, i.covers_order, i.face_cents,
      CASE
        WHEN NOT i.can_be_due THEN 0
        WHEN i.is_imported THEN
          CASE WHEN i.reconciled THEN least(i.face_cents, i.historical_ar_source_balance_cents) ELSE 0 END
        ELSE greatest(0, i.face_cents - greatest(0, coalesce((
          SELECT sum(CASE WHEN lower(btrim(p.status)) = 'refunded'
            THEN -greatest(0, p.amount_cents)::bigint ELSE greatest(0, p.amount_cents)::bigint END)
          FROM payments p
          WHERE p.organization_id = p_organization AND p.invoice_id = i.id
            AND lower(btrim(p.status)) IN ('succeeded', 'captured', 'refunded')
        ), 0)))
      END AS due_cents,
      i.approved OR i.reconciled AS approved
    FROM (
      SELECT inv.*,
        greatest(0, coalesce(inv.total_cents, (inv.total * 100)::bigint)) AS face_cents,
        lower(inv.status) NOT IN ('void', 'voided', 'canceled', 'cancelled') AS covers_order,
        lower(btrim(inv.status)) NOT IN ('void', 'voided', 'canceled', 'cancelled') AS can_be_due,
        (btrim(coalesce(inv.import_source, '')) <> '' OR inv.imported_at IS NOT NULL
          OR inv.is_historical OR coalesce(inv.historical_ar_state, '') <> '') AS is_imported,
        coalesce(inv.historical_ar_state = 'historical_open_ar_reconciled'
          AND inv.historical_ar_source_balance_cents > 0
          AND inv.historical_ar_approved_at IS NOT NULL
          AND coalesce(inv.historical_ar_approved_by_user_id, '') <> ''
          AND coalesce(inv.historical_ar_approval_evidence->>'customerId', '') = coalesce(inv.customer_id, '')
          AND inv.historical_ar_approval_evidence->>'sourceInvoiceId' =
            coalesce(nullif(inv.external_accounting_id, ''), inv.qb_invoice_id)
          AND inv.historical_ar_approval_evidence->'originalCents' = to_jsonb(inv.total_cents)
          AND inv.historical_ar_approval_evidence->'remainingCents' = to_jsonb(inv.historical_ar_source_balance_cents)
          AND inv.total_cents >= inv.historical_ar_source_balance_cents
          AND NOT EXISTS (
            SELECT 1 FROM unnest(ARRAY['sourceInvoiceId', 'customerId', 'sourceStatus', 'sourceDate', 'paymentEvidence']) AS field(key)
            WHERE jsonb_typeof(inv.historical_ar_approval_evidence->field.key) IS DISTINCT FROM 'string'
              OR btrim(inv.historical_ar_approval_evidence->>field.key) = ''
          ), false) AS reconciled,
        coalesce((
          inv.accounting_approved_at IS NOT NULL
          AND inv.accounting_approval_revoked_at IS NULL
          AND inv.accounting_approved_version = coalesce(nullif(inv.invoice_version, 0), 1)
        ) OR (
          inv.accounting_approved_at IS NULL
          AND inv.accounting_approval_revoked_at IS NULL
          AND lower(inv.qb_sync_status) = 'synced'
          AND btrim(coalesce(nullif(inv.qb_invoice_id, ''), inv.external_accounting_id, '')) <> ''
          AND coalesce(inv.last_qb_synced_version, 0) = coalesce(nullif(inv.invoice_version, 0), 1)
        ), false) AS approved
      FROM owned_invoices inv
    ) i
  ),
  invoice_coverage AS (
    SELECT order_id, sum(face_cents) AS covered_cents
    FROM invoice_positions
    WHERE covers_order AND order_id IS NOT NULL
    GROUP BY order_id
  ),
  invoice_totals AS (
    SELECT coalesce(sum(due_cents) FILTER (WHERE approved), 0) AS outstanding,
      coalesce(sum(due_cents) FILTER (WHERE NOT approved), 0) AS pending
    FROM invoice_positions
  ),
  order_totals AS (
    SELECT coalesce(sum(greatest(0, o.total_cents - coalesce(ic.covered_cents, 0))), 0) AS unbilled,
      coalesce(sum(o.total_cents) FILTER (WHERE EXISTS (
        SELECT 1 FROM order_line_items l
        JOIN products p ON p.id = l.product_id AND p.organization_id = p_organization
        WHERE l.order_id = o.id AND l.line_item_role <> 'parent' AND p.workflow_intent <> 'service_fee'
      )), 0) AS open_work
    FROM customer_orders o LEFT JOIN invoice_coverage ic ON ic.order_id = o.id
  )
  INSERT INTO customer_credit_summaries (
    organization_id, customer_id, outstanding_ar_cents, invoice_pending_billing_cents,
    unbilled_open_orders_cents, open_work_cents
  )
  SELECT p_organization, p_customer, outstanding, pending, unbilled, open_work
  FROM invoice_totals CROSS JOIN order_totals
  ON CONFLICT (organization_id, customer_id) DO UPDATE SET
    outstanding_ar_cents = EXCLUDED.outstanding_ar_cents,
    invoice_pending_billing_cents = EXCLUDED.invoice_pending_billing_cents,
    unbilled_open_orders_cents = EXCLUDED.unbilled_open_orders_cents,
    open_work_cents = EXCLUDED.open_work_cents
  WHERE (customer_credit_summaries.outstanding_ar_cents, customer_credit_summaries.invoice_pending_billing_cents,
    customer_credit_summaries.unbilled_open_orders_cents, customer_credit_summaries.open_work_cents)
    IS DISTINCT FROM (EXCLUDED.outstanding_ar_cents, EXCLUDED.invoice_pending_billing_cents,
    EXCLUDED.unbilled_open_orders_cents, EXCLUDED.open_work_cents);
END;
$$;
--> statement-breakpoint
CREATE FUNCTION queue_customer_credit_summary_change(p_organization varchar, p_source text, p_id varchar) RETURNS void
LANGUAGE sql VOLATILE AS $$
  INSERT INTO customer_credit_summary_changes (transaction_id, organization_id, source, source_id)
  SELECT pg_current_xact_id(), p_organization, p_source, p_id
  WHERE p_organization IS NOT NULL AND p_id IS NOT NULL
  ON CONFLICT DO NOTHING;
$$;
--> statement-breakpoint
CREATE FUNCTION track_customer_credit_summary_change() RETURNS trigger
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
CREATE FUNCTION flush_customer_credit_summary_changes() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  affected_organization varchar;
  affected_customer varchar;
BEGIN
  FOR affected_organization IN
    SELECT DISTINCT organization_id FROM customer_credit_summary_changes
    WHERE transaction_id = NEW.transaction_id ORDER BY organization_id
  LOOP
    PERFORM lock_customer_credit_summary(affected_organization);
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
    LOOP
      IF affected_customer IS NOT NULL THEN
        PERFORM refresh_customer_credit_summary(affected_organization, affected_customer);
      END IF;
    END LOOP;
  END LOOP;
  DELETE FROM customer_credit_summary_changes WHERE transaction_id = NEW.transaction_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER customer_credit_summary_flush
  AFTER INSERT ON customer_credit_summary_changes DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION flush_customer_credit_summary_changes();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_customers AFTER INSERT OR DELETE OR UPDATE OF organization_id, id ON customers
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_orders
  AFTER INSERT OR DELETE OR UPDATE OF organization_id, customer_id, total, state, status, canceled_at ON orders
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_invoices
  AFTER INSERT OR DELETE OR UPDATE OF organization_id, customer_id, contact_id, order_id, status, total, total_cents,
    invoice_version, accounting_approved_at, accounting_approved_version, accounting_approval_revoked_at,
    qb_sync_status, qb_invoice_id, external_accounting_id, last_qb_synced_version, import_source, imported_at,
    is_historical, historical_ar_state, historical_ar_source_balance_cents, historical_ar_approved_at,
    historical_ar_approved_by_user_id, historical_ar_approval_evidence ON invoices
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_payments
  AFTER INSERT OR DELETE OR UPDATE OF organization_id, invoice_id, status, amount_cents ON payments
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_lines
  AFTER INSERT OR DELETE OR UPDATE OF order_id, product_id, line_item_role ON order_line_items
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
--> statement-breakpoint
CREATE TRIGGER customer_credit_summary_products
  AFTER DELETE OR UPDATE OF organization_id, workflow_intent ON products
  FOR EACH ROW EXECUTE FUNCTION track_customer_credit_summary_change();
