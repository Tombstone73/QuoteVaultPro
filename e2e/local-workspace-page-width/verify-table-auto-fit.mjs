import { chromium, expect } from '@playwright/test';
import { origin, startFixture } from './server.mjs';

const date = '2026-11-25T12:00:00.000Z';
const customerName = 'Synthetic Print Buyer';
const pagination = { page: 1, pageSize: 25, totalCount: 1, totalPages: 1 };
const responses = {
  '/api/orders': {
    ...pagination, total: 1, effectiveStatusPillIds: [],
    items: [{ id: 'order-fixture', orderNumber: '10001', label: 'Window Display', customerName,
      status: 'new', state: 'draft', canonicalState: 'new', priority: 'normal', shippingMethod: 'pickup',
      createdAt: date, total: '120.00', lineItems: [] }],
  },
  '/api/quotes': {
    ...pagination,
    items: [{ id: 'quote-fixture', quoteNumber: 20001, label: 'Window Display', customerName,
      status: 'draft', workflowState: 'draft', createdAt: date, totalPrice: '120.00', lineItems: [] }],
  },
  '/api/invoices': {
    pagination, summary: {},
    data: [{ id: 'invoice-fixture', invoiceNumber: 'INV-30001', jobName: 'Window Display', customerName,
      status: 'open', issueDate: date, total: '120.00', amountPaid: '0.00' }],
  },
};

const cases = [
  { path: '/orders', key: 'titan:listview:orders:user_qa-staff', toolbar: true, row: 'Window Display',
    manual: ['customer', 'Buyer', 83], resize: ['orderNumber', 'Order #'], fit: ['label', 'Job Label'],
    hidden: ['poNumber', 'PO #'], actionsWidth: 112 },
  { path: '/quotes', key: 'titan:listview:quotes:user_qa-staff', toolbar: true, row: customerName,
    manual: ['customer', 'Buyer', 83], resize: ['quoteNumber', 'Quote #'], fit: ['jobLabel', 'Job Label'],
    hidden: ['source', 'Source'], actionsWidth: 200 },
  { path: '/invoices', key: 'tableConfig:global_invoices:org_qa-org:user_qa-staff', row: 'Window Display',
    manual: ['customer', 'Buyer', 83], resize: ['invoiceNumber', 'Invoice #'], fit: ['jobName', 'Job / Order Name'],
    hidden: ['contact', 'Contact'], actionsWidth: 230 },
  { path: '/materials', key: 'titanos:list:materials-list', row: 'QA Material 001',
    manual: ['sku', 'Inventory Code', 73], resize: ['type', 'Type'], fit: ['name', 'Name'],
    hidden: ['vendor', 'Vendor'], actionsWidth: 136 },
];

async function readLayout(page, key) {
  return page.evaluate(storageKey => {
    const layout = JSON.parse(localStorage.getItem(storageKey));
    return Array.isArray(layout) ? Object.fromEntries(layout.map(column => [column.id, column])) : layout;
  }, key);
}

async function columnWidth(header) {
  return header.evaluate(cell => parseFloat(cell.closest('table').querySelectorAll('col')[cell.cellIndex].style.width));
}

async function verify(browser, { path, key, toolbar, row, manual, resize, fit, hidden, actionsWidth }) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 980 } });
  try {
    const saved = {
      [manual[0]]: { visible: true, displayName: manual[1], width: manual[2] },
      [hidden[0]]: { visible: false, width: 129 },
    };
    await page.addInitScript(({ key, toolbar, saved }) => {
      if (sessionStorage.getItem('column-layout-seeded')) return;
      const layout = toolbar ? { ...saved, _autoFit: true } :
        Object.entries(saved).map(([id, state]) => ({ id, ...state }));
      localStorage.setItem(key, JSON.stringify(layout));
      if (!toolbar) localStorage.setItem(`${key}:auto-fit`, 'true');
      sessionStorage.setItem('column-layout-seeded', 'true');
    }, { key, toolbar, saved });
    await page.goto(`${origin}${path}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
    const table = page.getByRole('table').filter({ hasText: row });
    const head = name => table.locator(`thead th[title="${name}"]`);
    const editor = page.getByRole('button', { name: 'Columns', exact: true });
    const autoFit = page.getByRole('switch', { name: 'Auto Fit', exact: true });
    await expect(head(fit[1])).toBeVisible({ timeout: 30_000 });
    await expect(head(hidden[1])).toHaveCount(0);
    expect(await columnWidth(head(manual[1]))).toBe(manual[2]);
    expect(await columnWidth(head('Actions'))).toBe(actionsWidth);

    const resizedWidth = await columnWidth(head(resize[1])) + 10;
    await page.getByRole('separator', { name: `Resize ${resize[1]} column`, exact: true }).press('ArrowRight');
    await expect.poll(() => columnWidth(head(resize[1]))).toBe(resizedWidth);
    await editor.click();
    await page.getByRole('button', { name: `Auto size ${fit[1]}`, exact: true }).click();
    await expect.poll(async () => (await readLayout(page, key))[fit[0]].widthMode).toBe('auto');
    const fittedWidth = await columnWidth(head(fit[1]));
    if (toolbar) await page.keyboard.press('Escape');
    await expect(autoFit).toBeChecked();
    await autoFit.click();
    await expect(autoFit).not.toBeChecked();

    const stored = await readLayout(page, key);
    expect(stored[fit[0]]).toMatchObject({ width: fittedWidth, widthMode: 'fitted' });
    expect(stored[resize[0]]).toMatchObject({ width: resizedWidth, widthMode: 'manual' });
    expect(stored[manual[0]]).toMatchObject(saved[manual[0]]);
    expect(stored[manual[0]].widthMode).toBeUndefined();
    expect(stored[hidden[0]]).toMatchObject(saved[hidden[0]]);
    expect(stored[hidden[0]].widthMode).toBeUndefined();
    expect(stored.actions.width).toBe(actionsWidth);
    expect(stored.actions.widthMode).toBeUndefined();
    if (path === '/invoices') expect(stored.select.widthMode).toBeUndefined();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(head(fit[1])).toBeVisible();
    if (!toolbar) await editor.click();
    await expect(autoFit).not.toBeChecked();
    expect(await columnWidth(head(fit[1]))).toBe(fittedWidth);
    expect(await columnWidth(head(resize[1]))).toBe(resizedWidth);
    expect(await columnWidth(head(manual[1]))).toBe(manual[2]);
    await expect(head(hidden[1])).toHaveCount(0);
    console.log(`PASS ${path}: Auto Fit stores displayed widths and preserves manual, hidden, and control columns`);
  } catch (error) {
    const routeError = await page.getByText('Route Render Error', { exact: true }).count();
    if (routeError) console.error((await page.getByRole('tabpanel').textContent())?.trim());
    throw error;
  } finally {
    await page.close();
  }
}

const server = await startFixture(origin, undefined, cases.map(test => test.path), (req, res, url) => {
  if (req.method !== 'GET' || !Object.hasOwn(responses, url.pathname)) return false;
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(responses[url.pathname]));
  return true;
});
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  for (const test of cases) await verify(browser, test);
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
