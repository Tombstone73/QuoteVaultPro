import { chromium, expect } from '@playwright/test';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { server } from './server.mjs';

const origin = 'http://127.0.0.1:4198';
const snapshot = JSON.parse(await readFile('node_modules/.cache/proof-browser-data.json', 'utf8'));
const captureDir = process.env.PH_INLINE_PROOF_CAPTURE_DIR;
const baseline = process.argv.includes('--before');
if (captureDir) await mkdir(captureDir, { recursive: true });

const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.HelveticaBold);
const pageOne = pdf.addPage([612, 792]);
pageOne.drawText('SYNTHETIC PROOF / JOB SHEET', { x: 50, y: 708, size: 24, font });
const artwork = pdf.addPage([36 * 72, 8 * 72]);
const navy = rgb(0.055, 0.17, 0.30);
artwork.drawRectangle({ x: 30, y: 30, width: 2532, height: 516, color: navy });
artwork.drawText('SHOP PROOF    /    36 x 8 IN', { x: 95, y: 257, size: 116, font, color: rgb(1, 1, 1) });
artwork.drawText('FAR EDGE', { x: 2210, y: 257, size: 52, font, color: rgb(1, 1, 1) });
artwork.drawRectangle({ x: 20, y: 20, width: 2552, height: 536, borderWidth: 4, borderColor: rgb(1, 0, 1) });
const pageThree = pdf.addPage([612, 792]);
pageThree.drawText('SYNTHETIC PROOF / NOTES', { x: 50, y: 708, size: 24, font });
const bytes = Buffer.from(await pdf.save());

