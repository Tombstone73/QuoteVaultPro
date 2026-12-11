import { chromium, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { startFixture } from './server.mjs';

const [backend, orderId, lineId, filename] = process.argv.slice(2);
const backendPort = Number(backend);
if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 || ![orderId, lineId].every(id => /^[\w-]+$/.test(id))) {
  throw new Error('Use the disposable loopback order API and fixture IDs.');
}
const origin = 'http://127.0.0.1:4199';
const files = '/api/orders/'+orderId+'/line-items/'+lineId+'/files';
const ui = await startFixture(4199, undefined, async (req, res) => {
  const url = new URL(req.url, origin);
  if (!/^\/(?:orders|artwork|uploads)(?:\/|$)/.test(url.pathname)) { res.writeHead(404).end(); return; }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch('http://127.0.0.1:'+backendPort+'/api'+url.pathname+url.search, {
      method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json' },
      body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(upstream.status, Object.fromEntries(['content-type', 'content-disposition']
      .flatMap(key => upstream.headers.has(key) ? [[key, upstream.headers.get(key)]] : [])));
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
}, '/api');

let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await page.addInitScript(() => { window.__nativeOrderAttachmentFixture = true; window.__nativeOrderArtworkFixture = true; });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  const wait = (method, suffix) => page.waitForResponse(res => res.request().method() === method
    && new URL(res.url()).pathname.startsWith(files) && new URL(res.url()).pathname.endsWith(suffix), { timeout: 15000 });
  const ok = async response => expect(response.status(), await response.text()).toBe(200);
  const open = async () => {
    await page.goto(origin+'/orders/'+orderId, { waitUntil: 'domcontentloaded' });
    const expand = page.getByRole('button', { name: 'Expand line item', exact: true });
    const collapse = page.getByRole('button', { name: 'Collapse line item', exact: true });
    await expect(expand.or(collapse)).toBeVisible({ timeout: 20000 });
    if (await expand.isVisible()) await expand.click();
    const manager = page.getByRole('button', { name: 'Manage artwork', exact: true });
    if (await manager.isVisible()) await manager.click();
    await expect(page.getByTestId('line-item-artwork-dropzone')).toBeVisible();
  };
  const qty = page.getByRole('spinbutton', { name: 'Production quantity for '+filename, exact: true });
  const remove = name => page.getByRole('button', { name: 'Remove saved artwork '+name, exact: true });
  await open();
  await expect(qty).toHaveValue('28');
  const allocation = wait('PATCH', '/artwork-allocation');
  await qty.fill('26');
  await qty.press('Tab');
  await ok(await allocation);
  await expect(page.getByTestId('artwork-allocation-summary')).toContainText('26');
  const same = page.getByTestId('order-use-same-artwork-both-sides');
  await expect(same).toBeChecked();
  const side = wait('PATCH', '/artwork-side');
  await same.click();
  await ok(await side);
  await expect(page.getByTestId('order-front-artwork-select').locator('option:checked')).toHaveText(filename);
  await open();
  await expect(qty).toHaveValue('26');
  const deleted = wait('DELETE', '');
  await remove(filename).click();
  await ok(await deleted);
  await expect(remove(filename)).toHaveCount(0);
  await open();
  await expect(remove(filename)).toHaveCount(0);

  const directName = 'Direct PDF #2.pdf';
  const pdf = await PDFDocument.create();
  pdf.addPage([288, 144]).drawText('Synthetic direct upload');
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('line-item-artwork-dropzone').getByRole('button', { name: 'Upload Artwork' }).click();
  await (await chooser).setFiles({ name: directName, mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  await expect(page.getByRole('button', { name: 'Preview '+directName, exact: true })).toBeVisible({ timeout: 15000 });
  const manageDirect = page.getByRole('button', { name: 'Manage artwork', exact: true });
  if (await manageDirect.isVisible()) await manageDirect.click();
  await expect(remove(directName)).toBeVisible();
  const directDelete = wait('DELETE', '');
  await remove(directName).click();
  await ok(await directDelete);
  await open();
  await expect(remove(directName)).toHaveCount(0);
  console.log('Browser verified inbound filename, allocation, sides, reload and removal, then uploaded and removed an ordinary PDF.');
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500));
  throw error;
} finally {
  if (browser) await browser.close();
  await ui.close();
}
