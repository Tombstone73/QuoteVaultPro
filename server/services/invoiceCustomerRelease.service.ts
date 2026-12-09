import { and, eq } from 'drizzle-orm';
import { auditLogs, invoices } from '@shared/schema';
import { db } from '../db';
import { z } from 'zod';
import { defineStaffProtected, type StaffOperationTransaction } from '../operations';
import { withOperationalEventScope } from './operationalDependencyEvents';
import { stageInvoiceTransition } from './invoiceOperationalDependencies';
import { getInvoiceCustomerReleaseEligibility } from '../lib/invoiceCustomerRelease';
import { lockInvoicePaymentContext } from './invoicePaymentSession.service';
import { getBillingOwnershipReview } from './billingOwnershipReview.service';
import { BILLING_OWNERSHIP_REVIEW_MESSAGE } from '@shared/billingOwnershipReview';

/** One release-only transaction for every staff surface. The shared payment
 * context lock serializes release against ownership/commercial changes. */
type ReleaseInput = {
  organizationId: string;
  invoiceId: string;
  actorUserId: string;
  actorUserName?: string | null;
};

async function releaseTarget(input: Pick<ReleaseInput, 'organizationId' | 'invoiceId'>, tx?: StaffOperationTransaction) {
    if (tx) await lockInvoicePaymentContext(tx, input.organizationId, [input.invoiceId]);
    const [invoice] = await (tx ?? db).select().from(invoices).where(and(
      eq(invoices.id, input.invoiceId), eq(invoices.organizationId, input.organizationId),
    )).limit(1);
    if (!invoice) throw Object.assign(new Error('Invoice not found.'), { statusCode: 404 });
    if (invoice.customerReleasedAt) return invoice;
    const eligibility = getInvoiceCustomerReleaseEligibility(invoice);
    if (!eligibility.eligible) throw Object.assign(new Error(eligibility.reason!), { statusCode: 409 });
    if (await getBillingOwnershipReview(input.organizationId, invoice.id, tx)) {
      throw Object.assign(new Error(BILLING_OWNERSHIP_REVIEW_MESSAGE), { statusCode: 409 });
    }
    return invoice;
}

async function releaseInTransaction(input: ReleaseInput, tx: StaffOperationTransaction) {
    const invoice = await releaseTarget(input, tx);
    if (invoice.customerReleasedAt) return { releasedAt: invoice.customerReleasedAt, alreadyReleased: true };
    const now = new Date();
    // Deliberately leave status, commercial version, terms, approval and QB
    // checkpoints unchanged. No email or provider work occurs here.
    const [updated] = await tx.update(invoices).set({ customerReleasedAt: now, customerReleasedByUserId: input.actorUserId, updatedAt: now })
      .where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
    stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id,
      previous: invoice, next: updated, origin: 'staff' });
    await tx.insert(auditLogs).values({
      organizationId: input.organizationId, userId: input.actorUserId, userName: input.actorUserName || null,
      actionType: 'invoice_customer_released', entityType: 'invoice', entityId: invoice.id,
      entityName: String(invoice.displayNumber || invoice.invoiceNumber),
      description: 'Invoice released to customer without accounting approval or email delivery.',
      newValues: { customerReleasedAt: now.toISOString(), source: 'staff_manual', invoiceVersion: invoice.invoiceVersion },
    });
    return { releasedAt: now, alreadyReleased: false };
}

export function releaseInvoiceToCustomer(input: ReleaseInput) {
  return withOperationalEventScope(() => db.transaction(tx => releaseInTransaction(input, tx)), { origin: 'staff' });
}

export const releaseInvoiceOperation = defineStaffProtected({
  id: 'invoices.releaseToCustomer', version: '1', description: 'Make an invoice visible to its billing customer without emailing it or approving it for accounting.',
  transports: [{ method: 'POST', path: '/api/invoices/:id/release-to-customer' }],
  input: z.object({ invoiceId: z.string().min(1).max(128) }).strict(),
  effects: ['Grant customer invoice visibility', 'Record release audit and invoice transition'],
  available: actor => actor.organizationRole === 'owner' || actor.organizationRole === 'admin',
  authorize: () => {}, // Preview and execution both load the scoped, eligible invoice; execution locks it.
  authorizeReceipt: async (actor, { invoiceId }, tx) => { await releaseTarget({ organizationId: actor.organizationId, invoiceId }, tx); },
  async preview(actor, { invoiceId }, tx) {
    const row = await releaseTarget({ organizationId: actor.organizationId, invoiceId }, tx);
    const details = { invoiceId, number: row.displayNumber || row.invoiceNumber, version: row.invoiceVersion, customerId: row.customerId,
      contactId: row.contactId, status: row.status, total: row.total, alreadyReleased: Boolean(row.customerReleasedAt) };
    return { revision: JSON.stringify(details), summary: `Release invoice ${details.number} to its customer`, details };
  },
  execute: (actor, { invoiceId }, tx) => releaseInTransaction({ organizationId: actor.organizationId, invoiceId, actorUserId: actor.userId, actorUserName: actor.email }, tx),
});
