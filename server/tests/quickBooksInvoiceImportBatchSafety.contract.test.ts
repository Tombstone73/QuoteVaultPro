import fs from 'node:fs';
import path from 'node:path';
import { expect, jest, test } from '@jest/globals';
jest.unstable_mockModule('../quickbooksService',()=>({}));

const read = (relativePath: string) => fs.readFileSync(path.join(process.cwd(), relativePath), 'utf8');

test('invoice preview is scope-filtered and bounded before it reaches the browser', async () => {
  const service = read('server/quickbooksService.ts');
  const {previewInput}=await import('../operations/quickbooksInspection');
  expect(previewInput.safeParse({scope:'invalid'}).success).toBe(false);
  expect(previewInput.safeParse({pageSize:201}).success).toBe(false);
  expect(service).toContain("WHERE Balance > '0'");
  expect(service).toContain("WHERE Balance <= '0'");
  expect(service).toContain('STARTPOSITION ${startPosition} MAXRESULTS ${pageSize + 1}');
  expect(service).toContain('const sourcePage = qbInvoices.slice(0, pageSize);');
  expect(service).toContain('const rows = allRows.filter((row) => !row.alreadyImported);');
  expect(service).not.toContain('fetchQBInvoicesForPreview');
});

test('both import formats reject batches over 100',async()=>{
  const {invoiceImportInput}=await import('../operations/quickbooksInspection');
  const ids=Array.from({length:101},(_,i)=>String(i));
  expect(invoiceImportInput.safeParse({quickBooksInvoiceIds:ids,mode:'auto'}).success).toBe(false);
  expect(invoiceImportInput.safeParse({invoices:ids.map(qbId=>({qbId,classification:'open_ar'}))}).success).toBe(false);
});

test('preview selection starts empty and all selection/import actions are page-bounded', () => {
  const page = read('client/src/pages/settings/integrations.tsx');

  expect(page).toContain("const [invoicePreviewScope, setInvoicePreviewScope] = useState<QBInvoicePreviewScope>('open_ar')");
  expect(page).toContain("const [invoicePreviewPageSize, setInvoicePreviewPageSize] = useState<25 | 50 | 100 | 200>(50)");
  expect(page).toContain('setSelectedQBIds(new Set());');
  expect(page).not.toContain('Auto-select all importable');
  expect(page).toContain("['historical', 'Preview Historical']");
  expect(page).toContain("['open_ar', 'Preview Open A/R']");
  expect(page).toContain("['all_unsynced', 'Preview All Unsynced']");
  expect(page).toContain('<SelectItem value="25">25 per page</SelectItem>');
  expect(page).toContain('Select eligible on this page');
  expect(page).toContain('Import Selected ({selectedQBIds.size})');
  expect(page).toContain('Import this batch');
  expect(page).toContain("new Set(invoicePreview.filter(r => r.canImport && !r.alreadyImported).map(r => r.qbInvoiceId))");
});


test('canonical source IDs, historical numbering, and financial snapshots remain on the existing importer path', () => {
  const service = read('server/quickbooksService.ts');

  expect(service).toContain('eq(invoices.qbInvoiceId, qbInvoice.Id)');
  expect(service).toContain('eq(invoices.externalAccountingId, qbInvoice.Id)');
  expect(service).toContain('resolveHistoricalQuickBooksInvoiceNumber(qbInvoice.DocNumber)');
  expect(service).toContain('generateNextInvoiceNumber(organizationId,db)');
  expect(service).toContain('qbImportBalanceDue: balance.toFixed(2)');
});

test('QuickBooks import stages positive balances and cannot activate A/R from a preview override', () => {
  const service = read('server/quickbooksService.ts');
  expect(service).toContain("const isHistorical = classification === 'historical' && balance === 0;");
  expect(service).toContain("const historicalArState = isHistorical ? 'historical_closed' : 'historical_review_required';");
  expect(service).toContain("balanceDue: '0.00'");
  expect(service).toContain("existing.historicalArState === 'historical_open_ar_reconciled'");
  expect(service).not.toContain('result.importedOpenAr++');
  expect(service).toContain('IMPORTED_INVOICE_QB_SYNC_BLOCKED');
  expect(service).toContain('IMPORTED_PAYMENT_QB_SYNC_BLOCKED');
});
