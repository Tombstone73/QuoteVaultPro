import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-workspace-page-width/server.mjs';

const [port, rawCases] = process.argv.slice(2);
if (!/^\d+$/.test(port)) throw new Error('Disposable proof fixture required');
const cases = JSON.parse(rawCases);
const uiPort = Number(process.env.PH_PROOF_SIDE_FIXTURE_PORT ?? 4248);
if (!Number.isInteger(uiPort) || uiPort < 1024 || uiPort > 65535) throw new Error('Invalid loopback fixture port');
const origin = 'http://127.0.0.1:' + uiPort;
const backend = 'http://127.0.0.1:' + port;
const server = await startFixture(origin, '/e2e/local-proof-files/proof-email-regression-fixture.tsx',
  ['/production/proofing', ...cases.map(c => '/orders/' + c.orderId)]);
const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const context = await browser.newContext({ serviceWorkers: 'block' });
let failedBack = false;
await context.route('**/*', async route => {
  const url = new URL(route.request().url());
  if (url.origin !== origin) return route.abort();
  if (url.pathname === '/api/auth/session') return route.fulfill({ json: { authenticated: true,
    user: { id: 'staff-proof-test', email: 'staff@example.invalid', accountType: 'INTERNAL_USER', role: 'admin',
      isAdmin: true, lastActiveOrgId: 'proof-fixture-org' } } });
  if (url.pathname === '/api/me/orgs') return route.fulfill({ json: { success: true,
    data: { orgs: [{ id: 'proof-fixture-org', name: 'Disposable proof shop', role: 'owner' }], lastActiveOrgId: 'proof-fixture-org' } } });
  if (/^\/api\/(?:proofing|orders)\b/.test(url.pathname)) {
    if (url.pathname.endsWith('/artwork-side') && route.request().postDataJSON().side === 'back' && !failedBack) {
      failedBack = true;
      return route.fulfill({ status: 503, json: { error: 'Synthetic artwork save failure' } });
    }
    return route.fulfill({ response: await route.fetch({ url: backend + url.pathname + url.search }) });
  }
  return route.continue();
});
await context.routeWebSocket(/.*/, socket => socket.close());
const page = await context.newPage();
page.setDefaultTimeout(15000);
page.on('pageerror', error => console.error('Disposable browser error:', error.message));
const savedSide = (orderId, lineId) => page.waitForResponse(r =>
  r.url().includes('/orders/' + orderId + '/line-items/' + lineId + '/') && r.url().endsWith('/artwork-side'));
