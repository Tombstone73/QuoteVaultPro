import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4217';

const [port, organizationId, userId] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? '') || Number(port) < 1024 || Number(port) > 65535
    || ![organizationId, userId].every(value => /^[\w-]+$/.test(value ?? ''))) throw new Error('Expected a disposable loopback import fixture');

const server = await startFixture(origin, '/e2e/local-workspace-page-width/quickbooks-open-ar-fixture.tsx');
let browser;
let page;
try {
  browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => console.error(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/auth/session') {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: 'STAFF',
        email: 'fixture@example.invalid', lastActiveOrgId: organizationId, role: 'admin', isAdmin: true } } });
    }
    if (url.pathname === '/api/me/orgs') {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: 'admin',
        slug: organizationId, name: 'Migration fixture' }], lastActiveOrgId: organizationId } } });
    }
    if (/^\/api\/integrations\/quickbooks\/(?:status|import(?:-preview)?\/|jobs\/[\w-]+\/submission)/.test(url.pathname)) {
      const response = await route.fetch({ url: 'http://127.0.0.1:' + port + url.pathname + url.search });
      return route.fulfill({ response });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + '/settings/integrations', { waitUntil: 'commit', timeout: 15000 });
  await page.getByRole('button', { name: 'Preview Open A/R', exact: true }).click({ timeout: 60000 });
  const invoice = page.getByRole('row').filter({ hasText: '13214' });
  await expect(invoice).toHaveCount(1);
  await invoice.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Review Selected (1)', exact: true }).click();

  const review = page.getByRole('dialog', { name: 'Confirm QuickBooks invoice import' });
  await expect(review).toContainText('13214 · Fixture Customer');
  await expect(review).toContainText('Invoice total $393.25');
  await expect(review).toContainText('Source balance $393.25');
  await expect(review).toContainText('PH invoice 13214 · Amount due $393.25');
  await expect(review).toContainText('Net addition to active A/R: $393.25');
  await review.getByRole('button', { name: 'Post reviewed invoices' }).click();
  await expect(page.getByText(/Added \$393\.25 to active A\/R/)).toBeVisible({ timeout: 25000 });
  await page.getByRole('button', { name: 'Clear selection', exact: true }).click();
  await page.getByRole('row').filter({ hasText: '13223' }).getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Review Selected (1)', exact: true }).click();
  await expect(review).toContainText('Source balance $88.00');
  await review.getByRole('button', { name: 'Post reviewed invoices' }).click();
  await page.getByRole('button', { name: 'Review current amounts' }).click();
  await expect(review).toContainText('Source balance $77.00');
  await expect(review).toContainText('Net addition to active A/R: $77.00');
  console.log('Browser verified invoice 13214 posted at $393.25 and a stale confirmation reopened at the revised amount without posting.');
} catch (error) {
  console.error(error);
  if (page) console.error((await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(0, 2000));
  process.exitCode = 1;
} finally {
  const shutdownDeadline = setTimeout(() => process.exit(process.exitCode ?? 1), 3000);
  await browser?.close();
  await server.close();
  clearTimeout(shutdownDeadline);
}
