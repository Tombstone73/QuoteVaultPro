import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const backendPort = Number(process.argv[2]);
const recordId = process.argv[3];
if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 || !/^[\w-]+$/.test(recordId ?? '')) {
  throw new Error('Use a disposable loopback inbound API and fixture record.');
}
const port = 4199;
const origin = `http://127.0.0.1:${port}`;
const source = `${origin}/inbound-orders?recordId=${recordId}`;
const ui = await startFixture(port, undefined, async (req, res) => {
  const url = new URL(req.url, origin);
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(`http://127.0.0.1:${backendPort}/api/inbound-orders${url.pathname === '/' ? '' : url.pathname}${url.search}`, {
      method: req.method, headers: { 'content-type': 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
});
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await page.addInitScript(() => { window.__nativeInboundFixture = true; });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  const goToEmail = () => page.goto(source, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const docs = page.getByTestId('clean-source-documents');
  const links = docs.getByRole('region', { name: 'Orders and PO drafts for this email' });
  const line = page.getByTestId('clean-line-item-card');
  const expectResponse = (method, ending) => page.waitForResponse(response =>
    response.request().method() === method && new URL(response.url()).pathname.endsWith(ending), { timeout: 35000 });
  const valid = async response => expect(response.ok(), await response.text()).toBe(true);

  await goToEmail();
  for (const [index, row] of [
    { po: '45101', name: 'North Graphic', quantity: '7', artwork: 'North-artwork.pdf' },
    { po: '45102', name: 'South Graphic', quantity: '12', artwork: 'South-artwork.pdf' },
  ].entries()) {
    await docs.getByRole('button', { name: 'PO', exact: true }).click();
    const actions = docs.getByRole('button', { name: 'Create order from this PO', exact: true });
    await expect(actions).toHaveCount(2 - index, { timeout: 15000 });
    const opened = expectResponse('POST', '/purchase-order-reviews');
    const parsed = expectResponse('POST', '/parse');
    await actions.first().click();
    await valid(await opened);
    await valid(await parsed);
    await expect(page.getByTestId('clean-po-field')).toHaveValue(row.po, { timeout: 20000 });
    await expect(page.getByRole('textbox', { name: 'Job Label', exact: true })).toHaveValue(row.name);
    await expect(page.getByTestId('clean-inline-quantity-input')).toHaveValue(row.quantity);
    const expand = line.getByRole('button', { name: 'Expand line item' });
    if (await expand.count()) await expand.click();
    await line.getByTestId('clean-inline-artwork-select').selectOption({ label: row.artwork });
    // The disposable catalog product deliberately has no price. Enter a staff
    // price through the normal editor and keep canonical readiness in force.
    await line.getByRole('button', { name: 'Edit unit price', exact: true }).first().click();
    const price = line.getByRole('textbox', { name: 'Unit price override', exact: true });
    await price.fill('1.25');
    await price.press('Tab');

    if (index === 0) {
      const saved = expectResponse('PUT', '/review-draft');
      await page.getByRole('button', { name: 'Save Draft', exact: true }).click();
      await valid(await saved);
      await docs.getByRole('button', { name: 'Back to source email' }).click();
      await links.getByRole('button', { name: 'Resume draft', exact: true }).click();
      await expect(page.getByTestId('clean-po-field')).toHaveValue(row.po);
      await expect(line.getByTestId('clean-line-item-header-summary')).toContainText('Artwork linked');
      if (await expand.count()) await expand.click();
      await expect(line.getByTestId('clean-inline-artwork-select').getByRole('option', { name: row.artwork + ' — assigned' })).toHaveCount(1);
    }
    const create = page.getByRole('button', { name: 'Create Order', exact: true });
    await expect(create, await page.getByTestId('clean-workstation-panel').innerText()).toBeEnabled({ timeout: 12000 });
    const created = expectResponse('POST', '/create-order');
    await create.click();
    await valid(await created);
    await expect(links.getByRole('link')).toHaveCount(index + 1, { timeout: 15000 });
    await expect(links.getByRole('listitem').filter({ hasText: `PO ${row.po}.pdf` }).getByRole('link')).toBeVisible();
    await goToEmail();
    await expect(links.getByRole('link')).toHaveCount(index + 1);
  }
  console.log('Browser: selected each original PO, preserved the first saved draft on reopen, assigned stored artwork, and saw both native Order links after reload.');
} finally {
  if (browser) await browser.close();
  await ui.close();
}
