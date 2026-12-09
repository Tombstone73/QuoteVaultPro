import { getBillingOwnershipReview } from './billingOwnershipReview.service';
import { BILLING_OWNERSHIP_REVIEW_MESSAGE } from '@shared/billingOwnershipReview';
import { and, eq, sql } from 'drizzle-orm';
import { auditLogs, customers, invoices, organizations } from '@shared/schema';
import { db } from '../db';
import { withOperationalEventScope } from './operationalDependencyEvents';
import { stageInvoiceTransition } from './invoiceOperationalDependencies';
import { lockInvoicePaymentContext } from './invoicePaymentSession.service';
export { accountingApprovalRevocationPatch, getInvoiceAccountingApprovalState, getInvoiceQuickBooksApprovalEligibility, isInvoiceApprovedForAccounting } from '../lib/invoiceAccountingApproval';
import { getInvoiceAccountingApprovalState } from '../lib/invoiceAccountingApproval';
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { resolveQuickBooksPreferencesFromOrgPreferences } from '@shared/quickBooksPreferences';
import {
  calculateInvoiceDueDateFromTerms,
  hasInvoicePaymentTermsStartedOrApprovalHistory,
  resolveFirstInvoiceTermsStart,
} from '@shared/invoicePaymentTerms';
import { firstApprovalInvoiceDate, invoiceDocumentDatePart } from '../lib/invoiceDocumentDate';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { defineStaffProtected } from '../operations';
import { invoiceBulkActionPermissions } from '@shared/invoiceBulkActionPermissions';