const browser = await chromium.launch({ channel: 'chrome', headless: true,
  args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
const observations = [];
try {
  for (const { width, height, label } of [
    { width: 1600, height: 1460, label: 'desktop' },
    { width: 780, height: 1460, label: 'narrow' },
  ]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1, serviceWorkers: 'block' });
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname.endsWith('/file/content') || /^\/api\/artwork\/file-records\/[^/]+\/content$/.test(url.pathname)) {
        return route.fulfill({ contentType: 'application/pdf', body: bytes });
      }
      return route.continue();
    });
    await page.goto(origin + '/production/proofing?lineItemId=' + snapshot.detail.lineItemId,
      { waitUntil: 'domcontentloaded', timeout: 90000 });
    const stage = page.getByRole('region', { name: 'PDF page viewport' });
    const viewer = stage.locator('xpath=../../..');
    const canvas = stage.getByTestId('attachment-viewer-pdf-canvas');
    const control = title => viewer.getByTitle(title, { exact: true });
    const size = () => canvas.evaluate(el => el.getBoundingClientRect().width);
    await expect(canvas).toBeVisible({ timeout: 45000 });
    await expect.poll(size).toBeGreaterThan(60);
    const measured = () => stage.evaluate(node => {
      const canvas = node.querySelector('canvas');
      const pane = node.getBoundingClientRect(), bounds = canvas.getBoundingClientRect();
      const style = getComputedStyle(node);
      return {
        top: bounds.top - pane.top - node.clientTop,
        left: bounds.left - pane.left - node.clientLeft,
        right: pane.left + node.clientLeft + node.clientWidth - bounds.right,
        padding: parseFloat(style.paddingTop),
        width: bounds.width, height: bounds.height, clientWidth: node.clientWidth, clientHeight: node.clientHeight,
        scrollLeft: node.scrollLeft, scrollTop: node.scrollTop,
        maxLeft: node.scrollWidth - node.clientWidth, maxTop: node.scrollHeight - node.clientHeight,
      };
    });
    const topEdge = async () => {
      await expect.poll(async () => {
        const { top, padding } = await measured();
        return Math.abs(top - padding);
      }).toBeLessThanOrEqual(1);
    };
    const waitForArtwork = () => expect.poll(() => canvas.evaluate(node =>
      Math.abs(node.width / node.height - 4.5))).toBeLessThan(0.14);
    if (!baseline) await topEdge();
    await control('Next page').click();
    await expect(control('Current page')).toHaveText('Page 2/3');
    await waitForArtwork();
    const fitted = await measured();
    if (!baseline) {
      await topEdge();
      if (fitted.maxLeft === 0) expect(Math.abs(fitted.left - fitted.right)).toBeLessThanOrEqual(1);
      else expect(Math.abs(fitted.left - fitted.padding)).toBeLessThanOrEqual(1);
    }
    if (captureDir) await viewer.screenshot({ path: join(captureDir, 'proof-page2-' + label + (baseline ? '-before-fit.png' : '-after-fit.png')) });
    await control('Actual size').click();
    await expect(control('Actual size')).toHaveText('100%');
    await expect.poll(size).toBe(2592);
    const actual = await measured();
    if (!baseline) {
      await topEdge();
      expect(Math.abs(actual.left - actual.padding)).toBeLessThanOrEqual(1);
      const hasTrim = () => canvas.evaluate(el => {
        const pixel = el.getContext('2d').getImageData(30, 20, 1, 1).data;
        return pixel[0] > 220 && pixel[1] < 80 && pixel[2] > 220;
      });
      await expect.poll(hasTrim).toBe(true);
    }
    if (captureDir) await viewer.screenshot({ path: join(captureDir, 'proof-page2-' + label + (baseline ? '-before-100.png' : '-after-100.png')) });
    observations.push({ label, fitTop: fitted.top, actualTop: actual.top, padding: actual.padding, actualCanvas: [actual.width, actual.height], viewport: [actual.clientWidth, actual.clientHeight] });

    if (!baseline) {
      await control('Fit width').click();
      await expect.poll(size).toBeLessThan(2592);
      await topEdge();
      await control('Zoom in').click();
      await expect.poll(size).toBeGreaterThan(fitted.width);
      await topEdge();
      const zoomed = await size();
      await control('Zoom out').click();
      await expect.poll(size).toBeLessThan(zoomed);
      await topEdge();
      await control('Fit page').click();
      await expect(control('Current page')).toHaveText('Page 2/3');
      await topEdge();
      await control('Actual size').click();
      await expect.poll(size).toBe(2592);
      await stage.scrollIntoViewIfNeeded();
      const box = await stage.boundingBox();
      if (!box) throw new Error('Missing PDF viewport');
      const x1 = box.x + box.width * 0.15, x2 = box.x + box.width * 0.85;
      const y = Math.max(0, box.y) + Math.min(170, box.height / 2);
      const drag = async (from, to) => {
        await page.mouse.move(from, y);
        await page.mouse.down();
        await page.mouse.move(to, y, { steps: 1 });
        await page.mouse.up();
      };
      const far = (await measured()).maxLeft;
      const strokes = Math.ceil(far / (x2 - x1)) + 1;
      for (let i = 0; i < strokes; i++) await drag(x2, x1);
      await expect.poll(async () => (await measured()).scrollLeft).toBeGreaterThanOrEqual(far - 1);
      expect(Math.abs((await measured()).right - actual.padding)).toBeLessThanOrEqual(1);
      // Zooming an inspection in place retains the deliberately panned position.
      await control('Zoom in').click();
      await expect.poll(size).toBe(3240);
      expect((await measured()).scrollLeft).toBeGreaterThanOrEqual(far - 1);
      const max = (await measured()).maxLeft;
      for (let i = 0; i < Math.ceil(max / (x2 - x1)) + 1; i++) await drag(x1, x2);
      await expect.poll(async () => (await measured()).scrollLeft).toBe(0);
      await topEdge();

      await control('Zoom in').click();
      await expect.poll(size).toBe(4050);
      await control('Zoom in').click();
      await expect.poll(size).toBeGreaterThan(5000);
      await control('Previous page').click();
      await expect(control('Current page')).toHaveText('Page 1/3');
      await expect.poll(async () => { const { width, height } = await measured(); return width / height; }).toBeLessThan(1);
      await stage.evaluate(node => { node.scrollTop = node.scrollHeight; });
      expect((await measured()).scrollTop).toBeGreaterThan(0);
      await control('Next page').click();
      await waitForArtwork();
      expect((await measured()).maxTop).toBeGreaterThan(0);
      await topEdge();
      await control('Next page').click();
      await expect(control('Current page')).toHaveText('Page 3/3');
      await expect.poll(async () => { const { width, height } = await measured(); return width / height; }).toBeLessThan(1);
      await topEdge();
    }
    await page.close();
  }
  console.log(JSON.stringify({ baseline, observations }));
} finally {
  await browser.close();
  let timer;
  try { await Promise.race([server.close(), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
  finally { clearTimeout(timer); }
}
