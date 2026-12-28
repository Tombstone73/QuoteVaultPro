import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@jest/globals';

const read = (relativePath: string) => fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');

test('selected QuickBooks queue sync accepts explicit bounded canonical ids', () => {
  const routes = read('server/routes/quickbooks.routes.ts');
  expect(routes).toContain("/api/integrations/quickbooks/queue/sync-selected");
  expect(routes).toContain("z.array(z.object({ id: z.string().min(1), resourceType: z.enum(['invoice', 'payment']) })).min(1).max(100)");
  expect(routes).toContain('runSelectedQuickBooksSyncForOrg');
  expect(routes).not.toContain('syncWorker.runSelectedQuickBooksSyncForOrg');
});

test('previously staged whole-tender reviews cannot authorize allocation transmission', () => {
  const operations = read('server/operations/quickbooks.ts');
  expect(operations).toContain("fingerprint(['invoice_payment_allocation', selection, invoiceRows, paymentRows])");
  expect(operations).toContain("await prepare(a,reviewed)!==revision)throw new Error('Stale submission')");
});

test('selected sync is tenant-scoped, explicit manual-force, sequential, and idempotent-service backed', () => {
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  expect(worker).toContain('eq(invoices.organizationId, params.organizationId)');
  expect(worker).toContain('eq(payments.organizationId, params.organizationId)');
  expect(worker).toContain('Invoice is no longer pending sync.');
  expect(worker).toContain("syncMode: 'manual_force'");
  expect(read('server/services/quickBooksPaymentEligibility.ts')).toContain('Invoice must sync first.');
  expect(worker).toContain('isAccountingUpdatedBeforeQuickBooksStabilityCutoff');
  expect(worker).toContain("actionType: 'quickbooks_manual_force_sync'");
  expect(worker).toContain('syncSingleInvoiceToQuickBooksForOrganization(params.organizationId, item.id)');
  expect(worker).toContain('syncSinglePaymentToQuickBooksForOrganization(params.organizationId, item.id)');
  expect(worker).toContain('for (const item of unique)');
});

test('historical QuickBooks imports cannot become outbound queue candidates', () => {
  const importer = read('server/quickbooksService.ts');
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');

  expect(importer).toContain("importSource: 'quickbooks'");
  expect(importer).toContain("qbSyncStatus: 'synced'");
  expect(worker).toContain('sql`not (${importedHistoricalInvoiceSql})`');
  expect(worker).toContain("and nullif(trim(coalesce(i.import_source, '')), '') is null");
  expect(worker).toContain('and i.historical_ar_state is null');
  expect(worker).toContain('Imported invoices are not exported to QuickBooks through native sync.');
  expect(worker).toContain("Invoice is no longer pending sync.");
});

test('an Order revision keeps local truth while requiring an explicit accounting resync decision', () => {
  const invoicesService = read('server/invoicesService.ts');
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  const state = read('server/services/quickbooksSyncQueueState.ts');

  expect(invoicesService).toContain('qbSyncStatus: "needs_resync"');
  expect(invoicesService).toContain('modifiedAfterBilling: true');
  expect(worker).toContain("i.qb_sync_status in ('not_synced', 'needs_resync')");
  expect(state).toContain("INVOICE_UNSYNCED_STATUSES = ['not_synced', 'needs_resync']");
});

test('queue list uses canonical ids, supports a single-row sync, and is reachable from the Push settings section', () => {
  const page = read('client/src/pages/settings/quickbooks-sync-queue.tsx');
  const settings = read('client/src/pages/settings/integrations.tsx');
  const app = read('client/src/App.tsx');
  expect(page).toContain('const keyOf');
  expect(page).toContain('Select eligible on this page');
  expect(page).toContain('Queue Selected (');
  expect(page).toContain('Force Sync Selected (');
  expect(page).toContain("item.qbInvoiceId ? 'Reconcile Invoice' : 'Force Sync'");
  expect(settings).toContain('Link as RouterLink } from "react-router-dom"');
  expect(settings).toContain('<RouterLink to="/settings/integrations/quickbooks-sync-queue">Open Sync Queue</RouterLink>');
  expect(settings).toContain('Open Sync Queue');
  expect(settings).toContain('Review pending invoices and payments, then sync individually or in selected batches.');
  expect(settings).toContain('Runs one bounded background queue batch.');
  expect(app).toContain('import QuickBooksSyncQueuePage from "@/pages/settings/quickbooks-sync-queue"');
  expect(app).toContain('<Route path="integrations/quickbooks-sync-queue" element={<QuickBooksSyncQueuePage />} />');
});

