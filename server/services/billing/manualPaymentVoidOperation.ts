import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { invoices, payments } from '@shared/schema';
import { db } from '../../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from '../../operations';
import { voidManualPaymentCanonicalInTransaction } from '../../invoicesService';
import { lockInvoicePaymentContext } from '../invoicePaymentSession.service';

const input = z.object({ invoiceId: z.string().min(1).max(128), paymentId: z.string().min(1).max(128) }).strict();
async function reviewTarget(organizationId: string, ids: z.infer<typeof input>, tx?: StaffOperationTransaction) {
  if (tx) await lockInvoicePaymentContext(tx, organizationId, [ids.invoiceId]);
  const [row] = await (tx ?? db).select({ amountCents: payments.amountCents, amount: payments.amount, currency: payments.currency,
    provider: payments.provider, method: payments.method, paymentStatus: payments.status, invoiceStatus: invoices.status,
    invoiceNumber: invoices.invoiceNumber, balanceDue: invoices.balanceDue, invoiceVersion: invoices.invoiceVersion,
    customerId: invoices.customerId, contactId: invoices.contactId,
  }).from(payments).innerJoin(invoices, and(eq(invoices.id, payments.invoiceId), eq(invoices.organizationId, organizationId)))
    .where(and(eq(payments.id, ids.paymentId), eq(payments.invoiceId, ids.invoiceId), eq(payments.organizationId, organizationId))).limit(1);
  if (!row) throw new StaffOperationError(404, 'Payment not found.');
  if (row.provider !== 'manual') throw new StaffOperationError(400, 'Only manual payments can be voided here.');
  return { ...ids, ...row };
}

export const voidManualPaymentOperation = defineStaffProtected({
  id: 'payments.voidManual', version: '1', description: 'Soft-void a recorded manual payment without issuing a refund.', input,
  transports: [{ method: 'POST', path: '/api/invoices/:id/payments/:paymentId/void' }, { method: 'DELETE', path: '/api/payments/:id' }],
  effects: ['Mark the manual payment voided without deleting history', 'Recalculate invoice balance and status', 'Audit the first void'],
  available: () => true, authorize: () => {},
  authorizeReceipt: async (actor, ids, tx) => { await reviewTarget(actor.organizationId, ids, tx); },
  async preview(actor, ids, tx) {
    const details = await reviewTarget(actor.organizationId, ids, tx);
    return { revision: JSON.stringify(details), summary: `Void manual payment ${ids.paymentId} on invoice ${details.invoiceNumber}`, details };
  },
  execute: (actor, ids, tx) => voidManualPaymentCanonicalInTransaction({ ...ids, organizationId: actor.organizationId, userId: actor.userId }, tx),
});
