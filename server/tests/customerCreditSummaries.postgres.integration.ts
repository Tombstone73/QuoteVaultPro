import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, expect, jest, test } from '@jest/globals';
import { and, eq, sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { customers, invoices, orderLineItems, orders, organizations, payments, products, users } from '@shared/schema';
import { db, pool } from '../db';
import { createInvoiceFromOrder, voidManualPaymentCanonical } from '../invoicesService';
import { recordCustomerPayment } from '../services/billing/customerPaymentOperations';
import { mergeDuplicateCustomers } from '../services/customerCanonicalIdentityService';
import { getCustomerCreditExposures, getPersistedCustomerCreditExposures } from '../services/customerCreditExposureService';
import { projectOrderCreditHolds } from '../services/orderCreditHoldService';
import { registerOrderRoutes } from '../routes/orders.routes';
import { registerCustomerRoutes } from '../routes/customers.routes';
import { safeTestDatabaseUrl } from './helpers/safeTestDatabase';

const url = safeTestDatabaseUrl({ TEST_DATABASE_URL: process.env.TEST_DATABASE_URL });
if (!url || !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname) || process.env.DATABASE_URL !== url) {
  throw new Error('Disposable loopback PostgreSQL is required.');
}

const fixtures: { organizationId: string; userId: string }[] = [];

beforeAll(async () => {
  const migrations = [
    ['0303_customer_credit_summaries', 'lock_customer_credit_summary(character varying)'],
    ['0304_customer_credit_summary_write_locks', 'lock_customer_credit_summary_scope_shared(character varying)'],
  ];
  for (const [migration, verificationFunction] of migrations) {
    const installed = await db.execute(sql`select to_regprocedure(${verificationFunction}) as installed`);
    if (installed.rows[0]?.installed) continue;
    const statements = readFileSync(`server/db/migrations_v2/${migration}.sql`, 'utf8');
    await db.transaction(async tx => {
      for (const statement of statements.split('--> statement-breakpoint')) {
        await tx.execute(sql.raw(statement));
      }
    });
  }
});

async function fixture() {
  const organizationId = randomUUID();
  const userId = randomUUID();
  fixtures.push({ organizationId, userId });
  await db.insert(organizations).values({ id: organizationId, name: 'Credit summary test', slug: organizationId });
  await db.insert(users).values({ id: userId, role: 'admin' });
  const [customer, other] = await db.insert(customers).values(['A Credit fixture', 'B Credit fixture'].map(companyName => ({
    organizationId, companyName, currentBalance: '9000', creditLimit: '80', creditLimitConfiguredAt: new Date(),
  }))).returning();
  const [product] = await db.insert(products).values({ organizationId, name: 'Fixture sign', description: 'Fixture sign' }).returning();
  const [order] = await db.insert(orders).values({
    organizationId, orderNumber: '11010', jobNumber: 11010, customerId: customer.id,
    createdByUserId: userId, state: 'open', total: '100.00', subtotal: '100.00',
  }).returning();
  await db.insert(orderLineItems).values({
    orderId: order.id, productId: product.id, description: 'Fixture sign', quantity: 1, unitPrice: '100.00', totalPrice: '100.00',
  });
  return { organizationId, userId, customer, other, order, product };
}

afterEach(async () => {
  delete process.env.CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS;
  for (const { organizationId, userId } of fixtures.splice(0)) {
    await db.delete(organizations).where(eq(organizations.id, organizationId));
    await db.delete(users).where(eq(users.id, userId));
  }
});
afterAll(async () => { await pool.end(); });

async function positions(f: Awaited<ReturnType<typeof fixture>>) {
  const [legacy, summary] = await Promise.all([
    getCustomerCreditExposures(f.organizationId, [f.customer, f.other]),
    getPersistedCustomerCreditExposures(f.organizationId, [f.customer, f.other]),
  ]);
  expect(summary).toEqual(legacy);
  return summary;
}