test('local discovery includes unsynced native invoices and keeps it independent of OAuth availability', () => {
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  const state = read('server/services/quickbooksSyncQueueState.ts');
  const invoicesService = read('server/invoicesService.ts');

  expect(state).toContain("INVOICE_UNSYNCED_STATUSES = ['not_synced', 'needs_resync']");
  expect(worker).toContain("i.qb_sync_status in ('not_synced', 'needs_resync')");
  expect(worker).toContain("deferred org=${organizationId} not-connected; retained local queue work");
  expect(invoicesService).toContain("qbSyncStatus: 'not_synced' as any");
});

test('enqueue selected is bounded, tenant scoped, idempotent, and makes no Intuit call', () => {
  const routes = read('server/routes/quickbooks.routes.ts');
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');

  expect(routes).toContain('/api/integrations/quickbooks/queue/enqueue-selected');
  expect(routes).toContain('enqueueSelectedQuickBooksSyncForOrg');
  expect(worker).toContain('Convert locally discoverable accounting work into the derived outbox');
  expect(worker).toContain("qbSyncStatus: 'pending'");
  expect(worker).toContain("syncStatus: 'pending'");
  expect(worker).toContain('QuickBooks authorization requires reconnection. The local queue item was retained.');
});

test('console supports state views and server-side searchable, sorted, filtered pagination', () => {
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  const state = read('server/services/quickbooksSyncQueueState.ts');
  const page = read('client/src/pages/settings/quickbooks-sync-queue.tsx');
  const routes = read('server/routes/quickbooks.routes.ts');

  expect(state).toContain("type QuickBooksSyncQueueView = 'all' | QuickBooksSyncQueueState");
  expect(worker).toContain('customer_name ilike ${searchPattern}');
  expect(worker).toContain('from accounting_work where ${where}');
  expect(worker).toContain('order by ${sortColumn} ${sortDirection}, accounting_updated_at desc, resource_type asc, id asc');
  expect(worker).toContain('limit ${pageSize} offset ${offset}');
  expect(worker).toContain('totalCount');
  expect(worker).toContain('totalPages');
  expect(page).toContain('Eligible / Unsynced');
  expect(page).toContain('QuickBooks Sync Console');
  expect(page).toContain('queue/enqueue-selected');
  expect(page).toContain('Unable to load local accounting work.');
  expect(page).toContain("renderPagination('top')");
  expect(page).toContain("renderPagination('bottom')");
  expect(page).toContain('QUICKBOOKS_SYNC_PAGE_SIZES');
  expect(page).toContain('sortBy');
  expect(page).toContain('eligibilityFilter');
  expect(page).toContain('selectedCount');
  expect(routes).toContain("sortBy: String(req.query.sortBy || 'updatedAt')");
  expect(routes).toContain('listQuickBooksSyncQueueItemsForOrg');
  expect(routes).not.toContain('syncWorker.listQuickBooksSyncQueueItemsForOrg');
});

test('the selected tab is the sole canonical state predicate and queue discovery stays read-only', () => {
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  const routes = read('server/routes/quickbooks.routes.ts');
  const listFilters = read('server/services/quickbooksSyncQueueList.ts');
  const listFunction = worker
    .slice(worker.indexOf('export async function listQuickBooksSyncQueueItemsForOrg'))
    .split('\nexport async function runSelectedQuickBooksSyncForOrg')[0];

  expect(worker).toContain('const effectiveState = view;');
  expect(worker).toContain('queue_state = ${effectiveState}');
  expect(worker).toContain("when i.qb_sync_status = 'pending' then 'queued'");
  expect(worker).toContain("when p.sync_status = 'pending'");
  expect(routes).not.toContain("state: String(req.query.state || 'all')");
  expect(listFilters).not.toContain('state?: QuickBooksSyncQueueView');
  expect(listFunction).not.toContain('db.update(');
  expect(listFunction).not.toContain('db.insert(');
  expect(listFunction).not.toContain('syncSingle');
});

