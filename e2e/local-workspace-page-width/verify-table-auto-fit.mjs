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

async function verifyScrollGeometry(page, table, path) {
  await page.setViewportSize({ width: 740, height: 800 });
  const materials = path === '/materials';
  const geometry = await table.evaluate(async (node, materials) => {
    const panel = node.closest('[role="tabpanel"]');
    const scroll = materials ? panel : node.parentElement;
    const header = node.tHead;
    const actions = header.querySelector('th[title="Actions"]');
    const x = element => element.getBoundingClientRect().left;
    const firstCell = header.rows[0].cells[0];
    const start = x(firstCell);
    const actionsRight = actions.getBoundingClientRect().right;
    scroll.scrollTo(150, materials ? 600 : 0);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const maxMisalignment = Math.max(...Array.from(header.rows[0].cells, (cell, i) =>
      Math.abs(x(cell) - x(node.tBodies[0].rows[0].cells[i]))));
    return {
      scrollLeft: scroll.scrollLeft, scrollTop: scroll.scrollTop,
      firstCellShift: start - x(firstCell), actionsShift: actionsRight - actions.getBoundingClientRect().right,
      maxMisalignment, documentOverflow: document.documentElement.scrollWidth - innerWidth,
      headerOffset: header.getBoundingClientRect().top - panel.getBoundingClientRect().top,
    };
  }, materials);
  expect(geometry.scrollLeft).toBeGreaterThan(0);
  expect(Math.abs(geometry.firstCellShift - geometry.scrollLeft)).toBeLessThanOrEqual(1);
  expect(geometry.maxMisalignment).toBeLessThanOrEqual(1);
  expect(geometry.documentOverflow).toBeLessThanOrEqual(1);
  if (materials) {
    expect(geometry.scrollTop).toBe(600);
    expect(Math.abs(geometry.headerOffset)).toBeLessThanOrEqual(1);
  } else {
    expect(Math.abs(geometry.actionsShift)).toBeLessThanOrEqual(1);
  }
  if (path === '/orders') {
    const bar = page.locator('[aria-label="Orders horizontal scroll"]');
    await expect.poll(() => bar.evaluate(node => node.scrollLeft)).toBe(geometry.scrollLeft);
    await bar.evaluate(node => { node.scrollLeft = 35; });
    await expect.poll(() => table.evaluate(node => node.parentElement.scrollLeft)).toBe(35);
  }
}

async function verifyInvoiceScopes(browser) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 980 }, serviceWorkers: 'block' });
  const profiles = [
    { org: 'qa-org', user: 'qa-staff', width: 94, autoFit: false },
    { org: 'qa-org', user: 'qa-other-staff', width: 106, autoFit: true },
    { org: 'qa-other-org', user: 'qa-staff', width: 118, autoFit: true },
  ];
  const keyFor = ({ org, user }) => `tableConfig:global_invoices:org_${org}:user_${user}`;
  let profile = profiles[0];
  try {
    await page.route('**/api/auth/session', route => route.fulfill({ json: { authenticated: true, user: {
      id: profile.user, email: 'fixture@example.invalid', accountType: 'STAFF', role: 'admin',
      firstName: 'Synthetic', lastName: 'Tester', isAdmin: true, lastActiveOrgId: profile.org,
    } } }));
    await page.route('**/api/me/orgs', route => route.fulfill({ json: { success: true, data: {
      orgs: [{ id: profile.org, name: 'Test organization', role: 'admin' }], lastActiveOrgId: profile.org,
    } } }));
    await page.addInitScript(layouts => {
      if (sessionStorage.getItem('scope-layouts-seeded')) return;
      for (const { key, width, autoFit } of layouts) {
        localStorage.setItem(key, JSON.stringify([{ id: 'customer', width, visible: true }]));
        localStorage.setItem(`${key}:auto-fit`, String(autoFit));
      }
      sessionStorage.setItem('scope-layouts-seeded', 'true');
    }, profiles.map(item => ({ ...item, key: keyFor(item) })));

    for (profile of [...profiles, profiles[0]]) {
      await page.goto(`${origin}/invoices`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
      const head = page.getByRole('table').filter({ hasText: customerName }).locator('thead th[title="Customer"]');
      await expect(head).toBeVisible();
      await expect.poll(() => columnWidth(head)).toBe(profile.width);
      await page.getByTestId('invoice-columns-open').click();
      const toggle = page.getByRole('switch', { name: 'Auto Fit', exact: true });
      await expect(toggle).toBeChecked({ checked: profile.autoFit });
      if (profile === profiles[1]) {
        await toggle.click();
        await expect(toggle).not.toBeChecked();
        await expect.poll(async () => (await readLayout(page, keyFor(profile))).customer.width).toBe(profile.width);
      }
    }
    for (const item of profiles) {
      const fit = await page.evaluate(key => localStorage.getItem(`${key}:auto-fit`), keyFor(item));
      expect(fit).toBe(String(item === profiles[2]));
    }
    console.log('PASS /invoices: account and organization layouts and Auto Fit persist independently in one browser');
  } finally {
    await page.close();
  }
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
    if (!toolbar) await page.keyboard.press('Escape');
    await verifyScrollGeometry(page, table, path);
    console.log(`PASS ${path}: persisted Auto Fit widths, control columns, and mounted scroll geometry`);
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
  await verifyInvoiceScopes(browser);
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
