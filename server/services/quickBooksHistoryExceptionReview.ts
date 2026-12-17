import { and, eq, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, customerContactLinks, customers, externalIdentityMappings, invoices, orders } from '@shared/schema';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { qbAdmin } from '../operations/quickbooks';
import { fingerprint } from '../operations/readEvidence';
import { getActiveConnection, importClosedQuickBooksHistory, isVoidedQuickBooksInvoice, readQuickBooksHistorySource } from '../quickbooksService';
import { CustomerIdentityConflictError, recordReviewedQuickBooksHistoryCustomer, resolveQuickBooksInvoiceCustomers } from './customerCanonicalIdentityService';
import { historyIdentityKey, historyInvoiceIdentity, readHistoryInvoiceLinks, verifiesHistoryInvoiceLink } from './quickBooksHistoryIdentity';
import { withOperationalEventScope } from './operationalDependencyEvents';

export const historyExceptionReviewInput = z.object({
  customerId: z.string().uuid(),
  invoiceId: z.string().uuid().optional(),
  reason: z.string().trim().min(8).max(500),
  revision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

const closedSource = z.object({
  Id: z.string(), DocNumber: z.string().trim().min(1), TxnDate: z.string(),
  TotalAmt: z.number().nonnegative(), Balance: z.literal(0),
  CurrencyRef: z.object({ value: z.literal('USD') }).optional(),
  CustomerRef: z.object({ value: z.string().regex(/^\d+$/), name: z.string().optional() }),
  TxnTaxDetail: z.object({ TotalTax: z.number().nonnegative().optional() }).optional(),
});
type Selection = z.infer<typeof historyExceptionReviewInput>;
type Receipt = { invoiceId: string; outcome: 'imported' | 'reconciled' | 'already_linked'; netArCents: 0 };
const conflict = (message: string) => new StaffOperationError(409, message);

async function exceptionTarget(organizationId: string, runId: string, sourceId: string, store: typeof db | StaffOperationTransaction) {
  const { rows: [row] } = await store.execute<{
    company_id: string; environment: string; cutoff: Date; source_digest: string; duplicate_number: boolean;
  }>(sql`
    SELECT r.company_id,r.environment,r.cutoff,i.source_digest,EXISTS (
      SELECT 1 FROM quickbooks_history_items other WHERE other.run_id=i.run_id
        AND other.number_key=i.number_key AND other.source_id<>i.source_id
    ) AS duplicate_number
    FROM quickbooks_history_runs r JOIN quickbooks_history_items i ON i.run_id=r.id
    WHERE r.organization_id=${organizationId} AND r.id=${runId} AND r.phase='complete'
      AND i.outcome='exception' AND i.source_id=${sourceId}
  `);
  if (!row) throw new StaffOperationError(404, 'Exception not found in this completed history run.');
  const connection = await getActiveConnection(organizationId, store);
  const environment = process.env.QUICKBOOKS_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  if (row.environment !== environment || row.company_id !== connection?.companyId) throw conflict('Reconnect the original QuickBooks company.');
  return row;
}

export async function reviewClosedHistoryException(
  actor: StaffOperationActor, runId: string, sourceId: string, selection: Selection,
  read = readQuickBooksHistorySource,
) {
  if (!await qbAdmin.available(actor)) throw new StaffOperationError(403, 'QuickBooks administration permission required.');
  const { organizationId } = actor;
  const target = await exceptionTarget(organizationId, runId, sourceId, db);
  const companyId = target.company_id;
  const response = await read(organizationId, companyId, { ids: [sourceId], cutoff: new Date(target.cutoff) });
  const [source] = response.invoices;
  const parsed = closedSource.safeParse(source);
  if (response.invoices.length !== 1 || !parsed.success || parsed.data.Id !== sourceId
    || isVoidedQuickBooksInvoice(source) || fingerprint(source, 4_000_000) !== target.source_digest) {
    throw conflict('This closed invoice changed after the run. Review the current QuickBooks evidence first.');
  }
  const { CustomerRef, TotalAmt, TxnDate, DocNumber, TxnTaxDetail } = parsed.data;
  const tax = TxnTaxDetail?.TotalTax ?? 0;
  if (tax > TotalAmt || [tax, TotalAmt].some(amount => Math.abs(Math.round(amount * 100) - amount * 100) > 0.00001)) {
    throw conflict('The source invoice amounts need review.');
  }

  return withOperationalEventScope(() => db.transaction(async tx => {
    if (!await qbAdmin.available(actor, tx)) throw new StaffOperationError(403, 'QuickBooks administration permission required.');
    const current = await exceptionTarget(organizationId, runId, sourceId, tx);
    if (current.company_id !== companyId || current.source_digest !== target.source_digest) throw conflict('The source review changed. Reload and review it again.');
    if (selection.revision) await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${organizationId + ':qb-history:' + companyId + ':' + CustomerRef.value},0))`);

    const customerQuery = tx.select().from(customers).where(and(eq(customers.organizationId, organizationId), eq(customers.id, selection.customerId)));
    const [customer] = await (selection.revision ? customerQuery.for('update') : customerQuery);
    if (!customer?.isActive || customer.status !== 'active' || customer.mergedIntoCustomerId) {
      throw conflict('Choose an active customer in this organization.');
    }
    const existingQuery = tx.select().from(invoices).where(and(eq(invoices.organizationId, organizationId), or(
      eq(invoices.qbInvoiceId, sourceId), eq(invoices.externalAccountingId, sourceId),
      selection.invoiceId ? eq(invoices.id, selection.invoiceId) : undefined,
    ))).orderBy(invoices.id);
    const existing = await (selection.revision ? existingQuery.for('update') : existingQuery);
    const reviewed = (await readHistoryInvoiceLinks(organizationId, companyId, [sourceId], tx)).get(sourceId);
    if (reviewed) {
      const id = reviewed.invoice?.id;
      if (!id || (selection.invoiceId && selection.invoiceId !== id) || existing.some(invoice => invoice.id !== id)
        || !verifiesHistoryInvoiceLink(reviewed, source, companyId, [customer.id])) {
        throw conflict('An existing review conflicts with this selection.');
      }
      const receipt: Receipt = { invoiceId: id, outcome: 'already_linked', netArCents: 0 };
      return { receipt };
    }
    const invoice = selection.invoiceId ? existing.find(row => row.id === selection.invoiceId) : undefined;
    if ((selection.invoiceId && !invoice) || existing.some(row => row.id !== invoice?.id)) {
      throw conflict('A PH invoice already claims this source. Select that exact invoice for reconciliation.');
    }

    const match = (await resolveQuickBooksInvoiceCustomers({
      organizationId, companyId, sourceCustomerIds: [CustomerRef.value], tx, lock: false,
    })).get(CustomerRef.value);
    if (match && ('id' in match ? match.id !== customer.id : match.reason !== 'Match this QuickBooks customer to PH before importing.')) {
      throw conflict('QuickBooks already has a different or conflicting PH customer match.');
    }

    let attachCustomer = false;
    if (invoice) {
      const priorCompany = invoice.historicalArApprovalEvidence?.sourceCompanyId;
      const priorSourceId = invoice.historicalArApprovalEvidence?.sourceInvoiceId;
      const priorSourceCustomer = invoice.historicalArApprovalEvidence?.sourceCustomerId;
      if (invoice.status !== 'paid' || Number(invoice.balanceDue) !== 0 || invoice.currency !== 'USD'
        || Number(invoice.total) !== TotalAmt || Number(invoice.tax) !== tax || invoice.issueDate?.toISOString().slice(0, 10) !== TxnDate
        || (invoice.qbDocNumber || invoice.displayNumber) !== DocNumber
        || !invoice.qbInvoiceId || invoice.qbInvoiceId !== invoice.externalAccountingId
        || (priorCompany != null && priorCompany !== companyId)
        || (priorSourceId != null && priorSourceId !== invoice.qbInvoiceId)
        || (priorSourceCustomer != null && priorSourceCustomer !== CustomerRef.value)) {
        throw conflict('The existing invoice number, date, owner evidence or settled amounts differ from QuickBooks.');
      }
      if (invoice.customerId && invoice.customerId !== customer.id) throw conflict('The existing invoice belongs to another customer.');
      if (invoice.orderId) {
        const orderQuery = tx.select({ customerId: orders.customerId, contactId: orders.contactId }).from(orders)
          .where(and(eq(orders.organizationId, organizationId), eq(orders.id, invoice.orderId)));
        const [order] = await (selection.revision ? orderQuery.for('share') : orderQuery);
        if (!order || (order.customerId && order.customerId !== customer.id)
          || (!invoice.customerId && order.contactId !== invoice.contactId)) {
          throw conflict('The existing order has a different customer or contact.');
        }
      }
      if (!invoice.customerId) {
        if (invoice.qbInvoiceId !== sourceId || !invoice.contactId || customer.customerType !== 'individual') {
          throw conflict('Only the original paid invoice for the linked individual contact can be assigned here.');
        }
        const [relationship] = await tx.select({ id: customerContactLinks.id }).from(customerContactLinks).where(and(
          eq(customerContactLinks.organizationId, organizationId), eq(customerContactLinks.customerId, customer.id),
          eq(customerContactLinks.contactId, invoice.contactId), eq(customerContactLinks.status, 'active'),
        )).for('share');
        if (!relationship) throw conflict('Link the invoice’s existing contact to their individual Customer record first.');
        attachCustomer = true;
      }
    }
    const details = {
      companyId, sourceId, sourceNumber: DocNumber, sourceCustomerId: CustomerRef.value, sourceCustomer: CustomerRef.name ?? null,
      customerId: customer.id, customerName: customer.companyName, activeQuickBooksId: customer.externalAccountingId,
      existingInvoiceId: invoice?.id ?? null, originalQuickBooksId: invoice?.qbInvoiceId ?? null,
      issueDate: TxnDate, sourceDueDate: source.DueDate ?? null, existingDueDate: invoice?.dueDate ?? null,
      total: TotalAmt, tax, balanceDue: 0, netArCents: 0, attachCustomer, reason: selection.reason,
      action: invoice ? 'Reconcile existing paid invoice' : 'Import closed invoice',
    };
    const revision = fingerprint([organizationId, actor.userId, runId, target.source_digest, details, customer.updatedAt, invoice?.updatedAt, invoice?.invoiceVersion]);
    if (!selection.revision) return { details, revision };
    if (selection.revision !== revision) throw conflict('The review changed. Review the current record before applying it.');

    try {
      await recordReviewedQuickBooksHistoryCustomer({ organizationId, companyId, sourceCustomerId: CustomerRef.value,
        sourceName: CustomerRef.name ?? '', target: customer, actorId: actor.userId, runId, sourceInvoiceId: sourceId, reason: selection.reason }, tx);
    } catch (error) {
      if (error instanceof CustomerIdentityConflictError) throw conflict(error.message);
      throw error;
    }
    if (attachCustomer && invoice) {
      await tx.update(invoices).set({ customerId: customer.id, contactId: null, updatedAt: new Date() })
        .where(and(eq(invoices.organizationId, organizationId), eq(invoices.id, invoice.id)));
    }
    let saved = invoice;
    if (!saved) {
      const [result] = await importClosedQuickBooksHistory(organizationId, actor.userId, { companyId, invoices: [source] }, tx,
        new Set(current.duplicate_number ? [sourceId] : []));
      if (result?.action !== 'historical' || result.customer !== customer.id) {
        throw conflict(result?.warnings[0] ?? 'The canonical importer declined this invoice.');
      }
      [saved] = await tx.select().from(invoices).where(and(eq(invoices.organizationId, organizationId), eq(invoices.qbInvoiceId, sourceId)));
      if (!saved) throw new Error('The importer did not save the reviewed invoice.');
    }
    const outcome = invoice ? 'reconciled' : 'imported';
    const metadata = { runId, sourceInvoiceId: sourceId, sourceCompanyId: companyId, sourceCustomerId: CustomerRef.value,
      issueDate: TxnDate, documentNumber: DocNumber, originalQuickBooksId: saved.qbInvoiceId, originalExternalId: saved.externalAccountingId,
      outcome, reason: selection.reason, actorId: actor.userId };
    await tx.insert(externalIdentityMappings).values({
      organizationId, entityType: 'invoice', entityId: saved.id, sourceSystem: 'quickbooks',
      sourceEntityType: historyInvoiceIdentity, sourceRecordId: historyIdentityKey(companyId, sourceId), sourceDisplayName: DocNumber,
      metadataJson: metadata,
    });
    await tx.insert(auditLogs).values({
      organizationId, userId: actor.userId, actionType: 'quickbooks_closed_history_reviewed', entityType: 'invoice', entityId: saved.id,
      description: details.action, oldValues: { customerId: invoice?.customerId ?? null, contactId: invoice?.contactId ?? null,
        qbInvoiceId: invoice?.qbInvoiceId ?? null },
      newValues: { ...metadata, customerId: customer.id, activeQuickBooksId: customer.externalAccountingId,
        sourceDueDate: details.sourceDueDate, retainedDueDate: details.existingDueDate, total: TotalAmt, netArCents: 0 },
    });
    const receipt: Receipt = { invoiceId: saved.id, outcome, netArCents: 0 };
    return { receipt };
  }, { isolationLevel: 'serializable' }), { origin: 'staff' });
}
