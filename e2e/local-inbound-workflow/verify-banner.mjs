import { expect } from '@playwright/test';
import { startFixture } from './server.mjs';
import { fixtureOrigin, openLoopbackBrowser } from './loopback-browser.mjs';

const [, , port, recordId, mode] = process.argv;
if (!/^\d+$/.test(port) || !/^[\w-]+$/.test(recordId)) throw Error('Expected disposable fixture backend');
const ui = await startFixture(Number(new URL(fixtureOrigin).port), undefined, async (req, res) => {
  try {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const response = await fetch('http://127.0.0.1:' + port + '/api' + req.url, {
      method: req.method, headers: {'Content-Type':'application/json'}, body: chunks.length ? Buffer.concat(chunks) : undefined,
    });
    res.writeHead(response.status, {'Content-Type':response.headers.get('content-type') ?? 'application/json'});
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch { res.writeHead(502).end(); }
}, '/api');
const {browser, page} = await openLoopbackBrowser();
async function verifyBanner() {
  await page.addInitScript(() => { window.__nativeInboundFixture = true; });
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => console.log(error.message));
  page.setDefaultTimeout(12000);
  const workstation = page.getByTestId('clean-order-workstation');
  const bar = page.getByTestId('clean-readiness-status-bar');
  const panel = page.getByTestId('inbound-review-issues');
  const save = page.getByRole('button', {name:'Save Draft', exact:true});
  const issue = page.getByRole('button', {name:'Next Issue', exact:true});
  const quantity = page.getByTestId('clean-inline-quantity-input').nth(1);
  const label = page.getByRole('textbox', {name:'Job Label', exact:true});
  async function command(button, suffix = '/review-draft') {
    const received = page.waitForResponse(r => r.url().endsWith(suffix) && r.request().method() !== 'GET');
    await button.click();
    const response = await received;
    const body = response.request().postDataJSON();
    console.log(suffix, response.status(), response.request().postDataBuffer().length, Object.keys(body.reviewResolutionsJson?.[0] ?? {}));
    const json = await response.json();
    if (!response.ok()) throw Error(json.message + ' ' + (json.errors ?? []).join(' '));
    expect(body).not.toHaveProperty('reviewResolutionsJson');
    return json.data;
  }
  await page.goto(fixtureOrigin + '/inbound-orders?recordId=' + recordId, {waitUntil:'domcontentloaded',timeout:75000});
  await expect(panel).toBeVisible({timeout:20000});
  await panel.locator('summary').first().click();
  await panel.getByPlaceholder(/Reason/i).first().fill('Nine-page PDF attached.');
  const resolved = await command(panel.getByRole('button',{name:'Accept source value'}).first());
  expect(resolved.reviewResolutionsJson).toHaveLength(1);
  expect(resolved.reviewResolutionsJson[0]).toMatchObject({reason:'Nine-page PDF attached.',action:'accept_source'});
  if (mode === 'commercial') {
    await expect(bar).toContainText('specification.pdf');
    await expect(bar).toContainText('Line 2');
    await page.setViewportSize({width:1120,height:900});
    await issue.click();
    const confirm = workstation.getByRole('button',{name:'Confirm page review',exact:true});
    await expect(confirm).toBeFocused();
    await expect(confirm).toBeInViewport();
    await command(confirm, '/review-draft/manual');
    await expect(bar).toContainText('quantity is required');
    await expect(page.getByRole('button',{name:'Create Order',exact:true})).toBeDisabled();
    await issue.click();
    await expect(quantity).toBeFocused();
    await expect(quantity).toBeInViewport();
    return;
  }
  expect(resolved.validationErrors).not.toContainEqual(expect.stringContaining('PDF review required'));
  await expect(panel.locator('summary').first()).toContainText('0 unresolved');
  await expect(workstation.getByText(/Prepress will review all pages of small.pdf/)).toBeVisible();
  await expect(workstation.getByRole('button',{name:'Confirm page review'})).toHaveCount(0);
  await label.fill('Winter banners');
  const line = page.getByTestId('clean-line-item-card').nth(1);
  const expand = line.getByRole('button', {name:'Expand line item'});
  if (await expand.count()) await expand.click();
  const notes = line.getByRole('textbox', {name:'Staff only notes'});
  const production = line.getByLabel('Production quantity for small.pdf');
  const specified = mode === 'specified';
  await expect(notes).toHaveValue(specified ? 'Pages 1–9, one copy each' : '');
  await production.fill(specified ? '9' : '');
  await production.blur();
  if (specified) {
    // Recreate the old malformed request without touching any field in the editor.
    await page.route('**/review-draft', async route => {
      if (route.request().method() !== 'PUT') return route.fallback();
      const draft = route.request().postDataJSON();
      await route.continue({postData: JSON.stringify({...draft,reviewResolutionsJson:resolved.reviewResolutionsJson})});
    }, {times:1});
    const failed = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/review-draft'));
    await save.click();
    expect((await failed).status()).toBe(400);
    await expect(bar).toContainText('Save Draft failed');
    await expect(label).toHaveValue('Winter banners');
    await expect(production).toHaveValue('9');
  }
  const saved = await command(save);
  expect(saved.reviewResolutionsJson).toEqual(resolved.reviewResolutionsJson);
  await page.reload({waitUntil:'domcontentloaded',timeout:60000});
  await expect(label).toHaveValue('Winter banners', {timeout:15000});
  await expect(panel.locator('summary').first()).toContainText('0 unresolved');
  if (await expand.count()) await expand.click();
  await expect(production).toHaveValue(specified ? '9' : '');
  await expect(notes).toHaveValue(specified ? 'Pages 1–9, one copy each' : '');
  await label.fill('Winter display banners');
  const again = await command(save);
  expect(again.reviewResolutionsJson).toEqual(resolved.reviewResolutionsJson);
  await page.setViewportSize({width:1120,height:900});
  expect(again.missingDecisionsJson).toContainEqual(expect.objectContaining({field:'source.visualCoverage',status:'still_blocking'}));
  const create = page.getByRole('button',{name:'Create Order',exact:true});
  if (!specified) {
    await expect(create).toBeDisabled();
    await expect(bar).toContainText('Line 2');
    await expect(bar).toContainText('quantity is required');
    await issue.click();
    await expect(quantity).toBeFocused();
    await expect(quantity).toBeInViewport();
    await quantity.fill('9');
    await quantity.blur();
    await expect(line).toContainText('Production allocation pending');
  }
  await expect(bar).toHaveAttribute('data-unresolved-count','0',{timeout:10000});
  await expect(quantity).toHaveValue('9');
  await expect(page.getByTestId('clean-inline-quantity-input').first()).toHaveValue('1');
  const created = await command(create, '/create-order');
  const items = created.order.lineItems;
  expect(items.map(item => item.quantity)).toEqual([1,9]);
  await page.setViewportSize({width:1440,height:900});
  await page.goto(fixtureOrigin + '/production/prepress?lineItemId=' + items[1].id,{waitUntil:'domcontentloaded',timeout:60000});
  const instruction = specified ? 'Pages 1–9, one copy each' : 'Production allocation pending';
  const lineNotes = page.getByText('Line Item Notes', {exact:true}).locator('..');
  await expect(lineNotes).toContainText(instruction,{timeout:12000});
  await expect(lineNotes.getByText(/Artwork page review pending. Check all 9 pages of small.pdf/)).toBeVisible();
}
try {
  await verifyBanner();
} finally {
  await browser.close();
  await ui.close();
}
