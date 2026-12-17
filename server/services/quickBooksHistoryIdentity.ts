import { and, eq, inArray } from 'drizzle-orm';
import { externalIdentityMappings, invoices } from '@shared/schema';
import { db } from '../db';
import type { StaffOperationTransaction } from '../operations';

export const historyCustomerIdentity = 'historical_customer';
export const historyInvoiceIdentity = 'historical_invoice';

export function historyIdentityKey(companyId: string, sourceId: string) {
  return companyId + ':' + sourceId;
}

export type HistoryInvoiceLink = {
  key: string;
  metadata: unknown;
  invoice: typeof invoices.$inferSelect | null;
};

export async function readHistoryInvoiceLinks(
  organizationId: string, companyId: string, sourceIds: string[],
  store: typeof db | StaffOperationTransaction = db,
): Promise<Map<string, HistoryInvoiceLink>> {
  if (!sourceIds.length) return new Map();
  const rows = await store.select({ key: externalIdentityMappings.sourceRecordId, metadata: externalIdentityMappings.metadataJson,
    invoice: invoices }).from(externalIdentityMappings).leftJoin(invoices, and(
    eq(invoices.organizationId, organizationId), eq(invoices.id, externalIdentityMappings.entityId),
  )).where(and(eq(externalIdentityMappings.organizationId, organizationId),
    eq(externalIdentityMappings.entityType, 'invoice'), eq(externalIdentityMappings.sourceSystem, 'quickbooks'),
    eq(externalIdentityMappings.sourceEntityType, historyInvoiceIdentity),
    inArray(externalIdentityMappings.sourceRecordId, sourceIds.map(id => historyIdentityKey(companyId, id)))));
  return new Map(rows.map(row => [row.key.slice(companyId.length + 1), row] as const));
}

export function verifiesHistoryInvoiceLink(
  link: HistoryInvoiceLink, source: Record<string, any>, companyId: string, customerIds: string[],
) {
  const { invoice } = link;
  const m = link.metadata as Record<string, unknown> | null;
  return Boolean(invoice && m && customerIds.includes(invoice.customerId ?? '') && invoice.status === 'paid'
    && Number(invoice.balanceDue) === 0 && source.Balance != null && Number(source.Balance) === 0
    && invoice.currency === (source.CurrencyRef?.value ?? 'USD')
    && Number(invoice.total) === Number(source.TotalAmt) && Number(invoice.tax) === Number(source.TxnTaxDetail?.TotalTax ?? 0)
    && m.sourceCompanyId === companyId && m.sourceCustomerId === source.CustomerRef?.value && m.sourceInvoiceId === source.Id
    && m.documentNumber === source.DocNumber && m.issueDate === source.TxnDate
    && m.originalQuickBooksId === invoice.qbInvoiceId && m.originalExternalId === invoice.externalAccountingId
    && invoice.issueDate?.toISOString().slice(0, 10) === source.TxnDate
    && (invoice.historicalArApprovalEvidence?.sourceCompanyId == null || invoice.historicalArApprovalEvidence.sourceCompanyId === companyId));
}
