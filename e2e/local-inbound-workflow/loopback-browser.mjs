import { chromium } from '@playwright/test';

const port = Number(process.env.INBOUND_QA_PORT ?? 4187);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid loopback fixture port');
export const fixtureOrigin = 'http://127.0.0.1:' + port;

export async function openLoopbackBrowser() {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROME ? { executablePath: process.env.PLAYWRIGHT_CHROME } : { channel: 'chrome' }),
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  const page = await browser.newPage({ viewport: { width: Number(process.env.INBOUND_QA_WIDTH ?? 1440), height: 900 }, serviceWorkers: 'block' });
  await page.route('**/*', route => new URL(route.request().url()).origin === fixtureOrigin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  return { browser, page };
}
