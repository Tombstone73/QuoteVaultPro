import { chromium, expect } from '@playwright/test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { startFixture } from './server.mjs';

const output = 'node_modules/.cache/inbound-workflow';
const captureFile = output + '/first-parse.json';
const previewPort = 4189;
const backendPort = Number(process.argv[2]);
const live = Number.isInteger(backendPort) && backendPort >= 1024 && backendPort < 65536;
const sample = live ? { recordId: process.argv[3], before: {}, after: {} } : JSON.parse(await readFile(captureFile, 'utf8'));
const detailPath = '/' + sample.recordId;
const baseUrl = 'http://127.0.0.1:' + previewPort;
let parsed = false;
const ui = await startFixture(previewPort, undefined, async (req, res) => {
  const url = new URL(req.url, baseUrl);
  const key = req.method + ' ' + url.pathname;
  const isParse = key === 'POST ' + detailPath + '/parse';
  if (req.method !== 'GET' && !isParse && !/^POST \/(?:product-options\/[^/]+|review-line-pricing|[^/]+\/files\/[^/]+\/pdf-size-scan)$/.test(key)) {
    res.writeHead(405).end();
    return;
  }
  try {
    const alreadyParsed = live ? parsed : /(?:^|; )ph_inbound_preview=parsed(?:;|$)/.test(req.headers.cookie ?? "");
    const responses = alreadyParsed || isParse ? sample.after : sample.before;
    if (live) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const upstream = await fetch('http://127.0.0.1:' + backendPort + '/api/inbound-orders' + (url.pathname === '/' ? '' : url.pathname) + url.search, {
        method: req.method, headers: { 'Content-Type': 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined,
      });
      const body = await upstream.text();
      res.writeHead(upstream.status, { 'Content-Type': upstream.headers.get('Content-Type') ?? 'application/json' }).end(body);
      if (upstream.headers.get('Content-Type')?.includes('json')) responses[key] = { status: upstream.status, body };
      if (isParse && upstream.ok) parsed = true;
      return;
    }
    const response = responses[key] ?? sample.before[key];
    if (isParse && response?.status === 200) {
      res.setHeader("Set-Cookie", "ph_inbound_preview=parsed; Path=/api/inbound-orders; HttpOnly; SameSite=Strict");
    }
    res.writeHead(response?.status ?? 404, { 'Content-Type': 'application/json' }).end(response?.body ?? '{}');
  } catch { res.writeHead(502).end(); }
});
const previewUrl = baseUrl + '/inbound-orders?recordId=' + sample.recordId;
if (!live) {
  console.log('Synthetic first-parse playback from the PostgreSQL verification at ' + previewUrl);
} else {
  const browser = await chromium.launch({ headless: true, channel: 'chrome',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
    await page.route('**/*', route => new URL(route.request().url()).origin === baseUrl ? route.continue() : route.abort());
    await page.goto(previewUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const parse = page.getByRole('button', { name: 'Parse', exact: true }).first();
    await expect(parse).toBeVisible({ timeout: 30000 });
    const done = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/parse') && response.request().method() === 'POST', { timeout: 60000 });
    await parse.click();
    const response = await done;
    expect(response.status()).toBe(200);
    await expect(page.getByTestId('clean-po-field')).toHaveValue('', { timeout: 30000 });
    await expect(page.getByTestId('clean-source-chip-po')).toHaveCount(0);
    await expect(page.getByRole('textbox', { name: 'Job Label', exact: true })).toHaveValue('Stark Banner');
    await expect(page.getByTestId('clean-inline-quantity-input')).toHaveValue('1');
    await expect(page.getByText(/Finished size proposed from Stark Banner.pdf/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm quantity' })).toBeVisible();
    await expect(page.getByTestId('clean-line-item-header-summary')).toContainText(/48 [×x] 28/);
    await expect(page.getByTestId('clean-line-item-header-summary')).toContainText('Artwork linked');
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: output + '/first-parse.png' });
    await page.getByTestId("clean-line-item-card").first().screenshot({ path: output + "/first-parse-line.png" });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('textbox', { name: 'Job Label', exact: true })).toHaveValue('Stark Banner');
    await expect(page.getByTestId('clean-inline-quantity-input')).toHaveValue('1');
    await writeFile(captureFile, JSON.stringify(sample, null, 2));
    console.log('First Parse from the ordinary inbound workstation reached the native API. Reload kept the saved review.');
  } finally { await browser.close(); await ui.close(); }
}
