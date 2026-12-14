import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const [port, actor, first, second] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? '') || Number(port) < 1024 || Number(port) > 65535 ||
    ![actor, first, second].every(value => /^[a-f0-9-]{36}$/i.test(value ?? ''))) {
  throw new Error('Expected a signed disposable loopback settings fixture');
}
const origin = 'http://127.0.0.1:4233';
const api = 'http://127.0.0.1:' + port;
const settings = '/settings/production';
const fixture = await startFixture(origin, undefined, [settings]);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', args: [
    '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  let active = first;
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/auth/session') return route.fulfill({ json: {
      authenticated: true, user: { id: actor, accountType: 'INTERNAL_USER', role: 'admin', isAdmin: true },
    } });
    if (url.pathname === '/api/me/orgs') return route.fulfill({ json: { success: true, data: {
      orgs: [first, second].map(id => ({ id, name: 'Fixture ' + id, role: 'admin' })), lastActiveOrgId: active,
    } } });
    if (url.pathname.startsWith('/api/organization/preferences')) {
      return route.fulfill({ response: await route.fetch({
        url: api + url.pathname + url.search,
        headers: { ...route.request().headers(), 'x-actor': actor, 'x-organization-id': active },
      }) });
    }
    if (url.pathname.startsWith('/api/production/')) return route.fulfill({ json: { data: [] } });
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  const goto = () => page.goto(origin + settings + '#order-intake', { waitUntil: 'domcontentloaded', timeout: 90000 });
  await goto();
  const select = page.getByRole('combobox', { name: 'Required order identifier', exact: true });
  await expect(select).toHaveText('Job Label or customer PO', { timeout: 85000 });
  for (const choice of ['Job Label required', 'Customer PO required']) {
    await select.click();
    const saving = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/order-intake'));
    await page.getByRole('option', { name: choice, exact: true }).click();
    expect((await saving).status()).toBe(200);
    await expect(select).toHaveText(choice);
  }
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(select).toHaveText('Customer PO required');
  await expect(page.getByRole('combobox', { name: 'After saving a new order', exact: true })).toHaveText('Save and route eligible line items');
  active = second;
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(select).toHaveText('Job Label or customer PO');
  console.log('Order Intake settings survived reload, preserved save routing, and used the other tenant’s default.');
} finally {
  await browser?.close();
  await fixture.close();
}