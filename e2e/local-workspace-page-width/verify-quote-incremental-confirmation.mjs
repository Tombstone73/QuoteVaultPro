import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4258';
const quoteId = 'qa-incremental-quote';
const quotePath = '/quotes/' + quoteId + '/edit';
const detailPath = '/api/quotes/' + quoteId;
const linesPath = detailPath + '/line-items';
const date = '2026-11-25T12:00:00.000Z';
const customer = { id: 'qa-buyer', companyName: 'Synthetic Buyer', contacts: [] };
const product = { id: 'qa-product', name: 'Synthetic vinyl', productType: 'wide_roll', optionsJson: [], isActive: true };
const existing = {
  id: 'qa-line', productId: product.id, productName: 'Installed banner', productType: 'wide_roll', width: '24', height: '36',
  quantity: 1, status: 'active', description: 'Original description', linePrice: '25.00', specsJson: {}, updatedAt: date,
};
let quote = {
  id: quoteId, quoteNumber: 'QA-INCREMENTAL-1', revision: 7, label: 'Original job', status: 'draft',
  customerId: customer.id, customerName: customer.companyName, shippingMethod: 'pickup',
  subtotal: '25.00', totalPrice: '25.00', taxRate: '0', createdAt: date, updatedAt: date, lineItems: [existing],
};
const fixture = await startFixture(origin, '/e2e/local-workspace-tabs/app-fixture.tsx', [quotePath]);
const writes = [];
let uploadStarts = 0;
let holdReadback = false;
let readbackPending = false;
let release;
const readback = new Promise(resolve => { release = resolve; });
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, serviceWorkers: 'block' });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const method = route.request().method();
    if (url.pathname === detailPath && method === 'GET') {
      if (holdReadback) {
        holdReadback = false;
        readbackPending = true;
        await readback;
      }
      return route.fulfill({ json: quote });
    }
    if (url.pathname === '/api/products') return route.fulfill({ json: [product] });
    if (url.pathname === '/api/customers/' + customer.id) return route.fulfill({ json: customer });
    if (method === 'GET' && url.pathname.endsWith('/files')) return route.fulfill({ json: [] });
    if (url.pathname === linesPath + '/' + existing.id && method === 'PATCH') {
      const changes = route.request().postDataJSON();
      writes.push({ kind: 'line', changes });
      quote = {
        ...quote, revision: quote.revision + 1,
        lineItems: [{ ...quote.lineItems[0], ...changes, updatedAt: '2026-11-25T12:01:00.000Z' }, ...quote.lineItems.slice(1)],
      };
      const receipt = { ...quote.lineItems[0], quoteRevision: quote.revision };
      holdReadback = quote.revision === 8;
      if (quote.revision === 10) {
        quote = { ...quote, revision: 11, lineItems: [{ ...quote.lineItems[0], description: 'Another session' }, ...quote.lineItems.slice(1)] };
      }
      return route.fulfill({ json: receipt });
    }
    if (url.pathname === linesPath && method === 'POST') {
      const changes = route.request().postDataJSON();
      writes.push({ kind: 'stage', changes, key: route.request().headers()['idempotency-key'] });
      const line = { ...changes, id: 'qa-staged-line', productName: product.name, status: 'active', linePrice: '10.00', updatedAt: date };
      quote = { ...quote, revision: quote.revision + 1, lineItems: [...quote.lineItems, line] };
      return route.fulfill({ json: { ...line, quoteRevision: quote.revision } });
    }
    if (url.pathname === '/api/uploads/init') {
      uploadStarts++;
      // Verify staging reaches upload initiation, then stop before any file bytes.
      return route.fulfill({ status: 422, json: { error: 'Synthetic upload intentionally stopped before transfer' } });
    }
    if (url.pathname === detailPath + '/editor-save' && method === 'PATCH') {
      writes.push({ kind: 'quote', changes: route.request().postDataJSON() });
      return route.fulfill({ status: 409, json: { message: 'The quote changed. Reload before saving.' } });
    }
    return route.continue();
  });

  await page.goto(origin + quotePath, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const active = page.locator('[data-workspace-active="true"][role="tabpanel"]');
  const line = active.locator('[data-line-key="qa-line"]');
  const description = line.getByPlaceholder('Add customer-facing description...');
  await line.getByRole('button', { name: 'Expand line item' }).click({ timeout: 60000 });
  await description.fill('Submitted line note');
  await line.getByRole('button', { name: 'Save Item', exact: true }).click();
  await expect.poll(() => readbackPending).toBe(true);
  expect(writes[0]).toMatchObject({ kind: 'line', changes: { description: 'Submitted line note' } });
  await description.fill('Newer line note');
  release();
  await expect(page.getByText('Line item saved', { exact: true })).toBeVisible();
  await expect(description).toHaveValue('Newer line note');

  await active.getByRole('combobox', { name: 'Add Product' }).click();
  await active.getByText(product.name, { exact: true }).last().click();
  const added = active.locator('[data-line-key]:not([data-line-key="qa-line"])');
  await expect(added.getByRole('button', { name: 'Upload Artwork', exact: true })).toBeVisible();
  await added.getByTestId('line-item-artwork-dropzone').locator('input[type="file"]').setInputFiles({
    name: 'synthetic.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 synthetic fixture'),
  });
  await expect.poll(() => uploadStarts).toBe(1);
  expect(writes[1]).toMatchObject({ kind: 'stage', changes: { productId: product.id }, key: expect.any(String) });

  if (!(await description.isVisible())) await line.getByRole('button', { name: 'Expand line item' }).click();
  await description.fill('Keep after conflict');
  await line.getByRole('button', { name: 'Save Item', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'The saved Quote revision could not be confirmed. Reload before saving the remaining changes.' })).toBeVisible();
  await expect(description).toHaveValue('Keep after conflict');
  await active.getByLabel('Quote controls').getByRole('button', { name: 'Save Changes', exact: true }).click();
  await expect.poll(() => writes.length).toBe(4);
  expect(writes.map(write => write.kind)).toEqual(['line', 'stage', 'line', 'quote']);
  expect(writes[3].changes).toMatchObject({ expectedRevision: 9, lines: { create: [] } });
  console.log('PASS incremental Quote revision: delayed line confirmation, artwork staging, retained draft and rejected concurrent revision');
} finally {
  release();
  await browser?.close();
  await fixture.close();
}
