# Customer credit summary rollout and recovery

Orders and Customers use the persisted credit position only for organization IDs listed in `CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS`. The source records remain authoritative. The source-table triggers maintain the derived rows in the same transaction as the financial writes. PostgreSQL aborts the source write if that maintenance fails.

## Enable the stored reads

1. Verify the target Railway service and database. Apply the normal migration release with the organization absent from the list-read setting.
2. Run `node --import tsx scripts/db/reconcileCustomerCreditSummaries.ts --rebuild <organization-id>` with that service's database configuration. The command rebuilds up to 20 customers per transaction and releases the exclusive tenant lock between batches. A customer ID as the last argument limits the rebuild to that customer.
3. Run the same command with `--check` and the organization ID. Resolve missing or mismatched summaries before continuing. The check reads the existing source calculation and compares it with the persisted values.
4. Add the verified organization to `CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS`. Verify the deployment and the two lists.

## Recover from a read or write regression

Remove the affected organization from the list-read setting and verify the new application deployment is serving. This restores the source calculation. The triggers stay active and keep the summaries current. Stop here for an issue limited to reads.

If trigger maintenance is disrupting financial writes, first turn off persisted list reads for **all** organizations on this database and verify the running application uses the source calculation. Then execute the following as the authorized database owner. This database-wide pause affects credit summary maintenance only. The lock timeout rolls the transaction back if it cannot acquire every table lock promptly. Verify the pause succeeded before treating it as active.

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE customers DISABLE TRIGGER customer_credit_summary_customers;
ALTER TABLE invoices DISABLE TRIGGER customer_credit_summary_invoices;
ALTER TABLE order_line_items DISABLE TRIGGER customer_credit_summary_lines;
ALTER TABLE orders DISABLE TRIGGER customer_credit_summary_orders;
ALTER TABLE payments DISABLE TRIGGER customer_credit_summary_payments;
ALTER TABLE products DISABLE TRIGGER customer_credit_summary_products;
COMMIT;
```

Summaries may be stale after this pause. Keep persisted reads off while restoring maintenance.

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE customers ENABLE TRIGGER customer_credit_summary_customers;
ALTER TABLE invoices ENABLE TRIGGER customer_credit_summary_invoices;
ALTER TABLE order_line_items ENABLE TRIGGER customer_credit_summary_lines;
ALTER TABLE orders ENABLE TRIGGER customer_credit_summary_orders;
ALTER TABLE payments ENABLE TRIGGER customer_credit_summary_payments;
ALTER TABLE products ENABLE TRIGGER customer_credit_summary_products;
COMMIT;
```

After enabling the triggers, rebuild and check every organization that will use the stored reads. Run the deployment step above only after the checks pass. This procedure leaves the migration history, invoice and payment records, and canonical credit-hold calculation in place.
