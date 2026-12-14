import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const [port, orderId, productId, mode] = process.argv.slice(2);
if (!/^\d{4,5}$/.test(port) || ![orderId, productId].every(id => /^[\w-]+$/.test(id))) throw new Error('Expected a disposable loopback Order fixture.');
const origin = 'http://127.0.0.1:4241';
const path = '/orders/' + orderId;
const api = 'http://127.0.0.1:' + port;
const fixture = await startFixture(origin, undefined, [path]);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const context = await browser.newContext({ viewport: { width: 1500, height: 1050 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const events = [];
  let capture = '';
  await page.context().route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    const pathname = url.pathname;
    if (pathname === '/api' + path || pathname.startsWith('/api/order-line-items/') || pathname === '/api/quotes/calculate' ||
      pathname === '/api/products' || pathname.startsWith('/api/products/' + productId)) {
      const phase = req.frame().page() === page ? capture : '';
      const res = await route.fetch({ url: api + pathname + url.search });
      const body = await res.body();
      const request = req.postData();
      if (phase) events.push({ phase, endpoint: pathname.replaceAll(orderId, '{order}'), method: req.method(), status: res.status(), compact: url.searchParams.get('view') === 'line-editor',
        requestBytes: Buffer.byteLength(request ?? ''), responseBytes: body.length,
        ...(request && { request: JSON.parse(request) }) });
      return route.fulfill({ response: res, body });
    }
    return route.continue();
  });
  await context.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const expand = page.getByRole('button', { name: 'Expand line item', exact: true }).first();
  await expect(expand).toBeVisible({ timeout: 60000 });
  await expand.click();
  const qty = page.getByRole('textbox', { name: 'Quantity', exact: true }).filter({ visible: true }).first();
  await expect(qty).toHaveValue('10');
  const stale = mode !== 'baseline' ? await page.context().newPage() : null;
  if (stale) {
    await stale.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await stale.getByRole('button', { name: 'Expand line item', exact: true }).first().click();
    await expect(stale.getByRole('textbox', { name: 'Quantity', exact: true }).filter({ visible: true }).first()).toHaveValue('10');
    await page.bringToFront();
  }
  const preview = page.waitForResponse(res => res.request().method() === 'POST' && /\/(?:calculate|pricing-preview)$/.test(new URL(res.url()).pathname));
  capture = 'quantity-preview';
  await qty.fill('12');
  await qty.press('Tab');
  const calculated = await preview;
  expect(calculated.ok(), await calculated.text()).toBe(true);

  capture = 'quantity-save';
  const patch = page.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname.startsWith('/api/order-line-items/'));
  await page.getByRole('button', { name: 'Save Item', exact: true }).click();
  const saved = await patch;
  expect(saved.ok(), await saved.text()).toBe(true);
  await expect(page.getByRole('button', { name: 'Save Item', exact: true })).toHaveCount(0).catch(async () => {
    await expect(page.getByRole('button', { name: 'Save Item', exact: true })).toBeDisabled();
  });
  await expect.poll(() => events.filter(entry => entry.phase === 'quantity-save' && entry.endpoint === '/api/orders/{order}').length).toBeGreaterThan(0);
  await page.waitForTimeout(1200);
  capture = '';
  const edits = events.filter(event => event.method === 'PATCH');
  expect(edits).toHaveLength(1);
  if (mode !== 'baseline') {
    expect(Object.keys(edits[0].request).sort()).toEqual(['expectedUpdatedAt', 'quantity']);
    expect(edits[0].request.quantity).toBe(12);
    expect(events.filter(event => event.phase === 'quantity-save' && event.endpoint === '/api/orders/{order}' && !event.compact)).toHaveLength(0);
  }
  const reported = events.map(({ request, endpoint, ...rest }) => ({ ...rest, endpoint: endpoint.replace(/\/[a-f0-9-]{36}/ig, '/{id}'), keys: request && Object.keys(request).sort() }));
  console.log('ORDER_LINE_BROWSER_TRANSFER', JSON.stringify(reported));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(expand).toBeVisible({ timeout: 20000 });
  await expand.click();
  await expect(qty).toHaveValue('12');
  if (mode !== 'baseline') {
    const details = page.getByRole('button', { name: 'Pricing details', exact: true }).filter({ visible: true });
    await details.first().click();
    await expect(page.getByTestId('line-item-pricing-details')).toContainText('Quantity: 12');
    await details.first().click();

    const description = page.getByPlaceholder('Add customer-facing description...');
    const staleDescription = stale.getByPlaceholder('Add customer-facing description...');
    await staleDescription.fill('Stale editor edit');
    const blocked = stale.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname.startsWith('/api/order-line-items/'));
    await stale.getByRole('button', { name: 'Save Item', exact: true }).click();
    expect((await blocked).status()).toBe(409);
    await stale.close();
    await page.bringToFront();

    const save = async () => {
      const button = page.getByRole('button', { name: 'Save Item', exact: true });
      await expect(button).toBeEnabled();
      const [response] = await Promise.all([
        page.waitForResponse(res => res.request().method() === 'PATCH' && new URL(res.url()).pathname.startsWith('/api/order-line-items/')),
        button.click(),
      ]);
      expect(response.ok(), await response.text()).toBe(true);
      const body = response.request().postDataJSON();
      await expect(page.getByTestId('line-item-actions').getByText('Saved', { exact: true })).toBeVisible();
      return body;
    };
    await description.fill('Staff description correction');
    expect(Object.keys(await save()).sort()).toEqual(['description', 'expectedUpdatedAt']);
    const finish = page.getByRole('combobox').filter({ hasText: 'Gloss' });
    await finish.click();
    await page.getByRole('option', { name: 'Matte', exact: true }).click();
    const edited = await save();
    expect(Object.keys(edited).sort()).toEqual(['expectedUpdatedAt', 'optionSelectionsJson']);
    expect(edited.optionSelectionsJson.selected.finish.value).toBe('matte');
    await page.getByRole('combobox').filter({ hasText: 'Matte' }).click();
    await page.getByRole('option', { name: '(None)', exact: true }).click();
    const cleared = await save();
    expect(cleared.optionSelectionsJson.selected.finish?.value ?? '').toBe('');

    const modeControl = page.getByLabel('Price override mode');
    await modeControl.selectOption('append_value');
    await expect(modeControl).toHaveValue('append_value');
    const manual = await save();
    expect(manual).toMatchObject({ priceOverrideMode: 'append_value', priceOverrideValueCents: 7200 });
    await expect(page.getByRole('button', { name: '$144.00', exact: true }).first()).toBeVisible();
    await modeControl.selectOption('__none');
    await expect(modeControl).toHaveValue('__none');
    const clearedPrice = await save();
    expect(clearedPrice).toMatchObject({ priceOverrideMode: null });
  }
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
