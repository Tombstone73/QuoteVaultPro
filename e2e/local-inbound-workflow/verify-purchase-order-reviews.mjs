import { chromium, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { startFixture } from './server.mjs';

const backendPort = Number(process.argv[2]);
const recordId = process.argv[3];
const revisionEmailId = process.argv[4];
if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 || !/^[\w-]+$/.test(recordId ?? '')) {
  throw new Error('Use a disposable loopback inbound API and fixture record.');
}
const port = 4199;
const origin = `http://127.0.0.1:${port}`;
const source = `${origin}/inbound-orders?recordId=${recordId}`;
const staffNote = 'QA PRIVATE: protect the printed face.\nKeep this with the North line only.';
const ui = await startFixture(port, undefined, async (req, res) => {
  const url = new URL(req.url, origin);
  if (!/^\/(?:inbound-orders|orders|artwork)(?:\/|$)/.test(url.pathname)) { res.writeHead(404).end(); return; }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch(`http://127.0.0.1:${backendPort}/api${url.pathname}${url.search}`, {
      method: req.method, headers: { 'content-type': 'application/json' }, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    const headers = Object.fromEntries(['content-type', 'content-disposition']
      .flatMap(key => upstream.headers.has(key) ? [[key, upstream.headers.get(key)]] : []));
    res.writeHead(upstream.status, headers);
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
}, '/api');
let browser;
try {
  browser = await chromium.launch({ headless: true, channel: 'chrome',
    args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await page.addInitScript(() => { window.__nativeInboundFixture = true; window.__nativeOrderAttachmentFixture = true; });
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.routeWebSocket(/.*/, socket => socket.close());
  const goToEmail = () => page.goto(source, { waitUntil: 'domcontentloaded', timeout: 60000 });
  const docs = page.getByTestId('clean-source-documents');
  const queue = page.getByTestId('clean-inbound-queue');
  const queueRow = queue.getByRole('button', { name: /Two separate purchases/ });
  const remainingPOs = queueRow.locator('..').getByTestId('pending-queue-po');
  const queueStatus = async (value, clearSearch = false) => {
    await queue.getByRole('button', { name: 'Open Clean View queue filters' }).click();
    await page.getByLabel('Clean queue status filter').selectOption(value);
    if (clearSearch) await page.getByPlaceholder('Search queue').fill('');
    await page.keyboard.press('Escape');
  };
  const links = docs.getByRole('region', { name: 'Orders and PO drafts for this email' });
  const line = page.getByTestId('clean-line-item-card');
  const expectResponse = (method, ending) => page.waitForResponse(response =>
    response.request().method() === method && new URL(response.url()).pathname.endsWith(ending), { timeout: 35000 });
  const valid = async response => expect(response.ok(), await response.text()).toBe(true);

  const orders = [];
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const customerPurchaseOrders = page.getByRole('list', { name: 'Customer purchase orders' });
  async function verifyOriginal(row, filename) {
    await expect(row.getByText(filename, { exact: true })).toBeVisible();
    await expect(row).toContainText('Attached');
    const original = page.waitForResponse(response =>
      /\/api\/artwork\/file-records\/[^/]+\/content$/.test(new URL(response.url()).pathname)
      && new URL(response.url()).searchParams.get('variant') === 'original' && response.ok());
    await row.getByRole('button', { name: 'Open', exact: true }).click();
    const viewer = page.getByRole('dialog');
    await expect(viewer).toBeVisible();
    const openedDigest = digest(await (await original).body());
    const downloaded = page.waitForEvent('download');
    await viewer.getByRole('button', { name: 'Download', exact: true }).click();
    const download = await downloaded;
    expect(download.suggestedFilename()).toBe(filename);
    expect(digest(await readFile(await download.path()))).toBe(openedDigest);
    await page.keyboard.press('Escape');
    await expect(viewer).toHaveCount(0);
    return openedDigest;
  }

  await goToEmail();
  await queueStatus('active');
  await expect(queueRow).toContainText('2 POs remaining');
  for (const [index, row] of [
    { po: '45101', filename: 'PO 45101.pdf', name: 'North Graphic', quantity: '7', artwork: 'North-artwork.pdf' },
    { po: '', filename: 'South PO.pdf', name: 'South Graphic', quantity: '12', artwork: 'South-artwork.pdf' },
  ].entries()) {
    await docs.getByRole('button', { name: 'PO', exact: true }).click();
    const actions = docs.getByRole('button', { name: 'Create order from this PO', exact: true });
    await expect(actions).toHaveCount(2 - index, { timeout: 15000 });
    const opened = expectResponse('POST', '/purchase-order-reviews');
    const parsed = expectResponse('POST', '/parse');
    if (index === 0) await actions.first().click();
    else await queue.getByTestId('pending-queue-po').filter({ hasText: row.filename })
      .getByRole('button', { name: 'Create order from this PO', exact: true }).click();
    await valid(await opened);
    await valid(await parsed);
    await expect(page.getByTestId('clean-po-field')).toHaveValue(row.po, { timeout: 20000 });
    await expect(page.getByRole('textbox', { name: 'Job Label', exact: true })).toHaveValue(row.name);
    const workstation = page.getByTestId('clean-workstation-panel');
    await expect(workstation.getByRole('button', { name: 'Change customer', exact: true })).toBeVisible();
    await expect(workstation.getByRole('button', { name: 'Change contact', exact: true })).toBeVisible();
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

    const staffNotes = line.getByRole('textbox', { name: 'Staff only notes' });
    await expect(staffNotes).toHaveValue('');
    if (index === 0) {
      await staffNotes.pressSequentially('QA PRIVATE: protect the printed face.');
      await staffNotes.press('Enter');
      await staffNotes.pressSequentially('Keep this with the North line only.');
      await expect(staffNotes).toHaveValue(staffNote);
      await docs.getByRole('button', { name: 'Back to source email' }).click();
      await links.getByRole('button', { name: 'Resume draft', exact: true }).click();
      if (await expand.count()) await expand.click();
      await expect(staffNotes).toHaveValue(staffNote);
      const saved = expectResponse('PUT', '/review-draft');
      await page.getByRole('button', { name: 'Save Draft', exact: true }).click();
      const savedResponse = await saved;
      await valid(savedResponse);
      expect((await savedResponse.json()).data.reviewedLineItemsJson[0].productionNotes).toBe(staffNote);
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('clean-po-field')).toHaveValue(row.po);
      await queueStatus('active', true);
      if (await expand.count()) await expand.click();
      await expect(staffNotes).toHaveValue(staffNote);
      await expect(page.getByTestId('clean-po-field')).toHaveValue(row.po);
      await expect(line.getByTestId('clean-line-item-header-summary')).toContainText('Artwork linked');
      if (await expand.count()) await expand.click();
      await expect(line.getByTestId('clean-inline-artwork-select').getByRole('option', { name: row.artwork + ' — assigned' })).toHaveCount(1);
    }
    const create = page.getByRole('button', { name: 'Create Order', exact: true });
    await expect(create, await page.getByTestId('clean-workstation-panel').innerText()).toBeEnabled({ timeout: 12000 });
    const created = expectResponse('POST', '/create-order');
    await create.click();
    const result = await created;
    await valid(result);
    const order = (await result.json()).data;
    await expect(links.getByRole('link')).toHaveCount(index + 1, { timeout: 15000 });
    if (index === 0) {
      await expect(queueRow).toContainText('1 PO remaining');
      await expect(remainingPOs).toHaveCount(1);
      await expect(remainingPOs).toContainText('South PO.pdf');
    } else {
      await expect(queueRow).toHaveCount(0);
      const confirmation = page.getByRole('region', { name: 'PO review status' });
      await expect(confirmation.getByRole('heading', { name: '2 orders entered' })).toBeVisible();
      await expect(confirmation.getByRole('link')).toHaveCount(2);
    }
    await links.getByRole('listitem').filter({ hasText: row.filename }).getByRole('link').click();
    await expect(page.getByRole('heading', { name: 'Attachments', exact: true })).toBeVisible();
    await expect(customerPurchaseOrders.getByRole('listitem')).toHaveCount(1);
    const current = customerPurchaseOrders.getByRole('listitem').filter({ hasText: 'Customer PO · Current' });
    orders.push({ ...order, filename: row.filename, originalDigest: await verifyOriginal(current, row.filename) });
    await goToEmail();
    await expect(links.getByRole('link')).toHaveCount(index + 1);
    if (index === 0) {
      await queueStatus('active');
      await queue.getByRole('checkbox', { name: 'Issue', exact: true }).check();
      await expect(queueRow).toContainText('1 PO remaining');
      await expect(remainingPOs).toContainText('South PO.pdf');
    } else {
      await expect(queueRow).toContainText('2 orders entered');
      await expect(queueRow).not.toContainText('Issue');
    }
  }

  const [north, south] = orders;
  expect(north.originalDigest).not.toBe(south.originalDigest);
  await page.goto(`${origin}/inbound-orders?recordId=${revisionEmailId}`, { waitUntil: 'domcontentloaded' });
  await docs.getByRole('button', { name: 'PO', exact: true }).click();
  const openedRevision = expectResponse('POST', '/purchase-order-reviews');
  await docs.getByRole('button', { name: 'Attach as revision', exact: true }).click();
  const revisionResponse = await openedRevision;
  await valid(revisionResponse);
  expect((await revisionResponse.json()).data.purpose).toBe('revision');
  const attachDialog = page.getByRole('dialog', { name: 'Attach inbound job to existing order' });
  const orderSearch = attachDialog.getByPlaceholder('Order number, customer, contact, job label, or PO number');
  try { await orderSearch.fill(north.orderNumber, { timeout: 15000 }); }
  catch (error) { throw new Error(String(error) + '\n' + (await page.locator('body').innerText()).slice(-2600)); }
  await attachDialog.getByRole('radio', { name: new RegExp(north.orderNumber) }).click();
  await expect(attachDialog.getByText(new RegExp(`Replace ${north.filename}`))).toBeVisible();
  const submitted = expectResponse('POST', '/attach-to-order');
  await attachDialog.getByRole('button', { name: 'Attach to selected order', exact: true }).click();
  const submittedResponse = await submitted;
  await valid(submittedResponse);
  await expect(page.getByRole('heading', { name: 'Attachments', exact: true })).toBeVisible();

  // Reopen the saved Order before checking both same-name originals.
  await page.reload({ waitUntil: 'domcontentloaded' });
  const rows = customerPurchaseOrders.getByRole('listitem');
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('Customer PO · Current');
  await expect(rows.last()).toContainText('Customer PO · Superseded');
  const revisedDigest = await verifyOriginal(rows.first(), north.filename);
  expect(revisedDigest).not.toBe(north.originalDigest);
  expect(await verifyOriginal(rows.last(), north.filename)).toBe(north.originalDigest);

  const retry = await page.request.post(submittedResponse.url(), { data: submittedResponse.request().postDataJSON() });
  expect(retry.ok()).toBe(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(rows).toHaveCount(2);
  await page.goto(`${origin}/orders/${south.orderId}`, { waitUntil: 'domcontentloaded' });
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Customer PO · Current');
  expect(await verifyOriginal(rows.first(), south.filename)).toBe(south.originalDigest);
  console.log('Browser: both PO drafts selected their buyer and contact with an untrusted sender. The first line retained Staff Only Notes after typing, switching drafts, saving and reloading. The second stayed blank. Both Orders completed, and the original and revision files remained accessible.');
} finally {
  if (browser) await browser.close();
  await ui.close();
}
