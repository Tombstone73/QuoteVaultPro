import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { invoices, orders, orderLineItems, products, payments } from '@shared/schema';
import { isCanceledOrder } from '@shared/operationalState';
import { CUSTOMER_PAYMENT_TERM_VALUES } from '@shared/customerCommercialConfiguration';
import { db } from '../../db';
import { buildOrderInvoiceFinancialSnapshot, computeInvoiceFinancialState, markInvoiceSentCanonicalInTransaction, markInvoicesSentCanonical, refreshInvoiceStatus } from '../../invoicesService';
import { invoiceBulkActionPermissions } from '@shared/invoiceBulkActionPermissions';
import { defineStaffProtected, StaffOperationError } from '../../operations';
import { canonicalInvoiceOperations } from './canonicalInvoiceOperations';
import { resolveInvoiceFinancialEligibility } from '../orderBillingService';

const id = z.string().min(1).max(128);
export const issueFirstInvoice = defineStaffProtected({
  id: 'invoices.issueFirst', version: '1', description: 'Create the first order-backed invoice, or return the existing invoice without duplicating it.',
  transports: [{ method: 'POST', path: '/api/orders/:orderId/invoices' }],
  input: z.object({ orderId: id, terms: z.enum(CUSTOMER_PAYMENT_TERM_VALUES).default('due_on_receipt'), customDueDate: z.string().datetime({offset: true}).optional() }).strict(),
  effects: ['Create the invoice and line snapshots and allocate its number', 'Recompute order billing status; record invoice creation and applicable contact accounting promotion', 'No email, accounting approval or provider sync'],
  available: () => true,
  async authorize(actor, { orderId }, tx) {
    const [row] = await (tx ?? db).select({ id: orders.id }).from(orders).where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, orderId))).limit(1);
    if (!row) throw new StaffOperationError(404, 'Order not found');
  },
  async preview({ organizationId }, input, tx) {
    const handle = tx ?? db;
    if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`invoice:${organizationId}:${input.orderId}`}))`);
    const [order] = await handle.select().from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, input.orderId))).limit(1);
    if (!order || isCanceledOrder(order)) throw new StaffOperationError(409, 'Order unavailable for invoice creation');
    const [existing] = await handle.select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.orderId, order.id))).orderBy(invoices.createdAt, invoices.id).limit(1);
    if (existing) return { summary: 'Return the existing linked invoice; no changes', revision: existing.id, details: { orderId: order.id, invoiceId: existing.id } };
    if (!order.customerId && !order.contactId) throw new StaffOperationError(409, 'Select a billing owner before creating an invoice');
    const lines = await handle.select({ line: orderLineItems, workflowIntent: products.workflowIntent, allowZeroPrice: products.allowZeroPrice }).from(orderLineItems)
      .leftJoin(products, and(eq(products.id, orderLineItems.productId), eq(products.organizationId, organizationId))).where(eq(orderLineItems.orderId, order.id)).orderBy(orderLineItems.id);
    const eligibility = resolveInvoiceFinancialEligibility(lines.map(({ line, ...p }) => ({ totalPrice: line.totalPrice, ...p })));
    if (!eligibility.canCreateInvoice) throw new StaffOperationError(409, eligibility.message || 'Order cannot be invoiced');
    const snapshot = buildOrderInvoiceFinancialSnapshot(order, lines.map(r => r.line));
    const details = { orderId: order.id, orderNumber: order.orderNumber, customerId: order.customerId, contactId: order.contactId,
      lineCount: lines.length, subtotalCents: snapshot.subtotalCents, taxCents: snapshot.taxCents, shippingCents: snapshot.shippingCents, totalCents: snapshot.totalCents,
      status: order.redoRootOrderId ? 'draft' : 'billed' };
    const revision = createHash('sha256').update(JSON.stringify([order, lines])).digest('hex');
    return { revision, summary: `Issue the first invoice for order ${order.orderNumber}`, details };
  },
  execute: (actor, input, tx) => canonicalInvoiceOperations.createFirstOrderBackedInvoice({ ...input, customDueDate: input.customDueDate ? new Date(input.customDueDate) : null, organizationId: actor.organizationId, actorUserId: actor.userId }, tx),
});

export const markInvoiceSent = defineStaffProtected({
  id: 'invoices.markSent', version: '1', description: 'Record a delivery that already happened without sending an email.',
  transports: [{ method: 'POST', path: '/api/invoices/:id/mark-sent' }], input: z.object({ invoiceId: id, via: z.enum(['email','manual','portal']) }).strict(),
  effects: ['Set send time, method and invoice version checkpoint', 'Mark invoice sent unless its financial or void status must be retained', 'Audit the marker; no email or processor call'],
  available: () => true,
  async authorize(actor, { invoiceId }, tx) {
    const [row] = await (tx ?? db).select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, actor.organizationId), eq(invoices.id, invoiceId))).limit(1);
    if (!row) throw new StaffOperationError(404, 'Invoice not found');
  },
  async preview(actor, { invoiceId }, tx) {
    if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`invoice:${actor.organizationId}:${invoiceId}`}))`);
    const [row] = await (tx ?? db).select().from(invoices).where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, actor.organizationId))).limit(1);
    if (!row || row.importSource?.toLowerCase() === 'quickbooks') throw new StaffOperationError(409, 'Invoice cannot be marked sent');
    const details = { invoiceId, number: row.displayNumber || row.invoiceNumber, status: row.status, version: row.invoiceVersion, lastSentAt: row.lastSentAt?.toISOString() ?? null, customerId: row.customerId, contactId: row.contactId };
    return { revision: JSON.stringify(details), summary: `Mark invoice ${details.number} as sent`, details };
  },
  execute: (actor, input, tx) => markInvoiceSentCanonicalInTransaction(tx, { ...input, organizationId: actor.organizationId, userId: actor.userId }),
});