test('converts open work to an invoice, approves, settles once, reverses and voids through the credit projection', async () => {
  const f = await fixture();
  const { organizationId, userId, customer, order } = f;
  process.env.CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS = organizationId;

  async function assert(exposure: number, ar: number, unbilled: number) {
    expect((await positions(f)).get(customer.id)).toMatchObject({
      outstandingArCents: ar, pendingBillingCents: exposure - ar,
      creditExposureCents: exposure, unbilledOpenOrdersCents: unbilled, openWorkCents: 10000,
    });
    const [legacy] = await projectOrderCreditHolds(organizationId, [order]);
    const [summary] = await projectOrderCreditHolds(organizationId, [order], db, 'list');
    expect(summary.creditHold).toEqual(legacy.creditHold);
    expect(summary.creditHold.held).toBe(exposure > 8000);
  }

  await assert(10000, 0, 10000);
  const invoice = await createInvoiceFromOrder(organizationId, order.id, userId, { terms: 'due_on_receipt' });
  expect(invoice.totalCents).toBe(10000);
  await assert(10000, 0, 0);

  await db.update(invoices).set({ accountingApprovedAt: new Date(), accountingApprovedVersion: 1 }).where(eq(invoices.id, invoice.id));
  await assert(10000, 10000, 0);

  const pay = () => recordCustomerPayment({
    organizationId, actorUserId: userId, expectedCustomerId: customer.id, invoiceIds: [invoice.id],
    amountCents: 3000, allocationMode: 'oldest_first', method: 'check', appliedAt: new Date(),
    idempotencyKey: `summary-${invoice.id}`, staffSelection: true, provider: 'manual',
  });
  await pay();
  await pay();
  await assert(7000, 7000, 0);
  const rows = await db.select().from(payments).where(eq(payments.invoiceId, invoice.id));
  expect(rows).toHaveLength(1);
  await voidManualPaymentCanonical({ organizationId, userId, invoiceId: invoice.id, paymentId: rows[0].id });
  await assert(10000, 10000, 0);

  await db.update(invoices).set({ status: 'void' }).where(eq(invoices.id, invoice.id));
  await assert(10000, 0, 10000);
  await db.update(products).set({ workflowIntent: 'service_fee' }).where(eq(products.id, f.product.id));
  expect((await positions(f)).get(customer.id)?.openWorkCents).toBe(0);
});

test('backfill, rollback and concurrent transfer/payment converge to the effective customer', async () => {
  const f = await fixture();
  const { organizationId, userId, customer, order, other } = f;
  await db.execute(sql`delete from customer_credit_summaries where organization_id = ${organizationId} and customer_id = ${customer.id}`);
  await expect(getPersistedCustomerCreditExposures(organizationId, [customer])).rejects.toMatchObject({ statusCode: 503 });
  await db.transaction(async tx => {
    await tx.execute(sql`select lock_customer_credit_summary(${organizationId}::varchar)`);
    await tx.execute(sql`select refresh_customer_credit_summary(${organizationId}::varchar, ${customer.id}::varchar)`);
  });
  await positions(f);

  const [invoice] = await db.insert(invoices).values({
    organizationId, orderId: order.id, customerId: customer.id, invoiceNumber: 1, createdByUserId: userId,
    status: 'billed', totalCents: 10000, accountingApprovedAt: new Date(), accountingApprovedVersion: 1,
  }).returning();
  await expect(db.transaction(async tx => {
    await tx.update(orders).set({ customerId: other.id }).where(eq(orders.id, order.id));
    throw new Error('intended rollback');
  })).rejects.toThrow('intended rollback');
  expect((await positions(f)).get(customer.id)?.outstandingArCents).toBe(10000);

  // Hold a payment transaction open until the transfer and its summary
  // commit. The deferred projection must resolve the invoice owner again.
  let paymentInserted!: () => void;
  const inserted = new Promise<void>(resolve => { paymentInserted = resolve; });
  let transferFinished!: () => void;
  const transferred = new Promise<void>(resolve => { transferFinished = resolve; });
  const settle = db.transaction(async tx => {
    await tx.insert(payments).values({ organizationId, invoiceId: invoice.id, amount: '20.00', amountCents: 2000 });
    paymentInserted();
    await transferred;
  });
  await inserted;
  try {
    await db.update(orders).set({ customerId: other.id }).where(eq(orders.id, order.id));
  } finally {
    transferFinished();
    await settle;
  }
  const result = await positions(f);
  expect(result.get(customer.id)?.outstandingArCents).toBe(0);
  expect(result.get(other.id)?.outstandingArCents).toBe(8000);

  await db.update(orders).set({ customerId: null }).where(eq(orders.id, order.id));
  expect((await positions(f)).get(customer.id)?.outstandingArCents).toBe(8000);

  await mergeDuplicateCustomers({
    organizationId, duplicateCustomerId: customer.id, survivorCustomerId: other.id,
    actorUserId: userId, reviewed: true, reason: 'Synthetic reviewed merge',
  });
  const merged = await positions(f);
  expect(merged.get(customer.id)?.outstandingArCents).toBe(0);
  // The canonical merge retires accounting approval for the moved native invoice.
  expect(merged.get(other.id)).toMatchObject({ outstandingArCents: 0, pendingBillingCents: 8000, creditExposureCents: 8000 });
});

