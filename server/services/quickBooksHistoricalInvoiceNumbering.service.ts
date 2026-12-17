import { createHash } from 'node:crypto';
import { and, eq, ne, or, sql } from 'drizzle-orm';
import { invoices, orders, quotes } from '@shared/schema';
import {
  findHistoricalQuickBooksNumberConflicts,
  type HistoricalQuickBooksInvoiceNumber,
  type HistoricalQuickBooksNumberConflict,
  type HistoricalQuickBooksNumberRecord,
} from '@shared/quickBooksHistoricalNumbering';
import { db } from '../db';

type DbExecutor = typeof db | any;

type HistoricalNumberQuery = {
  organizationId: string;
  identity: HistoricalQuickBooksInvoiceNumber;
  excludeInvoiceId?: string;
  executor?: DbExecutor;
};

async function readNumberCandidates(input: HistoricalNumberQuery) {
  const executor = input.executor ?? db;
  const numeric = input.identity.numberCore;
  const invoiceConditions = [
    sql`lower(btrim(${invoices.displayNumber})) = lower(${input.identity.displayNumber})`,
    sql`lower(btrim(${invoices.qbDocNumber})) = lower(${input.identity.sourceDocNumber})`,
  ];
  const orderConditions = [sql`lower(btrim(${orders.displayNumber})) = lower(${input.identity.displayNumber})`];
  const quoteConditions = [sql`lower(btrim(${quotes.displayNumber})) = lower(${input.identity.displayNumber})`];

  if (numeric != null) {
    invoiceConditions.push(eq(invoices.numberCore, numeric), eq(invoices.jobNumber, numeric), eq(invoices.invoiceNumber, numeric));
    orderConditions.push(eq(orders.numberCore, numeric), eq(orders.jobNumber, numeric));
    quoteConditions.push(eq(quotes.numberCore, numeric), eq(quotes.jobNumber, numeric));
  }

  const invoiceWhere = [eq(invoices.organizationId, input.organizationId), or(...invoiceConditions)];
  if (input.excludeInvoiceId) invoiceWhere.push(ne(invoices.id, input.excludeInvoiceId));

  const [invoiceRows, orderRows, quoteRows] = await Promise.all([
    executor.select({
      id: invoices.id,
      qbDocNumber: invoices.qbDocNumber,
      displayNumber: invoices.displayNumber,
      numberCore: invoices.numberCore,
      jobNumber: invoices.jobNumber,
      invoiceNumber: invoices.invoiceNumber,
      qbInvoiceId: invoices.qbInvoiceId,
      externalAccountingId: invoices.externalAccountingId,
      historicalArState: invoices.historicalArState,
      evidence: invoices.historicalArApprovalEvidence,
    }).from(invoices).where(and(...invoiceWhere)),
    executor.select({
      id: orders.id,
      displayNumber: orders.displayNumber,
      numberCore: orders.numberCore,
      jobNumber: orders.jobNumber,
    }).from(orders).where(and(eq(orders.organizationId, input.organizationId), or(...orderConditions))),
    executor.select({
      id: quotes.id,
      displayNumber: quotes.displayNumber,
      numberCore: quotes.numberCore,
      jobNumber: quotes.jobNumber,
    }).from(quotes).where(and(eq(quotes.organizationId, input.organizationId), or(...quoteConditions))),
  ]);

  const records: HistoricalQuickBooksNumberRecord[] = [
    ...invoiceRows.map((row: any) => ({ entity: 'invoice' as const, ...row })),
    ...orderRows.map((row: any) => ({ entity: 'order' as const, ...row })),
    ...quoteRows.map((row: any) => ({ entity: 'quote' as const, ...row })),
  ];
  return { records, invoiceRows };
}

export async function findHistoricalQuickBooksInvoiceNumberConflicts(input: HistoricalNumberQuery): Promise<HistoricalQuickBooksNumberConflict[]> {
  const { records } = await readNumberCandidates(input);
  return findHistoricalQuickBooksNumberConflicts(input.identity, records);
}

export async function numberClosedQuickBooksImport(input: HistoricalNumberQuery & {
  companyId: string;
  sourceInvoiceId: string;
  repeatedInSource: boolean;
}): Promise<HistoricalQuickBooksInvoiceNumber | null> {
  const { identity, companyId, sourceInvoiceId } = input;
  if (identity.numberCore != null) {
    const { records, invoiceRows } = await readNumberCandidates(input);
    const historicalPeers = new Set<string>(invoiceRows.filter((row: {
      qbInvoiceId: string | null; externalAccountingId: string | null; historicalArState: string | null;
      qbDocNumber: string | null; evidence: Record<string, unknown> | null;
    }) => row.historicalArState === 'historical_closed' && row.qbInvoiceId
      && row.qbInvoiceId !== sourceInvoiceId && row.qbInvoiceId === row.externalAccountingId
      && row.qbDocNumber?.trim() === identity.sourceDocNumber
      && row.evidence?.sourceCompanyId === companyId && row.evidence?.sourceInvoiceId === row.qbInvoiceId)
      .map((row: { id: string }) => row.id));
    const conflicts = findHistoricalQuickBooksNumberConflicts(identity, records);
    if (conflicts.some(conflict => conflict.entity !== 'invoice' || !historicalPeers.has(conflict.id))) return null;
    if (!input.repeatedInSource && !historicalPeers.size) return identity;
  }

  // The source reference belongs in qbDocNumber. A PH number keyed to the
  // realm and invoice is stable across selections, batches, and retries.
  const digest = createHash('sha256').update(JSON.stringify([companyId, sourceInvoiceId])).digest('hex').slice(0, 16);
  const displayNumber = `QB-${sourceInvoiceId.slice(0, 32)}-${digest}`;
  const assigned = { ...identity, displayNumber, numberCore: null, invoiceNumber: 0 };
  const conflicts = await findHistoricalQuickBooksInvoiceNumberConflicts({
    ...input, identity: { ...assigned, sourceDocNumber: displayNumber },
  });
  return conflicts.length ? null : assigned;
}
