import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4217';

const [port, organizationId, userId, mode, historyCustomer, otherCustomer] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? '') || Number(port) < 1024 || Number(port) > 65535
    || ![organizationId, userId].every(value => /^[\w-]+$/.test(value ?? ''))) throw new Error('Expected a disposable loopback import fixture');

const isHistory = mode === 'customer-history';
const hasCustomers = isHistory || mode === 'repeated-history';
if (hasCustomers && ![historyCustomer, otherCustomer].every(value => /^[\w-]+$/.test(value ?? ''))) {
  throw new Error('Expected disposable customer IDs');
}
const customerPaths = hasCustomers ? [`/customers/${historyCustomer}`, `/customers/${otherCustomer}`] : [];
const server = await startFixture(origin, '/e2e/local-workspace-page-width/quickbooks-open-ar-fixture.tsx', customerPaths);
let browser;
let page;
try {
  browser = await chromium.launch({
    channel: 'chrome', headless: true,
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const openFixtureTab = async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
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
      if (hasCustomers && url.pathname === '/api/orders') return route.fulfill({ json: [] });
      if (/^\/api\/integrations\/quickbooks\/(?:status|history-import|import(?:-preview)?\/|jobs\/[\w-]+\/submission)/.test(url.pathname)
          || (hasCustomers && /^\/api\/(?:invoices|customers)(?:\/|$)/.test(url.pathname))) {
        const response = await route.fetch({ url: 'http://127.0.0.1:' + port + url.pathname + url.search });
        return route.fulfill({ response });
      }
      return route.continue();
    });
    await page.routeWebSocket(/.*/, socket => socket.close());
    return page;
  };
  page = await openFixtureTab();
  await page.goto(origin + (isHistory ? customerPaths[0] : '/settings/integrations'), { waitUntil: 'commit', timeout: 15000 });

  if (isHistory) {
    const invoicesTab = count => page.getByRole('button', { name: new RegExp(`^Invoices\\s*${count}$`) });
    const search = page.getByPlaceholder(/Search invoices/);
    const historical = page.getByRole('row').filter({ has: page.getByRole('link', { name: '16248', exact: true }) });
    const changeStatus = async (from, to) => {
      await page.getByRole('combobox').filter({ hasText: new RegExp(`^${from}$`) }).click();
      await page.getByRole('option', { name: to, exact: true }).click();
    };
    await invoicesTab(10).click({ timeout: 60000 });
    await expect(page.getByText('1-10 of 10 invoices')).toBeVisible();
    await expect(historical).toHaveCount(0);

    await page.getByRole('link', { name: 'Open import settings' }).click();
    await page.getByRole('button', { name: 'Preview Historical', exact: true }).click();
    await page.getByRole('row').filter({ hasText: '16248' }).getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Review Selected (1)', exact: true }).click();
    const review = page.getByRole('dialog', { name: 'Confirm QuickBooks invoice import' });
    await expect(review).toContainText('Net addition to active A/R: $0.00');
    await review.getByRole('button', { name: 'Confirm historical import' }).click();
    await expect(page.getByRole('status').filter({ hasText: /completed: 1 created/ })).toBeVisible();
    await page.goBack();

    await invoicesTab(11).click();
    await expect(search).toHaveValue('');
    await expect(page.getByRole('combobox').filter({ hasText: 'All Status' })).toBeVisible();
    await expect(page.getByText('1-11 of 11 invoices')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Next', exact: true })).toBeDisabled();
    await expect(page.locator('tbody tr').last()).toContainText('16248');
    await expect(historical).toContainText('Paid Historical');
    await expect(historical).toContainText('$4,944.00');
    await expect(historical.getByRole('cell', { name: '$0.00', exact: true })).toHaveCount(1);
    await expect(historical).toContainText(/Dec 1, 2026|12\/1\/2026/);
    await expect(historical).toContainText('2171 - Sample logo');
    await expect(historical.getByRole('button', { name: /^View invoice/ })).toBeVisible();
    await expect(historical.getByRole('button', { name: /take payment|approve|send|close job/i })).toHaveCount(0);
    await expect(historical.getByRole('checkbox')).toBeDisabled();

    await changeStatus('All Status', 'Paid');
    await expect(page.getByText('1-1 of 1 invoices')).toBeVisible();
    await expect(historical).toBeVisible();
    await expect(invoicesTab(11)).toBeVisible();
    await changeStatus('Paid', 'Unpaid');
    await expect(page.getByText('1-10 of 10 invoices')).toBeVisible();
    await expect(historical).toHaveCount(0);
    await changeStatus('Unpaid', 'All Status');

    for (const query of ['16248', '2171']) {
      await search.fill(query);
      await expect(page.getByText('1-1 of 1 invoices')).toBeVisible();
      await expect(historical).toBeVisible();
    }
    await search.clear();
    await expect(page.getByText('1-11 of 11 invoices')).toBeVisible();
    await historical.getByRole('link', { name: '16248' }).click();
    await expect(page).toHaveURL(/\/invoices\/[\w-]+\?/);
    await expect(page.getByText('Invoice 16248', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Paid Historical', { exact: true }).first()).toBeVisible();
    const navigation = new URL(page.url());
    const listSource = new URL(navigation.searchParams.get('listSource'), origin);
    expect(listSource.searchParams.get('includePaidHistorical')).toBe('1');
    expect(listSource.searchParams.get('customerId')).toBe(historyCustomer);
    await page.goto(origin + customerPaths[1]);
    await invoicesTab(1).click();
    await expect(page.getByText('1-1 of 1 invoices')).toBeVisible();
    await expect(historical).toHaveCount(0);
    console.log('Browser verified 10 invoices become 11 after importing a closed QuickBooks invoice, including filters, search, safe row actions, detail and customer isolation.');
  } else if (mode === 'repeated-history') {
    const preview = page.getByRole('button', { name: 'Preview Historical', exact: true });
    const history = page.getByRole('region', { name: 'Unattended historical invoice import' });
    const confirm = page.getByRole('dialog', { name: 'Import remaining history' });
    const onlineRows = () => page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'Online', exact: true }) });
    const complete = async (counts) => {
      await history.getByRole('button', { name: 'Import remaining history', exact: true }).click();
      await confirm.getByRole('button', { name: 'Authorize history import' }).click();
      await expect(history).toContainText(counts, { timeout: 30000 });
      await expect(history).toContainText('$0.00 added to Open A/R');
    };
    const importOnline = async (row, id) => {
      await row.getByRole('checkbox').check();
      await page.getByRole('button', { name: 'Review Selected (1)', exact: true }).click();
      const review = page.getByRole('dialog', { name: 'Confirm QuickBooks invoice import' });
      await expect(review).toContainText('Online');
      await expect(review).toContainText('PH invoice QB-' + id + '-');
      await expect(review).toContainText('Net addition to active A/R: $0.00');
      await review.getByRole('button', { name: 'Confirm historical import' }).click();
      await expect(page.getByRole('status').filter({ hasText: /completed: 1 created/ })).toBeVisible();
    };
    const checkCustomer = async (url, count, rejectedId) => {
      await page.goto(origin + url);
      await page.getByRole('button', { name: new RegExp('^Invoices\\s*\\d+$') }).click();
      await page.getByPlaceholder(/Search invoices/).fill('Online');
      await expect(page.getByText('1-' + count + ' of ' + count + ' invoices')).toBeVisible();
      const rows = page.getByRole('row').filter({ hasText: 'QuickBooks Online' });
      await expect(rows).toHaveCount(count);
      await expect(rows.getByRole('link', { name: new RegExp('^QB-' + rejectedId + '-') })).toHaveCount(0);
      for (const row of await rows.all()) {
        await expect(row).toContainText('Paid Historical');
        await expect(row.getByRole('link', { name: /^QB-/ })).toBeVisible();
        await expect(row.getByRole('cell', { name: '$0.00', exact: true }).first()).toBeVisible();
      }
    };
    await preview.click({ timeout: 60000 });
    await expect(onlineRows()).toHaveCount(4);
    await expect(page.getByRole('row').filter({ hasText: '92007' }).getByRole('checkbox')).toBeDisabled();
    await importOnline(onlineRows().filter({ hasText: 'Second print shop' }), '92003');
    await complete('5 imported · 4 already linked · 0 Open A/R · 0 excluded · 4 exceptions');
    await checkCustomer(customerPaths[0], 3, '92003');
    await checkCustomer(customerPaths[1], 1, '92001');

    await page.goto(origin + customerPaths[0]);
    await page.getByRole('button', { name: /^Invoices\s*\d+$/ }).click();
    const search = page.getByPlaceholder(/Search invoices/);
    const zero = page.getByRole('row').filter({ has: page.getByRole('link', { name: '11001', exact: true }) });
    await expect(search).toHaveValue('');
    await expect(zero).toContainText('147065 Daniel Reed');
    await expect(zero).toContainText('Paid Historical');
    await expect(zero.getByRole('cell', { name: '$0.00', exact: true })).toHaveCount(2);
    for (const query of ['11001', '147065 Daniel Reed']) {
      await search.fill(query);
      await expect(page.getByText('1-1 of 1 invoices')).toBeVisible();
      await expect(zero).toBeVisible();
    }
    await zero.getByRole('link', { name: '11001', exact: true }).click();
    await expect(page.getByText('QuickBooks source subtotal $2.75')).toBeVisible();
    await expect(page.getByText('QuickBooks source discount $2.75')).toBeVisible();
    await expect(page.getByText('High tack vinyl', { exact: true }).first()).toBeVisible();

    await page.goto(origin + '/settings/integrations');
    await complete('0 imported · 9 already linked · 0 Open A/R · 0 excluded · 4 exceptions');
    await page.reload();
    await expect(history).toContainText('0 imported · 9 already linked');
    console.info('Chromium verified automatic $0 history, original invoice and PO search, explicit source line details, repeated references and an idempotent retry.');
  } else if (mode === 'unattended') {
    const history = () => page.getByRole('region', { name: 'Unattended historical invoice import' });
    await page.getByRole('button', { name: 'Preview Historical', exact: true }).click({ timeout: 60000 });
    await page.getByRole('row').filter({ hasText: '90001' }).getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Review Selected (1)', exact: true }).click();
    const sample = page.getByRole('dialog', { name: 'Confirm QuickBooks invoice import' });
    await expect(sample).toContainText('Net addition to active A/R: $0.00');
    await sample.getByRole('button', { name: 'Confirm historical import' }).click();
    await expect(page.getByRole('status').filter({ hasText: /completed: 1 created/ })).toBeVisible();

    await history().getByRole('button', { name: 'Import remaining history', exact: true }).click();
    const confirm = page.getByRole('dialog', { name: 'Import remaining history' });
    await confirm.getByRole('button', { name: 'Authorize history import' }).click();
    await history().getByRole('button', { name: 'Pause history import' }).click();
    await expect(history()).toContainText('History import paused');

    // A new tab has no previous React state or browser page lifetime.
    await page.close();
    page = await openFixtureTab();
    await page.goto(origin + '/settings/integrations', { waitUntil: 'commit' });
    await expect(history()).toContainText('History import paused');
    await history().getByRole('button', { name: 'Resume history import' }).click();
    await expect(history().getByRole('button', { name: 'Pause history import' })).toBeVisible();
    await page.close();
    const readWhileClosed = async () => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/integrations/quickbooks/history-import');
      return (await response.json()).run?.phase;
    };
    await expect.poll(readWhileClosed, { timeout: 30000 }).toBe('complete');
    page = await openFixtureTab();
    await page.goto(origin + '/settings/integrations', { waitUntil: 'commit' });
    await expect(history()).toContainText('History import complete');
    await expect(history()).toContainText('1 imported · 1 already linked · 1 Open A/R · 0 excluded · 1 exceptions');
    await expect(history()).toContainText('90004');
    await expect(history()).toContainText('$0.00 added to Open A/R');
    console.info('Settings browser verified sample, one authorization, pause and reopened progress, resume, and reconciled exceptions.');
  } else if (mode === 'preview') {
    const preview = page.getByRole('button', { name: 'Preview Open A/R', exact: true });
    const failure = page.getByRole('alert').filter({ hasText: 'PH could not retrieve the invoice preview.' });
    const empty = page.getByRole('status').filter({ hasText: 'QuickBooks returned no open invoices.' });
    const linked = page.getByRole('status').filter({ hasText: 'No invoices available to import.' });
    const next = page.getByRole('button', { name: 'Next page', exact: true });
    const counts = page.getByText(/candidates on this page/);
    const previous = page.getByRole('button', { name: 'Previous page', exact: true });
    const numbers = page.locator('tbody tr td:nth-child(2)');
    const documents = [
      ...Array.from({ length: 35 }, (_, index) => 241 + index),
      ...Array.from({ length: 6 }, (_, index) => 302 + index),
    ].map(number => String(number).padStart(4, '0'));
    await preview.click({ timeout: 60000 });
    await expect(page.getByRole('status').filter({ hasText: '100 source invoices checked.' })).toBeVisible();
    await expect(linked).toHaveCount(0);
    await expect(counts).toContainText('41 candidates on this page');
    await expect(numbers).toHaveText(documents);
    await expect(page.getByRole('row').filter({ hasText: '0250' }).getByRole('checkbox')).toBeEnabled();
    await expect(next).toBeDisabled();

    await page.getByRole('combobox').filter({ hasText: '50 per page' }).click();
    await page.getByRole('option', { name: '25 per page' }).click();
    await expect(numbers).toHaveText(documents.slice(0, 25));
    await page.getByRole('button', { name: 'Select eligible on this page' }).click();
    await expect(page.getByRole('button', { name: 'Review Selected (25)' })).toBeEnabled();
    await next.click();
    await expect(numbers).toHaveText(documents.slice(25));
    await expect(page.getByRole('button', { name: 'Review Selected (0)' })).toBeDisabled();
    await expect(next).toBeDisabled();
    await previous.click();
    await expect(numbers).toHaveText(documents.slice(0, 25));
    await next.click();
    await expect(numbers).toHaveText(documents.slice(25));

    await preview.click();
    await expect(numbers).toHaveText(documents.slice(0, 25));
    await expect(next).toBeDisabled();
    await preview.click();
    await expect(linked).toContainText('All of the open QuickBooks invoices are already linked.');
    await expect(next).toBeDisabled();
    await preview.click();
    await expect(empty).toBeVisible();
    await expect(next).toBeDisabled();
    await preview.click();
    await expect(failure).toBeVisible();
    await expect(numbers).toHaveCount(0);
    await expect(linked).toHaveCount(0);
    await expect(counts).toHaveCount(0);
    await page.route('**/api/integrations/quickbooks/import-preview/invoices?*',
      route => route.fulfill({ json: { success: true, data: { state: 'completed' } } }), { times: 1 });
    await preview.click();
    await expect(failure).toContainText('PH received an incomplete invoice preview.');
    await expect(counts).toHaveCount(0);
    console.log('Browser verified 41 candidates in four QuickBooks requests, 25 then 16 in three plus one requests, a staged candidate, cached navigation, and truthful empty and failed scans.');
  } else {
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
  }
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