test('mounted list routes use a fixed summary read and paid history adds nothing to A/R', async () => {
  const f = await fixture();
  const { organizationId, userId, customer } = f;
  process.env.CUSTOMER_CREDIT_SUMMARY_LIST_ORGANIZATIONS = organizationId;
  const app = express();
  const identity: express.RequestHandler = (req, _res, next) => {
    Object.assign(req, { organizationId, orgRole: 'admin', user: { id: userId, role: 'admin', accountType: 'INTERNAL_USER' } });
    next();
  };
  const middleware = { isAuthenticated: identity, tenantContext: identity, isAdmin: identity, isAdminOrOwner: identity };
  registerCustomerRoutes(app, middleware);
  await registerOrderRoutes(app, middleware);

  async function readLists() {
    const queries = jest.spyOn(pool, 'query');
    try {
      const client = request(app);
      const orderPage = await client.get('/api/orders?state=open&page=1&pageSize=100&includeThumbnails=false').expect(200);
      const customerPage = await client.get('/api/customers?page=1&pageSize=20&sortBy=name').expect(200);
      expect(orderPage.body.items[0].creditHold.requiredPaymentCents).toBe(2000);
      expect(customerPage.body.data.customers[0]).toMatchObject({ pendingBillingCents: 10000, outstandingArCents: 0 });
      const statements = queries.mock.calls.map(([arg]) => typeof arg === 'string' ? arg : (arg as { text?: string }).text ?? '');
      return {
        summary: statements.filter(text => text.includes('from "customer_credit_summaries"')).length,
        creditHistory: statements.filter(text => !text.includes('from "customer_credit_summaries"')
          && (text.includes('from "invoices" left join "orders"') || text.includes('from "payments"'))).length,
      };
    } finally {
      queries.mockRestore();
    }
  }
  expect(await readLists()).toEqual({ summary: 2, creditHistory: 0 });
  await db.execute(sql`
    insert into invoices (organization_id, customer_id, invoice_number, status, total, total_cents,
      created_by_user_id, import_source, imported_at, is_historical, historical_ar_state)
    select ${organizationId}, ${customer.id}, number, 'paid', '50.00', 5000,
      ${userId}, 'quickbooks', now(), true, 'historical_closed'
    from generate_series(1, 11000) numbers(number)
  `);
  expect(await readLists()).toEqual({ summary: 2, creditHistory: 0 });
  expect((await positions(f)).get(customer.id)?.outstandingArCents).toBe(0);
  expect(await db.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.customerId, customer.id)))).toHaveLength(11000);
});

