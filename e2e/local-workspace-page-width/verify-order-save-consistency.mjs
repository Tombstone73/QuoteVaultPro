import { chromium, expect as playwrightExpect } from '@playwright/test';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { startFixture } from './server.mjs';

const baseline = process.env.ORDER_SAVE_BASELINE === '1';
const expect = playwrightExpect.configure({ timeout: 15000 });
const origin = 'http://127.0.0.1:4249';
const orderId = 'qa-order-save';
const lineId = 'qa-line-save';
const invoiceId = 'qa-invoice-save';
const orderPath = `/orders/${orderId}`;
const linePath = `/api/order-line-items/${lineId}`;
const start = Date.parse('2026-11-25T12:00:00Z');
let revision = 0;
const stamp = () => new Date(start + revision * 1000).toISOString();
let line = { id: lineId, orderId, productId: 'qa-flatbed', description: 'Synthetic Display',
  quantity: 2, width: '24', height: '36', unitPrice: '20.00', totalPrice: '40.00', status: 'new',
  workflowState: 'new', createdAt: stamp(), updatedAt: stamp(), attachments: [],
  product: { id: 'qa-flatbed', name: 'Fixture Flatbed' }, specsJson: { lineItemNotes: { descLong: 'Initial line notes' } },
};
let order = { id: orderId, organizationId: 'synthetic-org', orderNumber: 'QA-SAVE-ORDER',
  label: 'Initial job label', poNumber: 'Initial PO', customerId: 'qa-customer', status: 'new', state: 'draft',
  canonicalState: 'new', shippingMethod: 'pickup', priority: 'normal', createdAt: stamp(), updatedAt: stamp(),
  tax: '0.00', discount: '0.00', subtotal: '40.00', total: '40.00',
  customer: { id: 'qa-customer', companyName: 'Synthetic buyer' }, attachments: [], payments: [],
  invoiceSummary: { invoiceCount: 1, invoices: [{ id: invoiceId, invoiceNumber: 51001 }] },
};
let headerWrites = 0, lineWrites = 0, heldReads = 0, holdInvoices = false;
let releaseHeader;
let holdHeader;
const releaseReads = new Set();
const releaseInvoices = () => {
  holdInvoices = false;
  for (const release of releaseReads) release();
  releaseReads.clear();
};

