import { chromium, expect } from '@playwright/test';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createServer as createHttpServer } from 'node:http';
import path from 'node:path';
import sharp from 'sharp';

const root = process.cwd();
const webPort = 4197;
const apiPort = 4198;
const png = await sharp({ create: { width: 308, height: 300, channels: 4, background: { r: 32, g: 140, b: 210, alpha: 0.5 } } }).png().toBuffer();
const image = Buffer.concat([png, Buffer.alloc(178 * 1024 - png.length)]);
const saved = { id: 'settings-1', invoiceLogoAssetId: null, invoiceLogoUrl: null };
let uploadCount = 0;
let objectReads = 0;
let webObjectReads = 0;
let imageMode = 'available';
let failManualSave = false;
let storedBytes = image;
let storedMime = 'image/png';
const previewPath = () => `/objects/org_fixture/logo-preview.${storedMime === 'image/png' ? 'png' : 'jpg'}`;
const originalPath = () => `/objects/org_fixture/logo.${storedMime === 'image/png' ? 'png' : 'jpg'}`;
const settingsResponse = () => ({ ...saved, invoiceLogoPreviewUrl: saved.invoiceLogoAssetId ? previewPath() : null,
  invoiceLogoOriginalUrl: saved.invoiceLogoAssetId ? originalPath() : null, invoiceLogoDisplayUrl: saved.invoiceLogoAssetId ? previewPath() : null });
const apiServer = createHttpServer(async (req, res) => {
  const headers = { 'access-control-allow-origin': `http://127.0.0.1:${webPort}`, 'access-control-allow-credentials': 'true' };
  const respond = (status, data) => { res.writeHead(status, { ...headers, 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, { ...headers, 'access-control-allow-methods': 'GET,POST,PATCH,DELETE,OPTIONS', 'access-control-allow-headers': 'content-type' }); return res.end(); }
  if (req.url === '/api/company-settings' && req.method === 'GET') return respond(200, settingsResponse());
  if (req.url === '/api/company-settings/invoice-logo' && req.method === 'POST') {
    let body = ''; for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    storedBytes = Buffer.from(payload.dataBase64, 'base64');
    storedMime = payload.mimeType;
    uploadCount++;
    saved.invoiceLogoAssetId = `logo-${uploadCount}`;
    saved.invoiceLogoUrl = originalPath();
    return respond(200, { success: true, invoiceLogoAssetId: saved.invoiceLogoAssetId, invoiceLogoUrl: originalPath(), originalUrl: originalPath(), previewUrl: previewPath(), settings: settingsResponse() });
  }
  if (req.url === '/api/company-settings/invoice-logo' && req.method === 'DELETE') {
    saved.invoiceLogoAssetId = null;
    saved.invoiceLogoUrl = null;
    return respond(200, settingsResponse());
  }
  if (req.url === '/api/company-settings/settings-1' && req.method === 'PATCH') {
    let body = ''; for await (const chunk of req) body += chunk;
    if (failManualSave) return respond(503, { message: 'Save unavailable' });
    Object.assign(saved, JSON.parse(body));
    return respond(200, settingsResponse());
  }
  if (req.url === previewPath()) return respond(404, { error: 'derivative pending' });
  if (req.url === originalPath()) {
    objectReads++;
    if (imageMode === 'unauthorized') return respond(403, { error: 'access denied' });
    if (imageMode === 'missing') return respond(404, { error: 'original missing' });
    if (imageMode === 'broken') { res.writeHead(200, { ...headers, 'content-type': 'text/html' }); return res.end('<html>broken storage response</html>'); }
    res.writeHead(200, { ...headers, 'content-type': storedMime });
    return res.end(storedBytes);
  }
  respond(404, { error: 'not found' });
});
await new Promise(resolve => apiServer.listen(apiPort, '127.0.0.1', resolve));
const vite = await createServer({ configFile: false, root, envFile: false, plugins: [react(), { name: 'company-logo-page', configureServer(server) {
  server.middlewares.use(async (req, res, next) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html');
      res.end(await server.transformIndexHtml('/', '<html><body><div id="root"></div><script type="module" src="/e2e/local-company-logo/fixture.tsx"></script></body></html>'));
      return;
    }
    if (req.url?.startsWith('/objects/')) { webObjectReads++; res.setHeader('content-type', 'text/html'); res.end('<html>Vercel SPA rewrite</html>'); return; }
    next();
  });
} }], resolve: { alias: { '@': path.join(root, 'client/src'), '@shared': path.join(root, 'shared') } },
  define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify(`http://127.0.0.1:${apiPort}`), 'import.meta.env.VITE_OBJECTS_BASE_URL': JSON.stringify('') },
  server: { host: '127.0.0.1', port: webPort, strictPort: true } });