test('live and persisted customer views report the post-cutover Imported A/R balance', async () => {
  const f = await fixture();
  const { organizationId, userId, customer } = f;
  const [invoice] = await db.insert(invoices).values({ organizationId, customerId: customer.id, invoiceNumber: 16120, status: 'billed',
    total: '1000.00', totalCents: 100000, balanceDue: '200.00', createdByUserId: userId, importSource: 'csv', externalAccountingId: 'csv-ref',
    historicalArState: 'historical_open_ar_reconciled', historicalArSourceBalanceCents: 20000, historicalArApprovedAt: new Date(),
    historicalArApprovedByUserId: userId, historicalArApprovalEvidence: { sourceInvoiceId: 'csv-ref', customerId: customer.id,
      sourceStatus: 'open', sourceDate: '2020-01-01', paymentEvidence: 'verified_ledger', originalCents: 100000, remainingCents: 20000 },
  }).returning();
  expect((await positions(f)).get(customer.id)?.outstandingArCents).toBe(20000);
  await db.insert(payments).values({ organizationId, invoiceId: invoice.id, amount: '75.00', amountCents: 7500, provider: 'manual', status: 'succeeded' });
  expect((await positions(f)).get(customer.id)?.outstandingArCents).toBe(12500);
});

test('a blocked summary commit does not delay a different customer, but a competing same-customer write waits', async () => {
  const f = await fixture();
  const { organizationId, userId, customer, other, order } = f;
  const tag = randomUUID().replace(/-/g, '');
  const gate = sql.identifier(`test_credit_gate_${tag}`);
  const statement = sql.identifier(`test_credit_trigger_${tag}`);
  const lockId = 1790957401;
  const coordinator = await pool.connect();
  let release!: Promise<unknown>;
  let same!: Promise<unknown>;
  try {
    await coordinator.query('SELECT pg_advisory_lock($1)', [lockId]);
    await db.execute(sql`CREATE FUNCTION ${gate}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('ph_test.credit_gate', true) = 'on' THEN
          PERFORM pg_advisory_xact_lock(1790957401);
        END IF;
        RETURN NEW;
      END;
    $$`);
    await db.execute(sql`CREATE TRIGGER ${statement} AFTER UPDATE ON customer_credit_summaries
      FOR EACH ROW EXECUTE FUNCTION ${gate}()`);

    let heavyPid = 0;
    release = db.transaction(async tx => {
      const pid = await tx.execute(sql`SELECT pg_backend_pid() AS pid, set_config('ph_test.credit_gate', 'on', true)`);
      heavyPid = Number(pid.rows[0]?.pid);
      await tx.update(orders).set({ total: '101.00' }).where(eq(orders.id, order.id));
    });

    const waitForBlocked = async (pid: () => number) => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const response = await coordinator.query('SELECT cardinality(pg_blocking_pids($1)) AS blockers', [pid()]);
        if (response.rows[0]?.blockers > 0) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Expected the test write to wait on a database lock.');
    };
    await waitForBlocked(() => heavyPid);
    const invoiceFor = (customerId: string, invoiceNumber: number) => ({
      organizationId, customerId, invoiceNumber, createdByUserId: userId, totalCents: 5000,
    });
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx.insert(invoices).values(invoiceFor(other.id, 12001));
    });

    let samePid = 0;
    same = db.transaction(async tx => {
      const pid = await tx.execute(sql`SELECT pg_backend_pid() AS pid`);
      samePid = Number(pid.rows[0]?.pid);
      await tx.insert(invoices).values(invoiceFor(customer.id, 12002));
    });
    await waitForBlocked(() => samePid);
  } finally {
    await coordinator.query('SELECT pg_advisory_unlock($1)', [lockId]);
    coordinator.release();
    await Promise.allSettled([release, same]);
    await db.execute(sql`DROP TRIGGER IF EXISTS ${statement} ON customer_credit_summaries`);
    await db.execute(sql`DROP FUNCTION IF EXISTS ${gate}()`);
  }

  await release;
  await same;
  const result = await positions(f);
  expect(result.get(customer.id)?.pendingBillingCents).toBe(15100);
  expect(result.get(other.id)?.pendingBillingCents).toBe(5000);
});
