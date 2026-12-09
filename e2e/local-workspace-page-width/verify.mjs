import { chromium, expect } from '@playwright/test';
import { origin, startFixture } from './server.mjs';
import { routes } from './fixtures.mjs';

const activePanel = '[role="tabpanel"][data-workspace-active="true"]';
const widthNode = '[data-workspace-page]';
const cases = [...routes, { pathname: '/settings/integrations/quickbooks-sync-queue', heading: 'QuickBooks Sync Console', ready: 'QA-QB-001', settings: true }];
const measurements = [];
const failures = [];
const missingApi = new Set();
const pageErrors = new Set();
const writes = new Set();
const server = process.argv.includes('--use-preview') ? null : await startFixture();
let browser;

async function check(name, run) {
  try {
    await run();
    console.log(`PASS ${name}`);
  }
  catch (error) {
    failures.push({ name, message: error.message });
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function open(page, { pathname, heading, ready }, panel = true) {
  const navigated = page.url().startsWith(origin) && await page.evaluate(to => {
    if (typeof window.__navigateAppFixture !== 'function') return false;
    window.__navigateAppFixture(to);
    return true;
  }, pathname);
  if (!navigated) await page.goto(origin + pathname, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const scope = panel ? page.locator(activePanel) : page.locator('main');
  await expect.poll(() => new URL(page.url()).pathname).toBe(pathname);
  await expect(scope.getByRole('heading', { name: heading, exact: true }).first()).toBeVisible({ timeout: 15000 });
  if (ready) await expect(scope.getByText(ready, { exact: true }).first()).toBeVisible();
  await expect(scope.getByText('Route Render Error', { exact: true })).toHaveCount(0);
  return scope;
}

const box = locator => locator.evaluate(node => {
  const rect = node.getBoundingClientRect();
  let parent = node.parentElement;
  while (getComputedStyle(parent).display === 'contents') parent = parent.parentElement;
  const style = getComputedStyle(node);
  const parentStyle = getComputedStyle(parent);
  const padding = (css, side) => parseFloat(css[`padding${side}`]);
  const parentLeft = parent.getBoundingClientRect().left + parent.clientLeft + padding(parentStyle, 'Left');
  const parentWidth = parent.clientWidth - padding(parentStyle, 'Left') - padding(parentStyle, 'Right');
  const panelWidth = node.closest('[role="tabpanel"][data-workspace-active="true"]')?.clientWidth;
  const mainWidth = node.closest('[data-testid="app-main-content"]')?.clientWidth;
  return { width: rect.width, left: rect.left, parentLeft, parentWidth, panelWidth, mainWidth, maxWidth: style.maxWidth, paddingLeft: padding(style, 'Left'), paddingRight: padding(style, 'Right') };
});

function fillsParent(measurement) {
  expect(Math.abs(measurement.width - measurement.parentWidth)).toBeLessThanOrEqual(1);
  expect(Math.abs(measurement.left - measurement.parentLeft)).toBeLessThanOrEqual(1);
}

async function stickyGeometry(table, { x = 0, y = 0 } = {}) {
  return table.evaluate(async (node, scroll) => {
    const panel = node.closest('[role="tabpanel"][data-workspace-active="true"]');
    panel.scrollTo(scroll.x, scroll.y);
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = el => el.getBoundingClientRect();
    const style = getComputedStyle(node.tHead);
    const { left, right, top, height } = rect(node.tHead);
    const boundaries = Array.from(node.tHead.rows[0].cells, (cell, index) => {
      const head = rect(cell), body = rect(node.tBodies[0].rows[0].cells[index]);
      return Math.max(Math.abs(head.left - body.left), Math.abs(head.right - body.right));
    });
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = style.backgroundColor;
    ctx.fillRect(0, 0, 1, 1);
    const alpha = ctx.getImageData(0, 0, 1, 1).data[3];
    const hitX = (Math.max(left, rect(panel).left) + Math.min(right, rect(panel).right)) / 2;
    return {
      left, top, height, panelTop: rect(panel).top, panelWidth: panel.clientWidth,
      tabBottom: rect(document.querySelector('[data-testid="workspace-tab-bar"]')).bottom,
      shellHeaderBottom: rect(document.querySelector('[data-testid="app-shell"] header')).bottom,
      scrollLeft: panel.scrollLeft, scrollTop: panel.scrollTop, horizontalCapacity: panel.scrollWidth - panel.clientWidth,
      documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth,
      sticky: style.position, background: style.backgroundColor, alpha,
      headerOnTop: document.elementFromPoint(hitX, top + height / 2)?.closest('thead') === node.tHead,
      maxColumnMisalignment: Math.max(...boundaries), rows: node.tBodies[0].rows.length,
    };
  }, { x, y });
}

try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const staff = await browser.newContext({ viewport: { width: 1440, height: 980 }, serviceWorkers: 'block', reducedMotion: 'reduce' });
  const portal = await browser.newContext({ viewport: { width: 2560, height: 980 }, serviceWorkers: 'block' });
  async function newLocalPage(context) {
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.routeWebSocket('**/*', () => {});
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    page.on('pageerror', error => pageErrors.add(`${new URL(page.url()).pathname}: ${error.message}`));
    page.on('response', response => {
      const { pathname } = new URL(response.url());
      if (!pathname.startsWith('/api/')) return;
      if (response.request().method() !== 'GET') writes.add(`${response.request().method()} ${pathname}`);
      if (response.status() === 404) missingApi.add(pathname);
    });
    return page;
  }

  const page = await newLocalPage(staff);
  const sidebar = page.getByTestId('desktop-sidebar-navigation');
  for (const viewport of [1440, 2560]) {
    await page.setViewportSize({ width: viewport, height: 980 });
    for (const fixture of cases) {
      await check(`${fixture.pathname} @ ${viewport}`, async () => {
        const scope = await open(page, fixture);
        const wrapper = scope.locator(widthNode).first();
        const settingsContent = scope.getByTestId('settings-content');
        const target = fixture.settings ? settingsContent.locator(':scope > div').first() : wrapper;
        const widths = {};
        const expand = sidebar.getByRole('button', { name: 'Expand sidebar', exact: true });
        if (await expand.isVisible()) await expand.click();
        for (const [name, sidebarWidth] of [['open', 256], ['collapsed', 64]]) {
          if (name === 'collapsed') await sidebar.getByRole('button', { name: 'Collapse sidebar', exact: true }).first().click();
          await expect.poll(async () => Math.round((await sidebar.boundingBox()).width)).toBe(sidebarWidth);
          const outer = await box(wrapper);
          const inner = fixture.settings ? await box(target) : null;
          widths[name] = { sidebarWidth, ...outer, ...(inner ? { inner } : {}) };
        }
        measurements.push({ pathname: fixture.pathname, viewport, widths });
        for (const measurement of Object.values(widths)) {
          expect(measurement.maxWidth).toBe('none');
          fillsParent(measurement);
          expect(Math.abs(measurement.width - measurement.panelWidth)).toBeLessThanOrEqual(1);
          expect(measurement.mainWidth).toBe(viewport - measurement.sidebarWidth);
          expect(measurement.mainWidth - measurement.panelWidth).toBeLessThanOrEqual(20);
          if (measurement.inner) fillsParent(measurement.inner);
        }
        await expect(wrapper).toHaveAttribute('data-workspace-page', 'full');
        expect(widths.collapsed.width - widths.open.width).toBeCloseTo(192, 0);
      });
    }
  }

  await check('Materials @ 5120', async () => {
    await page.setViewportSize({ width: 5120, height: 980 });
    const scope = await open(page, routes[0]);
    await sidebar.getByRole('button', { name: 'Expand sidebar', exact: true }).click();
    await expect.poll(async () => Math.round((await sidebar.boundingBox()).width)).toBe(256);
    const outer = await box(scope.locator(widthNode).first());
    const table = await scope.getByRole('table').boundingBox();
    const geometry = await stickyGeometry(scope.getByRole('table'), { y: 900 });
    measurements.push({ pathname: '/materials', viewport: 5120, outer, tableWidth: table.width, ...geometry });
    fillsParent(outer);
    expect(table.width).toBeGreaterThan(4500);
    expect(outer.width - outer.paddingLeft - outer.paddingRight - table.width).toBeCloseTo(2, 0);
    expect(geometry.rows).toBe(76);
    expect(geometry.scrollTop).toBe(900);
    expect(Math.abs(geometry.top - geometry.panelTop)).toBeLessThanOrEqual(1);
    expect(geometry.alpha).toBe(255);
    expect(geometry.headerOnTop).toBe(true);
  });

  await check('Payments table-local overflow @ 390', async () => {
    await page.setViewportSize({ width: 390, height: 844 });
    const scope = await open(page, routes.find(({ pathname }) => pathname === '/payments'));
    const geometry = await scope.getByRole('table').evaluate(table => {
      const scroll = table.parentElement;
      scroll.scrollLeft = scroll.scrollWidth;
      const panel = table.closest('[role="tabpanel"][data-workspace-active="true"]');
      return { tableWidth: table.getBoundingClientRect().width, scrollWidth: scroll.clientWidth, scrollLeft: scroll.scrollLeft,
        panelWidth: panel.clientWidth, panelScrollWidth: panel.scrollWidth, panelScrollLeft: panel.scrollLeft,
        documentWidth: document.documentElement.scrollWidth, viewportWidth: innerWidth };
    });
    measurements.push({ pathname: '/payments', viewport: 390, ...geometry });
    expect(geometry.tableWidth).toBeGreaterThan(geometry.scrollWidth);
    expect(geometry.scrollLeft).toBeGreaterThan(0);
    expect(geometry.panelScrollWidth).toBe(geometry.panelWidth);
    expect(geometry.panelScrollLeft).toBe(0);
    expect(geometry.documentWidth).toBe(geometry.viewportWidth);
  });

  await check('Materials sticky under the app header on both scroll axes @ 390', async () => {
    const scope = await open(page, routes[0]);
    const table = scope.getByRole('table');
    const before = await stickyGeometry(table);
    const vertical = await stickyGeometry(table, { y: 900 });
    const both = await stickyGeometry(table, { x: 256, y: 900 });
    measurements.push({ pathname: '/materials', viewport: 390, before, vertical, both });
    expect(before.top).toBeGreaterThan(before.panelTop);
    expect(vertical.scrollTop).toBe(900);
    expect(both.scrollLeft).toBeGreaterThan(0);
    expect(Math.abs(vertical.left - both.left - both.scrollLeft)).toBeLessThanOrEqual(1);
    for (const geometry of [vertical, both]) {
      expect(geometry.sticky).toBe('sticky');
      expect(Math.abs(geometry.top - geometry.panelTop)).toBeLessThanOrEqual(1);
      expect(geometry.top).toBeGreaterThanOrEqual(geometry.shellHeaderBottom);
      expect(geometry.top).toBeGreaterThanOrEqual(geometry.tabBottom);
      expect(geometry.alpha).toBe(255);
      expect(geometry.headerOnTop).toBe(true);
      expect(geometry.maxColumnMisalignment).toBeLessThanOrEqual(1);
      expect(geometry.documentWidth).toBe(geometry.viewportWidth);
    }
  });

  await check('Separate customer portal shell', async () => {
    const page = await newLocalPage(portal);
    const scope = await open(page, { pathname: '/portal', heading: 'Dashboard' }, false);
    await expect(page.getByTestId('app-shell')).toHaveCount(0);
    await expect(scope.locator(widthNode)).toHaveCount(0);
    const pageWidth = await box(scope.locator(':scope [role="tabpanel"][data-workspace-active="true"] > div').first());
    measurements.push({ pathname: '/portal', viewport: 2560, shell: 'customer portal', pageWidth });
    expect(pageWidth.width).toBeLessThan(pageWidth.parentWidth);
  });

  await check('Vendor detail with long values @ 390', async () => {
    const scope = await open(page, { pathname: '/vendors/qa-vendor', heading: 'Vendor: Synthetic Supplier With a Long Vendor Name', ready: 'QA-PO-001' });
    const { panelWidth, panelScrollWidth } = await scope.evaluate(panel => ({ panelWidth: panel.clientWidth, panelScrollWidth: panel.scrollWidth }));
    await expect(scope.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
    await expect(scope.getByRole('link', { name: 'New PO', exact: true })).toBeVisible();
    measurements.push({ pathname: '/vendors/qa-vendor', viewport: 390, panelWidth, panelScrollWidth });
    expect(panelScrollWidth).toBe(panelWidth);
  });

  await check('Settings appearance at 390', async () => {
    const scope = await open(page, { pathname: '/settings/appearance', heading: 'Appearance / Themes' });
    const outer = await box(scope.getByTestId('settings-page-scroll-content'));
    measurements.push({ pathname: '/settings/appearance', viewport: 390, outer });
    fillsParent(outer);
    expect(outer.paddingLeft).toBe(16);
    expect(outer.paddingRight).toBe(16);
  });
} finally {
  await browser?.close();
  await server?.close();
  console.log(JSON.stringify({ measurements, missingApi: [...missingApi].sort(), pageErrors: [...pageErrors], writes: [...writes], failures }, null, 2));
  if (failures.length || pageErrors.size || writes.size) process.exitCode = 1;
}
