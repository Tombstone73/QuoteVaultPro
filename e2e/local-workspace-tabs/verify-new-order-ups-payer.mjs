import { chromium, expect } from '@playwright/test';
import { startFixture } from '../local-workspace-page-width/server.mjs';

const port = 4246;
const origin = `http://127.0.0.1:${port}`;
const server = await startFixture(origin, '/e2e/local-workspace-tabs/fixture.tsx', ['/orders/new']);
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const active = page.locator('[data-workspace-active="true"][role="tabpanel"]');
  await page.goto(`${origin}/orders/new`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
  await expect(active.getByTestId('order-entry-workspace')).toBeVisible({ timeout: 60_000 }).catch(error => {
    if (pageErrors.length) console.error(pageErrors);
    throw error;
  });
  await page.keyboard.press('Escape');

  // Stop the request in the browser and return a definite pre-commit rejection
  // so the same real draft can be submitted after each transition.
  await page.evaluate(() => {
    const fetchFixture = window.fetch.bind(window);
    window.orderPayerSubmissions = [];
    window.orderPayerAuthChecks = 0;
    window.fetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.origin);
      if (url.pathname === '/api/auth/session') window.orderPayerAuthChecks++;
      if (url.pathname !== '/api/orders' || init?.method !== 'POST') return fetchFixture(input, init);
      window.orderPayerSubmissions.push(JSON.parse(init.body));
      return Response.json({ code: 'ORDER_VALIDATION_ERROR', message: 'Synthetic order captured' }, { status: 422 });
    };
  });

  await active.getByLabel('PO #', { exact: true }).fill('UPS-FIXTURE');
  await active.getByRole('combobox').filter({ hasText: 'Search customers...' }).click();
  await active.getByText('Synthetic buyer', { exact: true }).last().click();
  await active.getByRole('combobox', { name: 'Add Product' }).click();
  await active.getByText('Yard Signs 24x18', { exact: true }).last().click();

  const method = active.getByRole('combobox', { name: 'Fulfillment method', exact: true });
  const chooseMethod = async name => {
    await method.click();
    await page.getByRole('option', { name, exact: true }).click();
    await expect(method).toHaveText(name);
  };
  const carrier = active.getByLabel('Preferred Shipping Carrier');
  const payer = active.getByLabel('Bill UPS Transportation To');
  const fee = label => active.locator('label').filter({ hasText: new RegExp(`^${label}$`) });
  const submit = active.getByRole('button', { name: 'Create Order', exact: true });
  const submissions = () => page.evaluate(() => window.orderPayerSubmissions);
  async function submitDraft(expected) {
    const count = (await submissions()).length;
    await submit.click();
    await expect.poll(async () => (await submissions()).length).toBe(count + 1);
    const body = (await submissions()).at(-1);
    expect(body).toMatchObject({ shippingMethod: expected.method, shippingCents: expected.fee });
    expect(body.carrier).toBe(expected.carrier);
    expect(body.upsPayer).toEqual(expected.payer);
    await expect(submit).toBeEnabled();
  }

  await expect(method).toHaveText('Pickup');
  await expect(payer).toHaveCount(0);
  await chooseMethod('Ship');
  await expect(carrier).toHaveValue('Not Specified');
  await expect(payer).toHaveCount(0);
  await carrier.selectOption('UPS');
  await expect(payer).toHaveValue('company');
  await expect(fee('Shipping Price')).toBeVisible();
  const shippingPrice = fee('Shipping Price').locator('..').locator('input');
  await shippingPrice.fill('14.25');
  await shippingPrice.blur();
  await submitDraft({ method: 'ship', fee: 1425, carrier: 'UPS' });

  await payer.selectOption('customer');
  const accountHolder = active.getByLabel('UPS account holder');
  const account = active.getByLabel('UPS account number', { exact: true });
  await expect(accountHolder).toHaveValue('third_party');
  await expect(fee('Separate handling charge').locator('..').locator('input')).toHaveValue('14.25');
  const beforeInvalid = (await submissions()).length;
  const beforeAuthChecks = await page.evaluate(() => window.orderPayerAuthChecks);
  await submit.click();
  expect(await page.evaluate(() => window.orderPayerAuthChecks)).toBe(beforeAuthChecks);
  expect(await submissions()).toHaveLength(beforeInvalid);
  await account.fill('ABC123');
  await active.getByLabel('Account billing ZIP / postal code', { exact: true }).fill('46201');
  await expect(active.getByLabel('Account billing country', { exact: true })).toHaveValue('US');
  const payerDetails = { accountNumber: 'ABC123', postalCode: '46201', country: 'US' };
  await submitDraft({ method: 'ship', fee: 1425, carrier: 'UPS', payer: { mode: 'third_party', ...payerDetails } });
  await accountHolder.selectOption('receiver');
  await submitDraft({ method: 'ship', fee: 1425, carrier: 'UPS', payer: { mode: 'receiver', ...payerDetails } });

  await carrier.selectOption('FedEx');
  await expect(payer).toHaveCount(0);
  await expect(fee('Shipping Price')).toBeVisible();
  await submitDraft({ method: 'ship', fee: 1425, carrier: 'FedEx' });
  await carrier.selectOption('UPS');
  await expect(accountHolder).toHaveValue('receiver');
  await expect(account).toHaveValue('ABC123');
  await expect(fee('Separate handling charge')).toBeVisible();

  await chooseMethod('Deliver');
  await expect(carrier).toHaveCount(0);
  await expect(payer).toHaveCount(0);
  await expect(fee('Delivery Fee')).toBeVisible();
  await submitDraft({ method: 'deliver', fee: 1425 });
  await chooseMethod('Pickup');
  await expect(payer).toHaveCount(0);
  await expect(fee('Delivery Fee')).toHaveCount(0);
  await submitDraft({ method: 'pickup', fee: null });
  await chooseMethod('Ship');
  await expect(carrier).toHaveValue('UPS');
  await expect(account).toHaveValue('ABC123');
  await payer.selectOption('company');
  await expect(account).toHaveCount(0);
  await expect(fee('Shipping Price')).toBeVisible();
  await submitDraft({ method: 'ship', fee: null, carrier: 'UPS' });
  console.log('PASS /orders/new: payer eligibility, fee labels and draft values, input validation, and intercepted order payloads');
} catch (error) {
  console.error(error.stack ?? error);
  process.exitCode = 1;
} finally {
  await browser?.close();
  await server.close();
}
