import { chromium, expect } from '@playwright/test';
import { startFixture } from './server.mjs';

const origin = 'http://127.0.0.1:4261';
const id = 'qa-shipment-draft';
const orderId = 'qa-ship-order';
const packageId = 'qa-ship-box';
const path = '/fulfillment/shipments/' + id;
const apiPath = '/api' + path;
const revision = attempt => new Date(Date.UTC(2026, 10, 25, 12, 0, attempt)).toISOString();
const destination = { name: 'Receiving', company: 'Synthetic Customer', address1: '123 Test Street',
  address2: null, city: 'Austin', state: 'TX', postalCode: '78701', country: 'US', phone: '512-555-0100', email: null };
let shipment = {
  id, shipmentReference: 'QA-SHIP-01', orderId, primaryOrderId: orderId, scope: 'SINGLE_ORDER',
  status: 'DRAFT', packingMode: 'simple_verified_packing', carrier: 'UPS', serviceLevel: null,
  trackingNumber: null, carrierShipmentId: null, shipDate: '2026-11-25', internalNotes: null,
  boxCount: 1, createdAt: revision(0), updatedAt: revision(0), shippingContext: {
    version: 1, source: 'order', sourceOrderId: orderId, destination, blindShipping: false, blindSender: null,
  },
  packages: [{ id: packageId, packageReference: 'QA-SHIP-01-P1', ordinal: 1, upsPackagingType: '02',
    weightLbs: '1', dimLengthIn: '10', dimWidthIn: '8', dimHeightIn: '4', notes: null }],
  orders: [{ shipmentOrderId: 'qa-order-link', orderId, orderNumber: 'QA-ORDER-1', customerName: 'Synthetic Customer' }],
  items: [{ id: 'qa-alloc', orderId, orderLineItemId: 'qa-line', quantity: 2, packageId }],
  lineAvailability: [{ orderLineItemId: 'qa-line', orderedQuantity: 2, readyQuantity: 2,
    shippedQuantity: 0, remainingQuantity: 2, reservedHere: 2, reservedElsewhere: 0 }],
};
const rate = { optionId: 'qa-ground', serviceCode: '03', serviceName: 'UPS Ground', currency: 'USD',
  total: '18.75', negotiated: false, estimatedArrival: null };
const fixture = await startFixture(origin, '/e2e/local-workspace-tabs/app-fixture.tsx', [path]);
const saves = [];
const rateRequests = [];
const otherShipmentWrites = [];
let release;
const delayed = new Promise(resolve => { release = resolve; });
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome', executablePath: process.env.WORKSPACE_FIXTURE_CHROME });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const method = route.request().method();
    if (url.pathname === apiPath && method === 'GET') return route.fulfill({ json: shipment });
    if (url.pathname === apiPath && method === 'PATCH') {
      const body = route.request().postDataJSON();
      const attempt = saves.push(body);
      if (attempt === 1) await delayed;
      const { packages, expectedUpdatedAt, clientRequestId, ...header } = body;
      expect(expectedUpdatedAt).toBe(shipment.updatedAt);
      expect(clientRequestId).toBeTruthy();
      shipment = { ...shipment, ...header, updatedAt: revision(attempt), packages: shipment.packages.map(pkg => {
        const patch = packages.find(item => item.id === pkg.id);
        return { ...pkg, weightLbs: String(patch.weightLbs), dimLengthIn: String(patch.dims.length),
          dimWidthIn: String(patch.dims.width), dimHeightIn: String(patch.dims.height),
          upsPackagingType: patch.upsPackagingType, notes: patch.notes };
      }) };
      return route.fulfill({ json: shipment });
    }
    if (url.pathname === apiPath + '/ups-rates' && method === 'POST') {
      rateRequests.push({ request: route.request().postDataJSON(), savedRevision: shipment.updatedAt });
      return route.fulfill({ json: { rates: [rate], quoteId: 'qa-rate', environment: 'test',
        expiresAt: new Date(Date.now() + 900_000).toISOString() } });
    }
    if (url.pathname.startsWith(apiPath + '/') && method !== 'GET') {
      otherShipmentWrites.push([method, url.pathname]);
      return route.abort();
    }
    if (url.pathname === apiPath + '/ups-payer') return route.fulfill({ json: { mode: 'company' } });
    if (url.pathname === apiPath + '/ups-labels' || url.pathname === apiPath + '/ups-customer-charges') {
      return route.fulfill({ json: [] });
    }
    if (url.pathname === '/api/fulfillment/ups-environment') return route.fulfill({ json: { mode: 'test' } });
    if (url.pathname === '/api/orders/' + orderId) return route.fulfill({ json: { id: orderId, orderNumber: 'QA-ORDER-1' } });
    if (url.pathname === '/api/fulfillment/orders/' + orderId) {
      return route.fulfill({ json: { lineItems: [{ id: 'qa-line', productName: 'Synthetic print', production: {
        productionRequired: true, productionCompleteQuantity: 2, orderedQuantity: 2, remainingQuantity: 2,
      }, artwork: [] }] } });
    }
    return route.continue();
  });

  await page.goto(origin + path, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const weight = page.getByLabel('Weight (lbs)', { exact: true });
  const getRates = page.getByRole('button', { name: 'Get UPS Rates', exact: true });
  await expect(weight).toHaveValue('1', { timeout: 60000 });
  await expect(getRates).toBeEnabled();
  await weight.fill('2');
  await expect.poll(() => saves.length).toBe(1);
  expect(saves[0].packages[0].weightLbs).toBe(2);
  await weight.fill('3');
  await getRates.click();
  expect(saves).toHaveLength(1);
  expect(rateRequests).toHaveLength(0);

  release();
  await expect.poll(() => rateRequests.length).toBe(1);
  expect(saves).toHaveLength(2);
  expect(saves[1].clientRequestId).not.toBe(saves[0].clientRequestId);
  expect(saves[1].expectedUpdatedAt).toBe(revision(1));
  expect(rateRequests[0]).toMatchObject({ savedRevision: revision(2), request: { packages: [{ id: packageId, weightLbs: 3 }] } });
  await expect(weight).toHaveValue('3');
  const estimate = page.getByRole('radio', { name: 'Select UPS Ground USD 18.75 estimate' });
  await expect(estimate).toBeEnabled();
  await page.getByLabel('Package notes: QA-SHIP-01-P1').fill('Leave upright');
  await expect.poll(() => shipment.packages[0].notes).toBe('Leave upright');
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
  await expect(estimate).toBeEnabled();
  await page.getByLabel('UPS package type: QA-SHIP-01-P1').selectOption('21');
  await expect.poll(() => shipment.packages[0].upsPackagingType).toBe('21');
  await expect(estimate).toBeDisabled();
  expect(rateRequests).toHaveLength(1);
  expect(otherShipmentWrites).toEqual([]);
  console.log('PASS Shipment editor: autosave, delayed write and latest revision, flush before synthetic rates, notes preserve rates, and package changes invalidate rates');
} finally {
  release();
  await browser?.close();
  await fixture.close();
}
