import { expect as playwrightExpect } from '@playwright/test';
import { fixtureOrigin, openLoopbackBrowser } from '../local-inbound-workflow/loopback-browser.mjs';
import { startFixture } from '../local-inbound-workflow/server.mjs';

const server = await startFixture(Number(new URL(fixtureOrigin).port), '/e2e/local-invoice-discovery/fixture.tsx');
// The loopback check exercises a fixed source tree. Disable hot reload so
// activity in neighboring worktrees cannot interrupt the browser navigation.
await server.watcher.close();
const expect = playwrightExpect.configure({ timeout: 30000 });
let browser, page;
try {
  const session = await openLoopbackBrowser();
  browser = session.browser;
  page = session.page;
  page.on('pageerror', error => console.error('Invoice fixture page error:', error.message));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().startsWith(fixtureOrigin + '/')) {
      console.error('Invoice fixture HTTP error:', response.status(), new URL(response.url()).pathname);
    }
  });
  await page.goto(fixtureOrigin + '/', { waitUntil: 'commit' });
  await expect(page.getByRole('link', { name: 'Accounting invoices fixture' })).toBeVisible({ timeout: 120000 });
  const importedTitle = 'BRAVES LETTERS CUT TO SHAPE';
  const reference = 'Braves Letters and cheer circl';
  const importedRow = page.getByRole('row').filter({ hasText: '16529' });
  const nativeRow = page.getByRole('row').filter({ hasText: '11111' });
  await expect(importedRow.getByText(importedTitle, { exact: true })).toHaveAttribute('title', importedTitle);
  await expect(importedRow.getByText(reference, { exact: true })).toHaveAttribute('title', reference);
  await expect(nativeRow.getByText('Native Order Label')).toBeVisible();
  const globalListSearch = page.getByPlaceholder(/search invoice, customer/i);
  await globalListSearch.fill('Cheer Circles');
  await expect(nativeRow).toHaveCount(0);
  await expect(importedRow).toBeVisible();

  await page.getByRole('link', { name: 'Customer invoices fixture' }).click();
  await expect(importedRow.getByText(importedTitle, { exact: true })).toHaveAttribute('title', importedTitle);
  await expect(nativeRow.getByText('Native PO', { exact: true })).toBeVisible();
  await page.getByLabel('Search customer invoices').fill('Cheer Circles');
  await expect(nativeRow).toHaveCount(0);
  await expect(importedRow.getByText(reference, { exact: true })).toBeVisible();

  await page.keyboard.press('Control+k');
  const shortcut = page.getByPlaceholder('Search... (Ctrl+K)');
  await expect(shortcut).toBeFocused();
  await shortcut.fill('Cheer Circles');
  await page.getByRole('button', { name: /Invoice 16529/ }).click();
  const identity = page.getByRole('definition').filter({ hasText: importedTitle });
  await expect(identity).toBeVisible();
  const summary = page.getByLabel('Imported invoice references');
  await expect(summary.getByText(reference, { exact: true })).toHaveCount(1);
  await expect(page.getByText('Double Sided Cheer Circles', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Reference Source', { exact: true })).toBeVisible();
  console.log('PASS synthetic Chromium invoice tables, later-line search, Ctrl+K, and staff detail');
} catch (error) {
  if (page) {
    console.error('Invoice fixture page:', await page.evaluate(() => ({
      state: document.readyState,
      moduleCount: performance.getEntriesByType('resource').length,
      body: document.body?.innerText.slice(0, 1400),
    })).catch(() => undefined));
  }
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
