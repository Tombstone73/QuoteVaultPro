import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';
import { customerCreditSummaries, customers, organizations } from '@shared/schema';
import { db, pool } from '../../server/db';
import { getCustomerCreditExposures, getPersistedCustomerCreditExposures } from '../../server/services/customerCreditExposureService';

// Run --rebuild explicitly after the migration, then --check before expanding
// CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS. --check never changes source or summary rows.
const [mode, organizationId, customerId] = process.argv.slice(2);
const pageSize = 20;

async function reconcile() {
  if (!['--check', '--rebuild'].includes(mode) || !organizationId || process.argv.length > 5) {
    throw new Error('Usage: tsx scripts/db/reconcileCustomerCreditSummaries.ts --check|--rebuild <organization-id> [customer-id]');
  }
  const [organization] = await db.select({ id: organizations.id }).from(organizations)
    .where(eq(organizations.id, organizationId));
  if (!organization) throw new Error('Organization not found.');

  let after: string | undefined;
  let checked = 0;
  let rebuilt = 0;
  let missing = 0;
  let mismatched = 0;
  for (;;) {
    const result = await db.transaction(async (tx) => {
      if (mode === '--rebuild') {
        // Share commit serialization with the write triggers. Release the
        // lock between small batches to let ordinary financial writes proceed.
        await tx.execute(sql`select lock_customer_credit_summary(${organizationId}::varchar)`);
      }
      const rows = await tx.select({ id: customers.id, creditLimit: customers.creditLimit,
        creditLimitConfiguredAt: customers.creditLimitConfiguredAt })
        .from(customers).where(and(eq(customers.organizationId, organizationId),
          customerId ? eq(customers.id, customerId) : undefined,
          after ? gt(customers.id, after) : undefined))
        .orderBy(asc(customers.id)).limit(pageSize);
      if (!rows.length) return null;

      if (mode === '--rebuild') {
        const ids = sql.join(rows.map(({ id }) => sql`(${id}::varchar)`), sql`, `);
        await tx.execute(sql`select refresh_customer_credit_summary(${organizationId}::varchar, batch.id)
          from (values ${ids}) as batch(id)`);
        return { after: rows.at(-1)!.id, count: rows.length, missing: [], mismatched: [] };
      }
      const stored = await tx.select({ id: customerCreditSummaries.customerId }).from(customerCreditSummaries)
        .where(and(eq(customerCreditSummaries.organizationId, organizationId),
          inArray(customerCreditSummaries.customerId, rows.map(({ id }) => id))));
      const present = new Set(stored.map(({ id }) => id));
      const absent = rows.filter(({ id }) => !present.has(id)).map(({ id }) => id);
      const comparable = rows.filter(({ id }) => present.has(id));
      const source = await getCustomerCreditExposures(organizationId, comparable, tx);
      const summary = await getPersistedCustomerCreditExposures(organizationId, comparable, tx);
      const differences = comparable
        .filter(({ id }) => JSON.stringify(source.get(id)) !== JSON.stringify(summary.get(id)))
        .map(({ id }) => id);
      return { after: rows.at(-1)!.id, count: rows.length, missing: absent, mismatched: differences };
    }, mode === '--check' ? { isolationLevel: 'repeatable read', accessMode: 'read only' } : undefined);
    if (!result) break;
    after = result.after;
    if (mode === '--check') {
      checked += result.count;
      missing += result.missing.length;
      mismatched += result.mismatched.length;
      for (const id of result.missing) console.log(JSON.stringify({ customerId: id, status: 'missing' }));
      for (const id of result.mismatched) console.log(JSON.stringify({ customerId: id, status: 'mismatch' }));
    } else {
      rebuilt += result.count;
    }
  }
  if (customerId && !checked && !rebuilt) throw new Error('Customer not found in the requested organization.');
  console.log(JSON.stringify({ organizationId, checked, rebuilt, missing, mismatched }));
  if (missing || mismatched) process.exitCode = 1;
}

void reconcile()
  .catch(error => {
    console.error(error instanceof Error ? error.message : 'Customer credit reconciliation failed.');
    process.exitCode = 1;
  })
  .finally(() => pool.end());