await vite.listen();
const browser = await chromium.launch({ headless: true, executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
try {
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${webPort}/`);
  await expect(page.getByText('Company Info & Branding').first()).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({ name: '308x300.png', mimeType: 'image/png', buffer: image });
  await expect(page.getByRole('status')).toHaveText('Saved and active', { timeout: 10000 });
  const immediateImage = page.getByAltText('Invoice logo preview');
  await expect(immediateImage).toHaveJSProperty('naturalWidth', 308);
  await expect(page.getByAltText('Invoice logo preview')).toHaveJSProperty('naturalWidth', 308);
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved and active', { timeout: 10000 });
  await expect(page.getByAltText('Invoice logo preview')).toHaveJSProperty('naturalWidth', 308);
  expect(webObjectReads).toBe(0);
  imageMode = 'unauthorized';
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved, but preview unavailable', { timeout: 10000 });
  imageMode = 'broken';
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved, but preview unavailable', { timeout: 10000 });
  imageMode = 'missing';
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved, but preview unavailable', { timeout: 10000 });
  imageMode = 'available';
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved and active', { timeout: 10000 });
  const oversized = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024 + 1 - png.length)]);
  await page.locator('input[type=file]').setInputFiles({ name: 'too-large.png', mimeType: 'image/png', buffer: oversized });
  await expect(page.getByRole('status')).toHaveText('Saved and active');
  expect(uploadCount).toBe(1);
  const jpeg = await sharp({ create: { width: 360, height: 240, channels: 3, background: '#224466' } }).jpeg().toBuffer();
  await page.locator('input[type=file]').setInputFiles({ name: 'logo.jpg', mimeType: 'image/jpeg', buffer: jpeg });
  await expect(page.getByRole('status')).toHaveText('Saved and active', { timeout: 10000 });
  await expect(page.getByAltText('Invoice logo preview')).toHaveJSProperty('naturalWidth', 360);
  await page.reload();
  await expect(page.getByRole('status')).toHaveText('Saved and active', { timeout: 10000 });
  await expect(page.getByAltText('Invoice logo preview')).toHaveJSProperty('naturalWidth', 360);
  await page.getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByRole('status')).toHaveText('Logo removed');
  await page.reload();
  await expect(page.getByAltText('Invoice logo preview')).toHaveCount(0);
  await page.locator('#company-display-name').fill('Unsaved edit');
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false);
  await page.getByRole('button', { name: 'Leave Company Info' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.getByRole('button', { name: 'Stay' }).click();
  await expect(page.locator('#company-display-name')).toHaveValue('Unsaved edit');
  await page.getByRole('button', { name: 'Leave Company Info' }).click();
  await page.getByRole('button', { name: 'Save and Leave' }).click();
  await expect(page.getByText('Other page')).toBeVisible();
  expect(saved.companyDisplayName).toBe('Unsaved edit');
  await page.goto(`http://127.0.0.1:${webPort}/`);
  await page.locator('#company-display-name').fill('Another unsaved edit');
  failManualSave = true;
  await page.getByRole('button', { name: 'Leave Company Info' }).click();
  await page.getByRole('button', { name: 'Save and Leave' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.locator('#company-display-name')).toHaveValue('Another unsaved edit');
  await page.getByRole('button', { name: 'Discard Changes' }).click();
  await expect(page.getByText('Other page')).toBeVisible();
  expect(saved.companyDisplayName).toBe('Unsaved edit');
  console.log(JSON.stringify({ passed: true, uploadCount, objectReads, webObjectReads, pngBytes: image.length, pngSize: '308x300', jpegSize: '360x240', checks: ['immediate PNG preview', 'missing derivative fallback', 'auto-save and refresh', 'unauthorized read', 'broken storage response', 'missing original', 'oversized rejection', 'JPEG replace and refresh', 'remove and refresh', 'beforeunload', 'Stay', 'Save and Leave', 'failed save retains draft', 'Discard Changes'] }));
} finally { await browser.close(); await vite.close(); await new Promise(resolve => apiServer.close(resolve)); }