export async function approveInvoicesForAccounting(input: {
  organizationId: string;
  invoiceIds: string[];
  actorUserId?: string | null;
  actorUserName?: string | null;
  source?: "manual" | "invoice_delivery_automation";
}, options?: { tx?: any; preview?: Array<Record<string, unknown>> }) {
  const uniqueIds = Array.from(new Set(input.invoiceIds.map(String).filter(Boolean)));
  const approve = async (tx: any) => {
    await lockInvoicePaymentContext(tx, input.organizationId, uniqueIds);
    const [organization] = await tx
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .limit(1);
    const preferences = (organization?.settings as any)?.preferences;
    const { autoQueueApprovedInvoices } = resolveQuickBooksPreferencesFromOrgPreferences(preferences);
    const results: Array<{ id: string; outcome: 'approved' | 'skipped' | 'failed'; reason: string | null; code?: string }> = [];
    for (const invoiceId of uniqueIds) {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`invoice-accounting-approval:${input.organizationId}:${invoiceId}`}))`);
      const [invoice] = await tx.select().from(invoices).where(and(eq(invoices.id, invoiceId), eq(invoices.organizationId, input.organizationId))).limit(1);
      if (!invoice) { results.push({ id: invoiceId, outcome: 'failed', reason: 'Invoice not found.' }); continue; }
      if (await getBillingOwnershipReview(input.organizationId, invoice.id, tx)) {
        results.push({ id: invoiceId, outcome: 'skipped', reason: BILLING_OWNERSHIP_REVIEW_MESSAGE, code: 'BILLING_OWNERSHIP_REVIEW_REQUIRED' }); continue;
      }
      if (resolveHistoricalArState(invoice) !== null) {
        results.push({ id: invoiceId, outcome: 'skipped', reason: 'Imported invoices require historical A/R reconciliation, not native accounting approval.' }); continue;
      }
      if (['void', 'canceled', 'cancelled'].includes(String(invoice.status || '').toLowerCase())) {
        results.push({ id: invoiceId, outcome: 'skipped', reason: 'Void or canceled invoices cannot be approved for accounting.' }); continue;
      }
      if (getInvoiceAccountingApprovalState(invoice as any) === 'approved') {
        results.push({ id: invoiceId, outcome: 'skipped', reason: 'Invoice is already approved for its current accounting version.' }); continue;
      }
      const now = new Date();
      const startsTermsOnThisApproval = !hasInvoicePaymentTermsStartedOrApprovalHistory(invoice as Record<string, unknown>);
      const hasProviderInvoiceLink = Boolean(String(invoice.qbInvoiceId || invoice.externalAccountingId || '').trim());
      const establishesInvoiceDate = startsTermsOnThisApproval && !hasProviderInvoiceLink;
      const invoiceDate = establishesInvoiceDate
        ? firstApprovalInvoiceDate(now, (organization?.settings as any)?.timezone ?? preferences?.timezone)
        : invoice.issueDate;
      const [customer] = invoice.customerId
        ? await tx.select({ paymentTerms: customers.paymentTerms }).from(customers).where(and(
          eq(customers.id, invoice.customerId),
          eq(customers.organizationId, input.organizationId),
        )).limit(1)
        : [null];
      const termsStart = startsTermsOnThisApproval
        ? resolveFirstInvoiceTermsStart({
          customerPaymentTerms: customer?.paymentTerms,
          invoiceTerms: invoice.terms,
          approvalAt: now,
          existingDueDate: invoice.dueDate,
        })
        : null;
      if (termsStart?.validationError) {
        results.push({ id: invoiceId, outcome: 'failed', reason: termsStart.validationError, code: 'CUSTOM_PAYMENT_TERMS_DUE_DATE_REQUIRED' }); continue;
      }
      const firstDueDate = establishesInvoiceDate && termsStart && termsStart.terms !== 'custom'
        ? calculateInvoiceDueDateFromTerms({ termsStartedAt: invoiceDate, terms: termsStart.terms })
        : termsStart?.dueDate ?? null;
      const approvedVersion = Number(invoice.invoiceVersion || 1);
      const contactQuickBooksHold = Boolean(invoice.contactId && !invoice.customerId);
      const shouldQueueInitialSync = autoQueueApprovedInvoices && !hasProviderInvoiceLink && !contactQuickBooksHold;
      if (options?.preview) {
        options.preview.push({ id: invoice.id, number: invoice.displayNumber || invoice.invoiceNumber, version: approvedVersion, customerId: invoice.customerId,
          contactId: invoice.contactId, totalCents: invoice.totalCents, balanceDue: invoice.balanceDue, status: invoice.status, currency: invoice.currency,
          invoiceDate: invoiceDocumentDatePart(invoiceDate), terms: termsStart?.terms ?? invoice.terms, dueDate: invoiceDocumentDatePart(firstDueDate ?? invoice.dueDate),
          startsTerms: startsTermsOnThisApproval, localQuickBooksQueue: shouldQueueInitialSync, quickBooksHold: contactQuickBooksHold });
        results.push({ id: invoiceId, outcome: 'approved', reason: null });
        continue;
      }
      const [updated] = await tx.update(invoices).set({
        ...(establishesInvoiceDate ? { issueDate: invoiceDate, issuedAt: invoiceDate } : {}),
        accountingApprovedAt: now,
        accountingApprovedByUserId: input.actorUserId,
        accountingApprovedVersion: approvedVersion,
        accountingApprovalRevokedAt: null,
        ...(termsStart ? {
          termsStartedAt: now,
          terms: termsStart.terms,
          dueDate: firstDueDate,
        } : {}),
        // Approval changes only local queue state. Existing provider-linked
        // invoices retain their established update/resync behavior.
        ...(contactQuickBooksHold
          ? { qbSyncStatus: 'failed', qbLastError: 'Invoice billing owner is a Contact without a QuickBooks customer mapping. Review before syncing.', syncStatus: 'skipped', syncError: 'Contact billing owner requires QuickBooks mapping review.' }
          : shouldQueueInitialSync
          ? { qbSyncStatus: 'pending', qbLastError: null, syncStatus: 'pending', syncError: null }
          : String(invoice.qbSyncStatus || '').toLowerCase() === 'pending'
            ? { qbSyncStatus: 'not_synced', qbLastError: null, syncStatus: 'pending', syncError: null }
            : {}),
        updatedAt: now,
      } as any).where(and(eq(invoices.id, invoice.id), eq(invoices.organizationId, input.organizationId))).returning();
      stageInvoiceTransition({ organizationId: input.organizationId, invoiceId: invoice.id,
        previous: invoice, next: updated, origin: input.source === 'invoice_delivery_automation' ? 'system' : 'staff' });
      await tx.insert(auditLogs).values({
        organizationId: input.organizationId,
        userId: input.actorUserId || null,
        userName: input.actorUserName || null,
        actionType: 'invoice_accounting_approved',
        entityType: 'invoice',
        entityId: invoice.id,
        entityName: String(invoice.displayNumber || invoice.invoiceNumber),
        description: input.source === 'invoice_delivery_automation'
          ? 'Invoice automatically approved for accounting after provider-confirmed customer delivery.'
          : 'Invoice approved for accounting for its current commercial version.',
        newValues: {
          approvedAccountingVersion: approvedVersion,
          approvedAt: now.toISOString(),
          invoiceDate: invoiceDocumentDatePart(invoiceDate),
          source: input.source || 'manual',
          quickBooksAutoQueued: shouldQueueInitialSync,
          quickBooksReviewHold: contactQuickBooksHold,
          ...(termsStart ? {
            terms: termsStart.terms,
            termsStartedAt: now.toISOString(),
            dueDate: firstDueDate?.toISOString() ?? null,
          } : {}),
        } as any,
      } as any);
      results.push({ id: invoiceId, outcome: 'approved', reason: null });
    }
    return {
      requested: uniqueIds.length,
      approved: results.filter((result) => result.outcome === 'approved').length,
      skipped: results.filter((result) => result.outcome === 'skipped').length,
      failed: results.filter((result) => result.outcome === 'failed').length,
      results,
    };
  };
  return options?.tx ? approve(options.tx) : withOperationalEventScope(() => db.transaction(approve), { origin: 'staff' });
}

const approvalInput = z.object({ invoiceIds: z.array(z.string().min(1).max(128)).min(1).max(100) }).strict();
export const approveInvoicesOperation = defineStaffProtected({
  id: 'invoices.approveAccounting', version: '1', description: 'Approve selected invoices for accounting using current invoice and customer terms.',
  transports: [{method: 'POST', path: '/api/invoices/:id/approve-for-accounting'}, {method: 'POST', path: '/api/invoices/accounting-approval/bulk'}],
  input: approvalInput, available: actor => invoiceBulkActionPermissions(actor.organizationRole, []).approve,
  authorize: () => {}, // Each row is resolved under the organization lock by the same approval service; misses retain native per-row outcomes.
  effects: ['Approve eligible commercial versions and record approval audits', 'Start first-approval terms and establish dates where applicable', 'Conditionally set durable native QuickBooks queue status; no provider call'],
  async preview(actor, { invoiceIds }, tx) {
    const invoices: Array<Record<string, unknown>> = [];
    const result = await approveInvoicesForAccounting({ organizationId: actor.organizationId, invoiceIds, actorUserId: actor.userId }, { tx, preview: invoices });
    const details = { ...result, invoices };
    return { revision: createHash('sha256').update(JSON.stringify(details)).digest('hex'), details, summary: `Approve ${result.approved} of ${result.requested} invoices for accounting` };
  },
  execute: (actor, { invoiceIds }, tx) => approveInvoicesForAccounting({ organizationId: actor.organizationId, invoiceIds, actorUserId: actor.userId, actorUserName: actor.email }, { tx }),
});