export const markSelectedSent = defineStaffProtected({
  id: 'invoices.markSelectedSent', version: '1', description: 'Manually mark selected invoice versions as sent. Missing and imported invoices are skipped.',
  transports: [{ method: 'POST', path: '/api/invoices/mark-sent/bulk' }], input: z.object({ invoiceIds: z.array(id).min(1).max(100) }).strict(),
  effects: markInvoiceSent.effects, available: actor => invoiceBulkActionPermissions(actor.organizationRole, []).markSent, authorize: () => {},
  async preview(actor, { invoiceIds }, tx) {
    const rows = [];
    for (const invoiceId of Array.from(new Set(invoiceIds)).sort()) {
      try { rows.push((await markInvoiceSent.preview(actor, { invoiceId, via: 'manual' }, tx)).details); }
      catch (error) { if (!(error instanceof StaffOperationError)) throw error; rows.push({ invoiceId, skipped: true }); }
    }
    return { revision: createHash('sha256').update(JSON.stringify(rows)).digest('hex'), summary: `Manually mark selected invoices as sent`, details: { rows } };
  },
  execute: (actor, { invoiceIds }, tx) => markInvoicesSentCanonical({ organizationId: actor.organizationId, userId: actor.userId, invoiceIds, via: 'manual' }, tx),
});

export const refreshInvoice = defineStaffProtected({
  id: 'invoices.refreshStatus', version: '1', description: 'Recalculate the invoice balance and lifecycle status from existing payments without changing payment history.',
  transports: [{ method: 'POST', path: '/api/invoices/:id/refresh-status' }], input: z.object({ invoiceId: id }).strict(),
  effects: ['Rebuild invoice balance and status', 'Apply linked order payment-received workflow marker after commit if paid'],
  available: actor => ['owner','admin'].includes(actor.organizationRole ?? ''),
  authorize: (actor, { invoiceId }, tx) => markInvoiceSent.authorize(actor, { invoiceId, via: 'manual' }, tx),
  async preview(actor, { invoiceId }, tx) {
    if (tx) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-rollup:${invoiceId}`}))`);
    const handle = tx ?? db;
    const [row] = await handle.select().from(invoices).where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, actor.organizationId))).limit(1);
    if (!row) throw new StaffOperationError(404, 'Invoice not found');
    const ledger = await handle.select().from(payments).where(and(eq(payments.organizationId, actor.organizationId), eq(payments.invoiceId, invoiceId))).orderBy(payments.id);
    const details = { invoiceId, number: row.displayNumber || row.invoiceNumber, status: row.status, amountPaid: row.amountPaid, balanceDue: row.balanceDue, orderId: row.orderId,
      customerId: row.customerId, contactId: row.contactId, next: computeInvoiceFinancialState(row, ledger) };
    return { revision: createHash('sha256').update(JSON.stringify([row, ledger])).digest('hex'), summary: `Refresh invoice ${details.number} payment status`, details };
  },
  execute: (actor, { invoiceId }, tx) => refreshInvoiceStatus(invoiceId, undefined, tx, actor.organizationId),
});
