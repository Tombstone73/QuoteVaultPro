import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { expect, jest, test } from '@jest/globals';
import { auditLogs, customers, invoices, orders, organizations, payments, users } from '@shared/schema';
import { db } from '../db';
import { StaffOperationRegistry } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

test('manual posting commits one ledger/audit/rollup; callbacks observe commit, never rollback or replay', async () => {
  const [org] = await db.insert(organizations).values({ name: 'Manual receipt fixture', slug: randomUUID() }).returning();
  const [user] = await db.insert(users).values({ email: `${randomUUID()}@example.invalid` }).returning();
  const [customer] = await db.insert(customers).values({ organizationId: org.id, companyName: 'Fixture' }).returning();
  const [order] = await db.insert(orders).values({ organizationId: org.id, customerId: customer.id, orderNumber: randomUUID(), subtotal: '1.23', tax: '0', total: '1.23', createdByUserId: user.id }).returning();
  const [invoice] = await db.insert(invoices).values({ organizationId: org.id, customerId: customer.id, orderId: order.id, invoiceNumber: 123, status: 'billed', subtotal: '1.23', tax: '0', total: '1.23', subtotalCents: 123, totalCents: 123, createdByUserId: user.id, issueDate: new Date() }).returning();
  const entries = () => db.select().from(payments).where(eq(payments.organizationId, org.id));
  const effects: string[] = [];
  const pill = await import('../services/workflowStatusPillService');
  const closing = await import('../services/orderAutoCloseService');
  jest.unstable_mockModule('../services/workflowStatusPillService', () => ({ ...pill, applyWorkflowStatusPillFailSoft: async (arg: any) => {
    expect(arg).toMatchObject({ orderId: order.id, triggerKey: 'payment_received' });
    expect(await entries()).toHaveLength(1); effects.push('pill');
  } }));
  jest.unstable_mockModule('../services/orderAutoCloseService', () => ({ ...closing, reconcileOrderAutoCloseFailSoft: async (arg: any) => {
    expect(arg).toMatchObject({ orderId: order.id, source: 'manual_payment' }); effects.push('reconcile');
  } }));
  const { recordManualPaymentOperation } = await import('../services/billing/manualPaymentRecordOperation');
  const registry = new StaffOperationRegistry(); registry.register(recordManualPaymentOperation);
  const actor = { organizationId: org.id, userId: user.id, organizationRole: 'employee', permissions: [] };
  const input = { invoiceId: invoice.id, amountCents: 123, method: 'check', reference: 'fixture', idempotencyKey: randomUUID() };
  const run = (body = input, rollback = false) => withOperationalEventScope(() => db.transaction(async tx => {
    const row = await registry.execute(recordManualPaymentOperation.id, actor, body, tx);
    if (rollback) throw new Error('forced rollback');
    return row;
  }));
  try {
    expect((await registry.preview(recordManualPaymentOperation.id, actor, input)).preview.details).toMatchObject({ balanceAfterCents: 0 });
    await expect(run(input, true)).rejects.toThrow('forced rollback');
    expect(await entries()).toHaveLength(0); expect(effects).toEqual([]);
    await expect(run({ ...input, amountCents: 124 })).rejects.toThrow('Overpayment');
    const [first, second] = await Promise.all([run(), run()]); expect(first).toEqual(second);
    expect(effects).toEqual(['pill', 'reconcile']);
    await expect(run({ ...input, reference: 'changed' })).rejects.toThrow('different payment');
    expect(await entries()).toHaveLength(1);
    expect(await db.select().from(auditLogs).where(and(eq(auditLogs.organizationId, org.id), eq(auditLogs.actionType, 'manual_payment_recorded')))).toHaveLength(1);
    expect((await db.select().from(invoices).where(eq(invoices.id, invoice.id)))[0]).toMatchObject({ status: 'paid', amountPaid: '1.23', balanceDue: '0.00' });
  } finally {
    for (const table of [payments, auditLogs, invoices, orders, customers] as const) await db.delete(table).where(eq(table.organizationId, org.id));
    await db.delete(users).where(eq(users.id, user.id)); await db.delete(organizations).where(eq(organizations.id, org.id));
  }
});
