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
  await page.goto(`${origin}/inbound-orders?recordId=${parentId}`, { waitUntil: 'domcontentloaded', timeout: 60_000 });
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
} finally {
  await browser?.close();
  await ui.close();
}