const server = await startFixture(origin, undefined, ['/invoices', orderPath, orderPath + '/edit']);
const require = createRequire(import.meta.url);
server.config.server.fs.allow.push(dirname(require.resolve('@playwright/test/package.json', { paths: [process.cwd()] })) + '/../..');
await server.watcher.close();
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => console.error('Synthetic Order workspace:', error.message));
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api' + orderPath) {
      if (request.method() === 'PATCH') {
        headerWrites++;
        revision++;
        const { expectedUpdatedAt, ...patch } = request.postDataJSON();
        order = { ...order, ...patch, updatedAt: stamp() };
        if (holdHeader) await holdHeader;
      }
      return route.fulfill({ json: { ...order, lineItems: [line] } });
    }
    if (url.pathname === linePath && request.method() === 'PATCH') {
      lineWrites++;
      revision++;
      const changes = request.postDataJSON();
      line = { ...line, ...changes, updatedAt: stamp(), totalPrice: (20 * Number(changes.quantity ?? line.quantity)).toFixed(2) };
      order = { ...order, updatedAt: stamp(), subtotal: line.totalPrice, total: line.totalPrice };
      return route.fulfill({ json: line });
    }
    if (url.pathname === '/api/invoices' && request.method() === 'GET') {
      if (holdInvoices && headerWrites) {
        heldReads++;
        await new Promise(resolve => releaseReads.add(resolve));
      }
      return route.fulfill({ json: {
        success: true, data: [{ id: invoiceId, orderId, customerId: order.customerId, organizationId: order.organizationId,
          invoiceNumber: 51001, displayNumber: '51001', jobName: order.label, companyName: 'Synthetic buyer',
          purchaseOrderNumber: order.poNumber, total: order.total, balanceDue: order.total, displayTotal: Number(order.total),
          displayRemaining: Number(order.total), displayPaid: 0, amountPaid: '0.00', status: 'billed', displayStatus: 'Billed' }],
        summary: { totalInvoices: 1, totalOutstandingCents: Math.round(Number(order.total) * 100), overdueCount: 0, paidThisMonthCents: 0 },
        pagination: { page: 1, pageSize: 50, totalCount: 1, totalPages: 1 },
      } });
    }
    return route.continue();
  });

  const active = () => page.locator('[role="tabpanel"][data-workspace-active="true"]');
  const invoiceRow = () => active().getByRole('row').filter({ hasText: '51001' });
  const newNavigationTab = async () => {
    const previousId = await active().getAttribute('data-workspace-id');
    await page.getByRole('button', { name: 'New navigation tab', exact: true }).click();
    await expect(active()).not.toHaveAttribute('data-workspace-id', previousId);
  };
  const navigate = destination => page.evaluate(path => window.__navigateAppFixture(path), destination);
  let invoiceTab;
  let orderTab;
  const editOrder = async () => {
    await newNavigationTab();
    await navigate(orderPath + '/edit');
    await expect(active().getByText('Job Label', { exact: true })).toBeVisible();
    const tabId = await active().getAttribute('aria-labelledby');
    orderTab = page.locator(`[id="${tabId}"]`);
    await expect(orderTab).not.toHaveAttribute('id', await invoiceTab.getAttribute('id'));
  };
  const jobLabel = () => active().getByText('Job Label', { exact: true }).locator('..').locator('input');
  const closeOrder = async () => {
    await orderTab.locator('..').getByRole('button', { name: /^Close / }).click();
    await expect(orderTab).toHaveCount(0);
    await invoiceTab.click();
  };

  await page.goto(origin + '/invoices', { waitUntil: 'commit', timeout: 90000 });
  await expect(invoiceRow()).toContainText('Initial job label', { timeout: 90000 });
  const invoiceTabId = await active().getAttribute('aria-labelledby');
  invoiceTab = page.locator(`[id="${invoiceTabId}"]`);
  await editOrder();
  holdInvoices = true;
  await jobLabel().fill('Saved job label');
  await jobLabel().blur();
  const clicked = performance.now();
  await active().getByRole('button', { name: 'Save Order', exact: true }).click();
  await expect.poll(() => headerWrites).toBe(1);
  await expect.poll(() => heldReads).toBeGreaterThan(0);
  if (baseline) {
    await expect(active().getByRole('button', { name: 'Saving...', exact: true }).first()).toBeDisabled();
    console.log('BASELINE reproduced: confirmed header PATCH, held Invoice refresh, Order Save still locked');
  } else {
    await expect(active().getByRole('button', { name: 'Saving...' })).toHaveCount(0);
    await expect(jobLabel()).toBeEnabled();
    console.log('Confirmed save released Order controls while Invoice refresh was held, elapsed ms:', Math.round(performance.now() - clicked));
  }
  await closeOrder();
  releaseInvoices();
  await expect(invoiceRow()).toContainText('Saved job label');

  await editOrder();
  await expect(jobLabel()).toHaveValue('Saved job label');
  await active().getByRole('button', { name: 'Expand line item', exact: true }).click();
  const quantity = active().getByRole('textbox', { name: /^Quantity$/i });
  await quantity.fill('3');
  await quantity.blur();
  await active().getByRole('button', { name: 'Save Order', exact: true }).click();
  await expect.poll(() => lineWrites).toBe(1);
  await expect(active().getByRole('button', { name: 'Saving...' })).toHaveCount(0);
  expect(headerWrites).toBe(1);
  await closeOrder();
  if (baseline) {
    await expect(invoiceRow()).toContainText('$40.00');
    console.log('BASELINE reproduced: committed $60 line total, parked Invoice list still shows $40');
  } else {
    await expect(invoiceRow()).toContainText('$60.00');
    await editOrder();
    await expect(active().getByText('$60.00', { exact: true }).first()).toBeVisible();
    console.log('PASS line-only save, close workspace, revisit cached Invoice list, and reopen saved Order');

    holdHeader = new Promise(resolve => { releaseHeader = resolve; });
    await jobLabel().fill('Saved while closing tab');
    await jobLabel().blur();
    await active().getByRole('button', { name: 'Save Order', exact: true }).click();
    await expect.poll(() => headerWrites).toBe(2);
    const saving = active().getByRole('button', { name: 'Saving...', exact: true }).first();
    await expect(saving).toBeDisabled();
    await saving.evaluate(button => button.click());
    await expect(invoiceTab).toBeVisible();
    await closeOrder();
    releaseHeader();
    await expect(invoiceRow()).toContainText('Saved while closing tab');
    expect(headerWrites).toBe(2);
    console.log('PASS closing the originating workspace before the write response, with one PATCH per save');
  }
} finally {
  releaseHeader?.();
  releaseInvoices();
  await browser?.close();
  await server.close();
}