const results = [];
try {
  for (const { mode, lineId, orderId, files } of cases) {
    const width = mode === 'same' ? 375 : 1440;
    await page.setViewportSize({ width, height: 850 });
    await page.goto(origin + '/production/proofing?lineItemId=' + lineId, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.getByRole('button', { name: 'Generate Proof Draft', exact: true }).first().click({ timeout: 60000 });
    const dialog = page.getByRole('dialog', { name: 'Create Artwork Proof Draft' });
    const sides = dialog.getByRole('region', { name: 'Order line artwork sides' });
    const generate = dialog.getByRole('button', { name: 'Generate Proof Draft', exact: true });
    const notes = [
      ['Customer approval-page notes', 'Check the source layout.'],
      ['Notes printed on the proof PDF', 'Inspect the proof sides.'],
      ['Internal notes', 'Staff-only proof fixture.'],
    ];
    for (const [label, value] of notes) await dialog.getByLabel(label, { exact: true }).fill(value);
    const selection = dialog.getByRole('checkbox');
    await expect(selection).toHaveCount(files.length);
    for (const checkbox of await selection.all()) await checkbox.check();
    const assertInputs = async () => {
      for (const [label, value] of notes) await expect(dialog.getByLabel(label, { exact: true })).toHaveValue(value);
      for (const checkbox of await selection.all()) await expect(checkbox).toBeChecked();
    };

    if (mode === 'same') {
      await expect(sides.getByText(/replacement-36-by-8\.pdf$/)).toBeVisible();
      await expect(sides).toContainText(/Front|Back/i);
      await expect(generate).toBeDisabled();
      const saved = savedSide(orderId, lineId);
      await sides.getByRole('button', { name: 'Use same artwork on both sides' }).click();
      const response = await saved;
      expect(response.status(), await response.text()).toBe(200);
      expect(response.request().postDataJSON()).toEqual({ side: 'both' });
      await expect(sides.getByText('Assigned to Front and Back')).toBeVisible();
    } else if (mode === 'separate') {
      await expect(sides.getByRole('combobox', { name: 'Front artwork', exact: true })).toHaveValue(files[0]);
      await expect(sides.getByRole('combobox', { name: 'Back artwork', exact: true })).toHaveValue('');
      await expect(generate).toBeDisabled();
      const failed = savedSide(orderId, lineId);
      await sides.getByRole('combobox', { name: 'Back artwork', exact: true }).selectOption(files[1]);
      expect((await failed).status()).toBe(503);
      await expect(dialog.getByText('Synthetic artwork save failure')).toBeVisible();
      await assertInputs();
      const retry = savedSide(orderId, lineId);
      await dialog.getByRole('button', { name: 'Retry artwork assignment' }).click();
      const response = await retry;
      expect(response.status(), await response.text()).toBe(200);
      expect(response.request().postDataJSON()).toEqual({ side: 'back' });
      await expect(sides.getByRole('combobox', { name: 'Front artwork', exact: true })).toHaveValue(files[0]);
      await expect(sides.getByRole('combobox', { name: 'Back artwork', exact: true })).toHaveValue(files[1]);
    } else {
      await expect(sides).toHaveCount(0);
    }
    await assertInputs();
    await expect(generate).toBeEnabled({ timeout: 25000 });
    const layout = await dialog.evaluate(node => ({
      width: node.clientWidth,
      scrollWidth: node.scrollWidth,
      overflow: [...node.querySelectorAll('*')].filter(child =>
        child.getBoundingClientRect().right > node.getBoundingClientRect().right + 1)
        .slice(0, 8).map(child => ({ tag: child.tagName, width: Math.round(child.getBoundingClientRect().width) })),
    }));
    expect(layout.scrollWidth, JSON.stringify(layout)).toBeLessThanOrEqual(layout.width + 1);
    const draft = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/line-item/' + lineId + '/versions'));
    await generate.click();
    const response = await draft;
    expect(response.status(), await response.text()).toBe(200);
    const prepared = (await response.json()).data.proofing.currentActionableProofVersion;
    expect(prepared).toMatchObject({
      status: 'draft', customerVersionNumber: null, customerMessage: notes[0][1], pdfNotes: notes[1][1], internalNotes: notes[2][1],
    });
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Draft · Not sent', { exact: true }).first()).toBeVisible();
    results.push({ mode, width, selectedFiles: files.length, notesKept: notes.length, horizontalOverflow: false });
  }
  expect(failedBack).toBe(true);
  const same = cases.find(c => c.mode === 'same');
  await page.setViewportSize({ width: 1440, height: 850 });
  await page.goto(origin + '/orders/' + same.orderId, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const expand = page.getByRole('button', { name: 'Expand line item', exact: true });
  const collapse = page.getByRole('button', { name: 'Collapse line item', exact: true });
  try {
    await expect(expand.or(collapse)).toBeVisible({ timeout: 60000 });
  } catch (error) {
    console.error((await page.locator('body').innerText()).slice(0, 1500));
    throw error;
  }
  if (await expand.isVisible()) await expand.click();
  const manage = page.getByRole('button', { name: 'Manage artwork', exact: true });
  if (await manage.isVisible()) await manage.click();
  await expect(page.getByTestId('order-use-same-artwork-both-sides')).toBeChecked();
  await expect(page.getByTestId('order-front-artwork-select')).toHaveValue(same.files[0]);
  console.log(JSON.stringify({ proofArtworkModal: results, retryAfterFailure: true, reopenedOrderDetails: true }));
} finally {
  await browser.close();
  // Vite's dependency discovery can still be closing after a failed assertion.
  let shutdownTimer;
  try {
    await Promise.race([server.close(), new Promise(resolve => { shutdownTimer = setTimeout(resolve, 5000); })]);
  } finally {
    clearTimeout(shutdownTimer);
  }
}
