import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { invoices, orders, payments } from '@shared/schema';
import { importedReceivablePaymentBlockReason, isImportedHistoricalInvoice } from '@shared/historicalArAuthority';
import { isCanceledOrder } from '@shared/operationalState';
import { getInvoiceFinancialPaymentEligibility } from '@shared/paymentOrchestration';
import { db } from '../../db';
import { computeInvoiceFinancialState, recordManualPaymentInTransaction } from '../../invoicesService';
import { defineStaffProtected, StaffOperationError } from '../../operations';
import { lockInvoicePaymentContext } from '../invoicePaymentSession.service';

export const recordManualPaymentOperation = defineStaffProtected({
  id: 'payments.recordManual', version: '1', description: 'Record money already received on one invoice; never charge a card or transfer funds.',
  transports: [{ method: 'POST', path: '/api/invoices/:id/payments/manual' }, { method: 'POST', path: '/api/invoices/:id/payments' }, { method: 'POST', path: '/api/payments' }],
  input: z.object({ invoiceId: z.string().min(1).max(128), amountCents: z.number().int().min(1).max(2147483647),
    method: z.enum(['cash','check','wire','bank_transfer','ach','other']), idempotencyKey: z.string().trim().min(1).max(240),
    notes: z.string().max(5000).optional(), reference: z.string().max(255).optional(), appliedAt: z.string().datetime({ offset: true }).optional(),
  }).strict(),
  effects: ['Record one manual ledger payment and audit', 'Recalculate invoice paid amount, balance and status', 'On first full payment only, reconcile linked order workflow status and auto-close after commit'],
  available: () => true,
  async authorize(actor, { invoiceId }, tx) {
    const [row] = await (tx ?? db).select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, actor.organizationId), eq(invoices.id, invoiceId))).limit(1);
    if (!row) throw new StaffOperationError(404, 'Invoice not found');
  },
  async preview({ organizationId }, input, tx) {
    if (tx) await lockInvoicePaymentContext(tx, organizationId, [input.invoiceId]);
    const handle = tx ?? db;
    const [invoice] = await handle.select().from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, input.invoiceId))).limit(1);
    if (!invoice) throw new StaffOperationError(404, 'Invoice not found');
    const [used] = await handle.select({ id: payments.id }).from(payments).where(and(eq(payments.organizationId, organizationId), eq(payments.provider, 'manual'), eq(payments.providerIdempotencyKey, `ui:${input.idempotencyKey}`))).limit(1);
    if (used) throw new StaffOperationError(409, 'Payment key already used; inspect the existing payment.');
    const importedBlock = importedReceivablePaymentBlockReason(invoice);
    if (importedBlock) throw new StaffOperationError(409, importedBlock);
    if (invoice.orderId) {
      const [order] = await handle.select().from(orders).where(and(eq(orders.id, invoice.orderId), eq(orders.organizationId, organizationId))).limit(1);
      if (!order || isCanceledOrder(order)) throw new StaffOperationError(409, 'Invoice order is not available for payment.');
      if (isImportedHistoricalInvoice(invoice) && order.customerId !== invoice.customerId) {
        throw new StaffOperationError(409, 'The approved imported invoice customer differs from its linked Order owner.');
      }
    }
    const rows = await handle.select().from(payments).where(and(eq(payments.organizationId, organizationId), eq(payments.invoiceId, invoice.id)));
    const state = computeInvoiceFinancialState(invoice, rows);
    const eligibility = getInvoiceFinancialPaymentEligibility({ invoiceStatus: invoice.status, remainingCents: state.amountDueCents });
    if (!eligibility.payable || input.amountCents > state.amountDueCents) throw new StaffOperationError(409, eligibility.blockedReason || 'Overpayment not allowed.');
    const details = { invoiceId: invoice.id, number: invoice.displayNumber || invoice.invoiceNumber, version: invoice.invoiceVersion, status: invoice.status,
      customerId: invoice.customerId, contactId: invoice.contactId, orderId: invoice.orderId, currency: invoice.currency,
      amountCents: input.amountCents, method: input.method, balanceBeforeCents: state.amountDueCents, balanceAfterCents: state.amountDueCents - input.amountCents };
    return { revision: JSON.stringify(details), summary: `Record ${input.amountCents} cents received on invoice ${details.number}`, details };
  },
  execute: (actor, input, tx) => recordManualPaymentInTransaction({ ...input, amount: input.amountCents / 100, paidAt: input.appliedAt ? new Date(input.appliedAt) : undefined,
    organizationId: actor.organizationId, userId: actor.userId, source: 'ui', idempotencyKey: `ui:${input.idempotencyKey}` }, tx),
});
