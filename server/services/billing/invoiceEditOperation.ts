import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { auditLogs, customers, invoices } from '@shared/schema';
import { CUSTOMER_PAYMENT_TERM_VALUES } from '@shared/customerCommercialConfiguration';
import { calculateInvoiceDueDateFromTerms } from '@shared/invoicePaymentTerms';
import { resolveHistoricalArState } from '@shared/historicalArAuthority';
import { db } from '../../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationTransaction } from '../../operations';
import { accountingApprovalRevocationPatch, getInvoiceAccountingApprovalState } from '../../lib/invoiceAccountingApproval';
import { lockInvoicePaymentContext, retireInvoicePaymentSessions } from '../invoicePaymentSession.service';
import { stageInvoiceTransition } from '../invoiceOperationalDependencies';

const patchSchema = z.object({ notesPublic: z.string().max(16000).optional(), notesInternal: z.string().max(16000).optional(),
  customerId: z.string().min(1).max(128).optional(), terms: z.enum(CUSTOMER_PAYMENT_TERM_VALUES).optional(), customDueDate: z.string().datetime({ offset: true }).optional(),
}).strict().refine(value => Object.values(value).some(v => v !== undefined), 'Provide an invoice field to update');
const schema = z.object({ invoiceId: z.string().min(1).max(128), patch: patchSchema }).strict();
const fail = (status: number, code: string, message: string): never => { throw Object.assign(new StaffOperationError(status, message), { code }); };

async function prepare(organizationId: string, { invoiceId, patch }: z.infer<typeof schema>, tx?: StaffOperationTransaction) {
  if (tx) await lockInvoicePaymentContext(tx, organizationId, [invoiceId]);
  const handle = tx ?? db;
  const query = handle.select().from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoiceId))).limit(1);
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw new StaffOperationError(404, 'Invoice not found');
  const ownerChange = patch.customerId !== undefined && patch.customerId !== row.customerId;
  const termsChange = patch.terms !== undefined && patch.terms !== row.terms;
  if ((ownerChange || patch.terms !== undefined || patch.customDueDate !== undefined) && (resolveHistoricalArState(row) !== null || row.importSource?.toLowerCase() === 'quickbooks')) fail(400, 'INVOICE_IMPORTED_READ_ONLY', 'Imported accounting fields are read-only');
  if (ownerChange) {
    if (row.contactId) fail(409, 'INVOICE_CONTACT_BILLING_OWNER_REVIEW_REQUIRED', 'Change Contact-owned billing through its Order.');
    if (row.status !== 'draft') fail(400, 'INVOICE_LOCKED_FINALIZED', 'Only draft invoice billing owners can be changed.');
    const [customer] = await handle.select({ id: customers.id }).from(customers).where(and(eq(customers.id, patch.customerId!), eq(customers.organizationId, organizationId))).limit(1);
    if (!customer) fail(404, 'CUSTOMER_NOT_FOUND', 'Customer not found');
  }
  if ((termsChange || patch.customDueDate !== undefined) && !['draft','billed','finalized','sent','partially_paid'].includes(row.status)) fail(400, 'INVOICE_RECEIVABLE_FIELDS_LOCKED', 'Terms and due date cannot be edited for this invoice status.');
  const due = patch.customDueDate !== undefined ? new Date(patch.customDueDate) : termsChange && row.termsStartedAt && patch.terms !== 'custom'
    ? calculateInvoiceDueDateFromTerms({ termsStartedAt: row.termsStartedAt, terms: patch.terms! }) : null;
  if (termsChange && patch.terms === 'custom' && !due && !row.dueDate) fail(400, 'CUSTOM_PAYMENT_TERMS_DUE_DATE_REQUIRED', 'Custom payment terms require a due date.');
  const dueChange = Boolean(due && due.getTime() !== row.dueDate?.getTime());
  const commercial = ownerChange || termsChange || dueChange;
  const updates = { ...(ownerChange ? { customerId: patch.customerId } : {}), ...(termsChange ? { terms: patch.terms } : {}), ...(dueChange ? { dueDate: due! } : {}),
    ...(patch.notesInternal !== undefined && patch.notesInternal !== row.notesInternal ? { notesInternal: patch.notesInternal } : {}),
    ...(patch.notesPublic !== undefined && patch.notesPublic !== row.notesPublic ? { notesPublic: patch.notesPublic } : {}),
    ...(commercial ? { invoiceVersion: Number(row.invoiceVersion || 1) + 1, ...accountingApprovalRevocationPatch(row),
      ...(row.qbInvoiceId || row.externalAccountingId ? { qbSyncStatus: 'needs_resync' as const } : {}) } : {}) };
  return { row, updates, ownerChange, commercial };
}

