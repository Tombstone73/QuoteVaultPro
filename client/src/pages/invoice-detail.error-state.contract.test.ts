import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@jest/globals";

function readClient(relativePath: string) {
  const fromClient = path.resolve(process.cwd(), relativePath);
  const fromRoot = path.resolve(process.cwd(), "client", relativePath);
  return fs.readFileSync(fs.existsSync(fromClient) ? fromClient : fromRoot, "utf8");
}

test("invoice detail preserves HTTP status and only renders not-found for 404", () => {
  const hook = readClient("src/hooks/useInvoices.ts");
  const page = readClient("src/pages/invoice-detail.tsx");
  expect(hook).toContain("class InvoiceDetailRequestError");
  expect(hook).toContain("new InvoiceDetailRequestError(body?.error || 'Unable to load invoice', res.status)");
  expect(page).toContain("(error as any)?.status === 404");
  expect(page).toContain("Unable to load invoice");
  expect(page).toContain("onClick={() => void refetch()}");
});

test('manual payment uses imported receivable authority and refreshes related receivable views', () => {
  const hook = readClient('src/hooks/useInvoices.ts');
  const page = readClient('src/pages/invoice-detail.tsx');
  expect(page).toContain('importedReceivablePaymentBlockReason(invoice)');
  expect(page).toContain('Recorded payments reduce Printers Hero A/R immediately.');
  expect(page).not.toContain('Payments for imported QuickBooks invoices should be reconciled from QuickBooks');
  for (const query of ['accounts-receivable-report', 'customerFinancialExposure', 'customer-current-statement', '/transactions']) expect(hook).toContain(query);
});
