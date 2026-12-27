import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4257';
const quoteId = 'qa-save-quote';
const quotePath = '/quotes/' + quoteId + '/edit';
const detailPath = '/api/quotes/' + quoteId;
const savePath = detailPath + '/editor-save';
const date = '2026-11-25T12:00:00.000Z';
const customer = { id: 'qa-buyer', companyName: 'Synthetic Buyer', contacts: [] };
let quote = {
  id: quoteId, quoteNumber: 'QA-SAVE-1', displayNumber: 'QA-SAVE-1', revision: 7, label: 'Original job',
  status: 'draft', customerId: customer.id, customerName: customer.companyName, shippingMethod: 'pickup',
  subtotal: '25.00', totalPrice: '25.00', taxRate: '0', taxAmount: '0',
  createdAt: date, updatedAt: date, lineItems: [{
    id: 'qa-line', productId: 'qa-product', productName: 'Synthetic banner', width: '24', height: '36',
    quantity: 1, status: 'active', linePrice: '25.00', specsJson: {},
  }],
};
const fixture = await startFixture(origin, '/e2e/local-workspace-tabs/app-fixture.tsx', [quotePath, '/quotes']);
const submissions = [];
let release;
const firstSave = new Promise(resolve => { release = resolve; });
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === detailPath) return route.fulfill({ json: quote });
    if (url.pathname === '/api/quotes') return route.fulfill({ json: { items: [], total: 0, page: 1, pageSize: 50 } });
    if (url.pathname === '/api/customers/' + customer.id) return route.fulfill({ json: customer });
    if (url.pathname !== savePath) return route.continue();
    expect(route.request().method()).toBe('PATCH');
    const request = route.request().postDataJSON();
    submissions.push(request);
    const attempt = submissions.length;
    if (attempt === 1) await firstSave;
    if (attempt === 2) {
      return route.fulfill({ status: 409, json: { message: 'Synthetic conflict. Reload before saving.' } });
    }
    quote = { ...quote, ...request.header, revision: quote.revision + 1 };
    return route.fulfill({ json: { quote, created: [], changed: true } });
  });

  await page.goto(origin + quotePath, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const active = page.locator('[data-workspace-active="true"][role="tabpanel"]');
  const label = active.getByLabel('Job Label', { exact: true });
  const controls = active.getByLabel('Quote controls');
  const save = controls.getByRole('button', { name: 'Save Changes', exact: true });
  const back = active.getByRole('button', { name: 'Back', exact: true });
  await expect(label).toHaveValue('Original job', { timeout: 60000 });
  await label.fill('Submitted job');
  await save.click();
  await expect.poll(() => submissions.length).toBe(1);
  expect(submissions[0]).toMatchObject({ expectedRevision: 7, header: { label: 'Submitted job' } });
  await expect(controls.getByRole('button', { name: 'Saving…', exact: true })).toBeDisabled();

  await label.fill('Newer job');
  release();
  await expect(save).toBeEnabled();
  await expect(label).toHaveValue('Newer job');
  await back.click();
  await expect(active.getByText('Unsaved Changes', { exact: true })).toBeVisible();
  await active.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(label).toHaveValue('Newer job');

  await save.click();
  await expect.poll(() => submissions.length).toBe(2);
  await expect(save).toBeEnabled();
  await expect(label).toHaveValue('Newer job');
  expect(submissions[1]).toMatchObject({ expectedRevision: 8, header: { label: 'Newer job' } });

  await save.click();
  await expect.poll(() => submissions.length).toBe(3);
  await expect(save).toBeEnabled();
  expect(submissions[2]).toEqual(submissions[1]);
  expect(quote).toMatchObject({ label: 'Newer job', revision: 9 });
  await back.click();
  await expect(page).toHaveURL(origin + '/quotes');
  await expect(page.getByText('Unsaved Changes', { exact: true })).toHaveCount(0);
  console.log('PASS quote editor: delayed save, pending edit retention, dirty navigation guard, 409 retry, revision advance and clean navigation');
} finally {
  release();
  await browser?.close();
  await fixture.close();
}