export const invoiceEditOperation = defineStaffProtected({
  id: 'invoices.edit', version: '1', description: 'Update invoice notes or permitted receivable fields; never directly edit ledger totals.',
  transports: [{ method: 'PATCH', path: '/api/invoices/:id' }], input: schema, available: () => true,
  async authorizeReceipt(actor, { invoiceId }, tx) {
    const [row] = await (tx ?? db).select({ id: invoices.id }).from(invoices).where(and(eq(invoices.organizationId, actor.organizationId), eq(invoices.id, invoiceId))).limit(1);
    if (!row) throw new StaffOperationError(404, 'Invoice not found');
  }, authorize: () => {},
  effects: ['Update the reviewed fields and audit the edit', 'Commercial changes advance version and revoke accounting approval; linked invoices may require resync', 'Billing owner changes invalidate guest payment links; external payment attempts must be reconciled separately'],
  async preview(actor, input, tx) {
    const { row, updates, commercial } = await prepare(actor.organizationId, input, tx);
    const details = { invoiceId: row.id, number: row.displayNumber || row.invoiceNumber, status: row.status, version: row.invoiceVersion, customerId: row.customerId, contactId: row.contactId,
      terms: row.terms, dueDate: row.dueDate?.toISOString() ?? null, nextDueDate: updates.dueDate?.toISOString() ?? row.dueDate?.toISOString() ?? null, revokeApproval: commercial && getInvoiceAccountingApprovalState(row) === 'approved', changedFields: Object.keys(updates).sort() };
    return { revision: createHash('sha256').update(JSON.stringify(row)).digest('hex'), summary: `Update invoice ${details.number}`, details };
  },
  async execute(actor, input, tx) {
    const { row, updates, commercial, ownerChange } = await prepare(actor.organizationId, input, tx);
    if (!Object.keys(updates).length) return row;
    if (commercial) await retireInvoicePaymentSessions(tx, { organizationId: actor.organizationId, invoiceId: row.id, expectedVersion: Number(row.invoiceVersion || 1), ownerChange, internalOnly: true });
    const [updated] = await tx.update(invoices).set({ ...updates, ...(commercial ? { accountingUpdatedAt: new Date() } : {}), updatedAt: new Date() }).where(and(eq(invoices.organizationId, actor.organizationId), eq(invoices.id, row.id))).returning();
    const audit = { organizationId: actor.organizationId, userId: actor.userId, userName: actor.email ?? null, entityType: 'invoice', entityId: row.id, entityName: String(row.displayNumber || row.invoiceNumber) };
    await tx.insert(auditLogs).values({ ...audit, actionType: row.status === 'draft' ? 'invoice_draft_updated' : 'invoice_updated', description: 'Updated invoice fields.', oldValues: { terms: row.terms, dueDate: row.dueDate, notesPublic: row.notesPublic, customerId: row.customerId }, newValues: updates });
    if (commercial && getInvoiceAccountingApprovalState(row) === 'approved') await tx.insert(auditLogs).values({ ...audit, actionType: 'invoice_accounting_approval_revoked', description: 'Accounting approval revoked by invoice edit.', oldValues: { approvedAccountingVersion: row.accountingApprovedVersion }, newValues: { currentAccountingVersion: updated.invoiceVersion, trigger: 'invoice_patch' } });
    stageInvoiceTransition({ organizationId: actor.organizationId, invoiceId: row.id, previous: row, next: updated, origin: 'staff' });
    return updated;
  },
});