test('Force Sync invoice export rebuilds current snapshot lines with provider precision and keeps retry idempotency', () => {
  const service = read('server/quickbooksService.ts');
  const pricing = read('server/lib/downstreamEffectivePricing.ts');

  expect(service).toContain('specsJson: invoiceLineItems.specsJson');
  expect(service).toContain('buildQuickBooksInvoiceLinePayloadsWithDiagnostics(getBillableBundleRoots(lineItems as any[]))');
  expect(service).toContain("console.info('[QuickBooks] Invoice pre-send payload'");
  expect(pricing).toContain("'override_total_after_margin'");
  expect(pricing).toContain('quickBooksUnitPriceForTotalOverride');
  expect(pricing).toContain('authoritativeTotalMismatch');
  expect(service).toContain('const existingId = (invoice.qbInvoiceId || invoice.externalAccountingId)');
  expect(service).toContain("SELECT Id, DocNumber, CustomerRef FROM Invoice WHERE DocNumber");
  expect(service).toContain('AND CustomerRef =');
  expect(service).toContain('assertQuickBooksInvoiceIdentity({');
  expect(service).toContain('buildQuickBooksInvoiceProjection({');
  expect(service).toContain('assertQuickBooksInvoiceEconomicParity({');
});

test('legacy bulk push delegates to the approved canonical invoice sync instead of emitting its own incomplete payload', () => {
  const service = read('server/quickbooksService.ts');
  const bulkPush = service.slice(service.indexOf('export async function processPushInvoices'));

  expect(bulkPush).toContain('getInvoiceQuickBooksApprovalEligibility(invoice as any)');
  expect(bulkPush).toContain('syncSingleInvoiceToQuickBooksForOrganization(orgId, invoice.id)');
  expect(bulkPush).not.toContain('Line: [], // Would need line items from invoice_line_items table');
});

test('Force Sync payment export records only a safe reference diagnostic and retains its existing duplicate recovery path', () => {
  const service = read('server/quickbooksService.ts');

  expect(service).toContain("console.info('[QuickBooks] Payment pre-send payload'");
  expect(service).toContain("paymentReferenceShape: reference.startsWith('PMT-') ? 'PMT-*' : 'other'");
  expect(service).toContain("SELECT * FROM Payment WHERE PaymentRefNum");
});

test('payment discovery remains tenant-scoped and shows invoice-blocked work as unsynced instead of hiding or queueing it', () => {
  const worker = read('server/services/quickbooksSyncQueueWorker.ts');
  const listFunction = worker
    .slice(worker.indexOf('export async function listQuickBooksSyncQueueItemsForOrg'))
    .split('\nexport async function runSelectedQuickBooksSyncForOrg')[0];
  const paymentWhere = listFunction.slice(
    listFunction.indexOf('where p.organization_id'),
    listFunction.indexOf('    ), accounting_work'),
  );

  expect(worker).toContain('const paymentQueuePrerequisites = sql`');
  expect(worker).toContain("and(eq(payments.syncStatus, 'pending'), sql`not (${paymentQueuePrerequisites})`)");
  expect(worker).toContain("const paymentQueued = and(isNull(payments.externalAccountingId), eq(payments.syncStatus, 'pending'), paymentQueuePrerequisites)");
  expect(listFunction).toContain("when p.sync_status = 'pending'");
  expect(listFunction).toContain("and coalesce(i.qb_invoice_id, '') <> ''");
  expect(listFunction).toContain("('Payment ' || coalesce(nullif(p.quickbooks_payment_reference, ''), left(p.id::text, 8))");
  expect(listFunction).toContain('p.organization_id = ${params.organizationId}');
  expect(paymentWhere).not.toContain('i.accounting_approved_at');
  expect(listFunction).not.toContain('db.update(');
  expect(listFunction).not.toContain('syncSingle');
});
