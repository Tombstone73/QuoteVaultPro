import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4247';
const orderId = 'qa-line-refresh-order';
const lineId = 'qa-line-refresh-item';
const path = `/orders/${orderId}`;
const patchPath = `/api/order-line-items/${lineId}`;
const initialVersion = '2026-11-25T12:00:00.000Z';
const savedVersion = '2026-11-25T12:00:01.000Z';
const originalNotes = 'Existing production notes';
const revisedNotes = 'Confirmed before the refresh';
const line = {
  id: lineId, orderId, productId: 'qa-flatbed', description: 'Window Display', quantity: 2,
  width: '24', height: '36', unitPrice: '20.00', totalPrice: '40.00',
  status: 'new', workflowState: 'new', createdAt: initialVersion, updatedAt: initialVersion,
  product: { id: 'qa-flatbed', name: 'Fixture Flatbed' },
  specsJson: { lineItemNotes: { descLong: originalNotes } }, attachments: [],
};
const order = {
  id: orderId, orderNumber: 'QA-10001', label: 'Window Display', customerId: 'qa-customer',
  customer: { id: 'qa-customer', companyName: 'Synthetic Print Buyer' },
  status: 'new', state: 'draft', canonicalState: 'new', priority: 'normal', shippingMethod: 'pickup',
  createdAt: initialVersion, updatedAt: initialVersion, subtotal: '40.00', total: '40.00', tax: '0.00', discount: '0.00',
  lineItems: [line], attachments: [], payments: [], invoices: [],
};

const server = await startFixture(origin, undefined, [path]);
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 940 }, serviceWorkers: 'block' });
  const events = [];
  let saved = line;
  let failCompactRead = true;
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === patchPath && request.method() === 'PATCH') {
      const payload = request.postDataJSON();
      events.push({ method: 'PATCH', view: url.searchParams.get('view'), payload });
      saved = { ...line, updatedAt: savedVersion, specsJson: { lineItemNotes: { descLong: payload.productionNotes } } };
      return route.fulfill({ json: { id: lineId, orderId, productId: line.productId, updatedAt: savedVersion } });
    }
    if (url.pathname !== `/api${path}` || request.method() !== 'GET') return route.continue();
    if (url.searchParams.get('view') === 'line-editor') {
      events.push({ method: 'GET', view: 'line-editor' });
      if (failCompactRead) return route.fulfill({ status: 503, json: { message: 'Synthetic readback failure' } });
    }
    return route.fulfill({ json: { ...order, lineItems: [saved] } });
  });
  await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  const expand = page.getByRole('button', { name: 'Expand line item', exact: true });
  await expect(expand).toBeVisible({ timeout: 30_000 });
  await expand.click();
  const notes = page.getByPlaceholder(/Internal production notes/);
  await expect(notes).toHaveValue(originalNotes);
  await notes.fill(revisedNotes);
  await page.getByRole('button', { name: 'Save Item', exact: true }).click();
  const retry = page.getByRole('button', { name: 'Retry refresh', exact: true });
  await expect(retry).toBeVisible();
  await expect(notes).toHaveValue(revisedNotes);
  expect(events).toEqual([
    { method: 'PATCH', view: 'line-editor', payload: { expectedUpdatedAt: initialVersion, productionNotes: revisedNotes } },
    { method: 'GET', view: 'line-editor' },
  ]);
  failCompactRead = false;
  await retry.click();
  await expect(page.getByRole('button', { name: /^(Retry refresh|Refreshing…)$/ })).toHaveCount(0);
  await expect(notes).toHaveValue(revisedNotes);
  expect(events.map(event => event.method)).toEqual(['PATCH', 'GET', 'GET']);
  console.log('PASS mounted Order Detail: confirmed notes stay visible after a failed refresh, and retry reads without another write');
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
