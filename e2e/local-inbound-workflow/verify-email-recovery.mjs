import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const [backendPort, removedId, parentId] = process.argv.slice(2);
if (!/^\d{4,5}$/.test(backendPort) || ![removedId, parentId].every(id => /^[\w-]+$/.test(id ?? ''))) {
  throw new Error('Use the disposable inbound API and test request IDs.');
}
const origin = 'http://127.0.0.1:4196';
const ui = await startFixture(4196, undefined, async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  try {
    const upstream = await fetch(`http://127.0.0.1:${backendPort}/api/inbound-orders${req.url === '/' ? '' : req.url}`, {
      method: req.method,
      headers: { 'content-type': 'application/json' },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
});
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.__nativeInboundFixture = true; });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  const settings = process.argv[5] === 'rules';
  await page.goto(settings ? origin + '/settings/email' : `${origin}/inbound-orders?recordId=${parentId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  const queue = page.getByTestId('clean-inbound-queue');
  const sourceDocs = page.getByTestId('clean-source-documents');
  const button = text => page.getByRole('button', { name: text, exact: true });
  const responseFor = (method, endpoint) => page.waitForResponse(response =>
    response.request().method() === method && new URL(response.url()).pathname.endsWith(endpoint), { timeout: 30_000 });
  async function openStatus() {
    const inbox = page.getByRole('button', { name: /Inbox status/ });
    await inbox.click();
    const imports = page.getByRole('button', { name: /Email import progress/ });
    if (await imports.getAttribute('aria-expanded') === 'false') await imports.click();
  }

  if (settings) {
    const viewRules = button('View and search all ignore rules');
    await expect(viewRules).toBeVisible({ timeout: 45000 });
    await expect(viewRules.locator('..')).toContainText('244');
    await viewRules.click();
    const search = page.getByRole('searchbox', { name: 'Search inbound ignore rules' });
    await expect(search).toBeFocused();
    await expect(search).toBeInViewport();
    const table = page.getByRole('table', { name: 'Inbound ignore rules' });
    const rows = table.locator('tbody tr');
    const row = value => rows.filter({ has: page.getByText(value, { exact: true }) });
    await expect(rows).toHaveCount(246);
    await expect(rows.last()).toContainText('zzz@gmail.com');
    await expect(rows.last()).toContainText('Disabled');
    for (const domain of ['gmail.com', '@GMAIL.COM']) {
      await search.fill(domain);
      await expect(rows.first()).toContainText('Active domain rule');
      await expect(row('gmail.com')).toBeInViewport();
    }
    await search.fill('avridgnal@gmail.com');
    await expect(page.getByText(/3 of 246 rules/)).toBeVisible();
    const broad = row('gmail.com');
    await expect(broad).toContainText('Applies to sender');
    await expect(row('avridgnal@gmail.com')).toContainText('Applies to sender');
    await expect(row('a0.invalid')).toContainText('Text match only');
    await broad.getByRole('button', {name: 'Edit'}).click();
    await expect(page.getByText('Ignores every sender at gmail.com.', {exact:true})).toBeVisible();
    await button('Cancel edit').click();
    await expect(page.getByLabel('Ignore rule type', {exact:true})).toHaveValue('sender_email_exact');
    await page.getByLabel('Ignore rule value', {exact:true}).fill('avridgnal@gmail.com');
    await expect(page.getByText('Ignores only avridgnal@gmail.com.', {exact:true})).toBeVisible();
    await button('Add Ignore Rule').click();
    await broad.getByRole('switch').click();
    await expect(broad).toContainText('Disabled · Would match this sender');
    await expect(row('avridgnal@gmail.com')).toContainText('Enabled · Applies to sender');
    await expect(viewRules.locator('..')).toContainText('243');
    await search.fill('broad fixture block');
    await expect(rows).toHaveCount(1);
    await expect(broad).toContainText('Disabled');
    await viewRules.click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('');
    await expect(rows).toHaveCount(246);
    expect(errors).toEqual([]);
    console.log('Verified 246 ignore rules, Diagnostics focus, scope previews, exact and domain matches, disabled and text results.');
  } else if (process.argv[5] === 'policy') {
    await expect(page.getByRole('button', { name: /Inbox status/ })).toBeVisible({ timeout: 45_000 });
    async function search() {
      await openStatus();
      await button('Find email in Gmail').click();
      await page.getByLabel('From date (UTC)').fill('2026-12-01');
      await page.getByLabel('Through date (UTC)').fill('2026-12-30');
      await button('Search Gmail').click();
    }
    await search();
    const row = title => page.locator('p.font-medium').filter({ hasText: title }).locator('../..');
    const original = row('Synthetic original');
    await expect(original.getByText('Original reason not recorded.')).toBeVisible();
    await expect(original.getByText(/Matches today · Ignored domain “gmail.com”/)).toBeVisible();
    await expect(original.getByText(/Trust conflict/)).toBeVisible();
    await expect(row('Separate sibling').getByText(/Original exclusion · Ignored domain/)).toBeVisible();
    const dialogs = [];
    page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.accept(); });
    const imported = responseFor('POST', '/mailbox-lookup/override');
    await original.getByRole('button', { name: 'Import this message anyway' }).click();
    const response = await imported;
    expect(response.ok()).toBe(true);
    expect(dialogs[0]).toMatch(/synthetic-buyer@gmail.com.*Synthetic original.*gmail.com/s);
    const record = (await response.json()).data.request.id;
    await expect(page).toHaveURL(`${origin}/inbound-orders?recordId=${record}&queue=active`);
    await page.goto(origin + '/settings/email');
    await expect(page.getByText(/Trust conflict · synthetic-buyer@gmail.com/)).toBeVisible({ timeout: 15000 });
    await expect(button('Always allow this sender')).toBeVisible();
    await page.goto(origin + '/inbound-orders?recordId=' + record);
    await search();
    await expect(original.getByRole('button', { name: 'Open inbound request' })).toBeVisible();
    await expect(original.getByRole('button', { name: 'Import this message anyway' })).toHaveCount(0);
    const allowed = responseFor('POST', '/sender-exception');
    await row('Separate sibling').getByRole('button', { name: 'Always allow this sender' }).click();
    expect((await allowed).ok()).toBe(true);
    await expect(row('Separate sibling').getByText('No ignore rule matches today.')).toBeVisible();
    await expect(row('Different sender').getByText(/Matches today · Ignored domain/)).toBeVisible();
    const pulled = responseFor('POST', '/pull-latest');
    await button('Pull Latest Emails').click();
    expect((await pulled).ok()).toBe(true);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await search();
    await expect(row('Next eligible email').getByText(/Email evidence imported/)).toBeVisible({ timeout: 15000 });
    await expect(row('Different sender').getByText('Excluded by intake policy')).toBeVisible();
    expect(errors).toEqual([]);
    console.log('Verified policy recovery, historical diagnostics, settings conflict, sender exception and staff pull.');
  } else {
  await expect(queue.getByText('Two entered POs', { exact: true })).toBeVisible({ timeout: 45_000 });
  await openStatus();
  await expect(page.getByText('Background import recovery is paused.', { exact: false })).toBeVisible();
  await expect(page.getByText('Removed from queue', { exact: false })).toBeVisible();
  const reopened = responseFor('POST', `/${removedId}/reopen`);
  await button('Return to review queue').click();
  expect((await reopened).ok()).toBe(true);
  await expect(page.getByText('current queue results (Completed')).toBeVisible();
  await button('Show in active queue').click();
  await expect(queue.getByText('Removed request', { exact: true })).toBeVisible();
  const processed = responseFor('POST', '/process');
  await button('Process this message').click();
  expect((await processed).ok()).toBe(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(queue.getByText(/Removed request/).first()).toBeVisible();
  await openStatus();

  await button('Find email in Gmail').click();
  await page.getByLabel('Sender', { exact: true }).fill('buyer@customer.invalid');
  await page.getByLabel('From date (UTC)').fill('2026-12-01');
  await page.getByLabel('Through date (UTC)').fill('2026-12-30');
  await button('Search Gmail').click();
  await expect(page.getByText('Missing from PrintersHero', { exact: true })).toBeVisible();
  const reply = page.getByText('Status of my two entered POs?', { exact: true }).locator('../..');
  const importedReply = responseFor('POST', '/mailbox-lookup/import');
  await reply.getByRole('button', { name: 'Import this message' }).click();
  expect((await importedReply).ok()).toBe(true);
  await expect(sourceDocs.getByText('RECOVERY-1', { exact: false }).first()).toBeVisible();
  await expect(sourceDocs.getByText('RECOVERY-2', { exact: false }).first()).toBeVisible();

  await button('Next Gmail page').click();
  await expect(page.getByText('Missing order email', { exact: true }).first()).toBeVisible();
  const importedMissing = responseFor('POST', '/mailbox-lookup/import');
  await button('Import this message').click();
  const missingResponse = await importedMissing;
  expect(missingResponse.ok()).toBe(true);
  const missingId = (await missingResponse.json()).data.request?.id;
  expect(missingId).toBeTruthy();
  await expect(page).toHaveURL(`${origin}/inbound-orders?recordId=${missingId}&queue=active`);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(queue.getByText('Missing order email', { exact: true })).toBeVisible();
  expect(errors).toEqual([]);
  console.log('Inbound recovery browser: paused processing, Completed filter reveal, reload, an individual reply with both order links, and page-two import.');
  }
} finally {
  await browser?.close();
  await ui.close();
}
