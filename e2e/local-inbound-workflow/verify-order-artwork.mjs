import { chromium, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { startFixture } from './server.mjs';

const [backend, orderId, lineId, filename, mode] = process.argv.slice(2);
const backendPort = Number(backend);
if (!Number.isInteger(backendPort) || backendPort < 1024 || backendPort > 65535 || ![orderId, lineId].every(id => /^[\w-]+$/.test(id))) {
  throw new Error('Use the disposable loopback order API and fixture IDs.');
}
const origin = 'http://127.0.0.1:4199';
const files = '/api/orders/'+orderId+'/line-items/'+lineId+'/files';
const orderPath = '/orders/'+orderId;
const linePath = '/order-line-items/'+lineId;
const ui = await startFixture(4199, '/e2e/local-workspace-tabs/app-fixture.tsx', async (req, res) => {
  const url = new URL(req.url, origin);
  if (!((mode === 'upload-navigation' && ['/orders', '/orders/navigation-diagnostics'].includes(url.pathname)) || url.pathname === orderPath || url.pathname.startsWith(orderPath + '/')
    || url.pathname === linePath || /^\/(?:artwork|uploads|proofing)(?:\/|$)/.test(url.pathname))) {
    if (req.method !== 'GET' || !url.pathname.startsWith('/')) { res.writeHead(405).end(); return; }
    const envelope = data => ({success:true, data});
    const auxiliary = {
      '/auth/session': {authenticated:true,user:{id:'artwork-browser-staff',email:'staff@example.invalid',
        accountType:'INTERNAL_USER',role:'admin',isAdmin:true,lastActiveOrgId:'artwork-browser-org'}},
      '/me/orgs': envelope({orgs:[{id:'artwork-browser-org',name:'Disposable artwork browser',role:'owner'}],lastActiveOrgId:'artwork-browser-org'}),
      '/organization/preferences': {},
      '/orders': {items:[],totalCount:0,totalPages:0,page:1,pageSize:50},
      '/quotes': {items:[],data:[],total:0,page:1,pageSize:50},
    };
    res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(auxiliary[url.pathname] ?? []));
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const upstream = await fetch('http://127.0.0.1:'+backendPort+'/api'+url.pathname+url.search, {
      method: req.method, headers: { 'content-type': req.headers['content-type'] || 'application/json', ...(req.headers['idempotency-key'] && { 'idempotency-key': req.headers['idempotency-key'] }) },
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
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.routeWebSocket(/.*/, socket => socket.close());
  const page = await context.newPage();
  const dialogs = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.message()); await dialog.dismiss(); });
  const wait = (method, suffix) => page.waitForResponse(res => res.request().method() === method
    && new URL(res.url()).pathname.startsWith(files) && new URL(res.url()).pathname.endsWith(suffix), { timeout: 15000 });
  const ok = async response => expect(response.status(), await response.text()).toBe(200);
  const showArtwork = async (page) => {
    const expand = page.getByRole('button', { name: 'Expand line item', exact: true });
    const collapse = page.getByRole('button', { name: 'Collapse line item', exact: true });
    await expect(expand.or(collapse).first()).toBeVisible({ timeout: 30000 });
    if (!await collapse.isVisible()) await expand.first().click();
    const manager = page.getByRole('button', { name: 'Manage artwork', exact: true });
    if (await manager.isVisible()) await manager.click();
    await expect(page.getByTestId('line-item-artwork-dropzone')).toBeVisible();
  };
  const open = async () => {
    await page.goto(origin+orderPath, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await showArtwork(page);
  };
  const saveOrder = page.getByRole('button', { name: 'Save Order', exact: true });
  const backToOrders = page.getByRole('button', { name: 'Open Orders', exact: true });
  const panelTab = () => page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab', {selected:true});
  const expectClean = async () => {
    await expect(saveOrder).toBeDisabled();
    await expect(panelTab()).not.toHaveAttribute('title', /unsaved changes/i);
  };
  const expectPath = async path => expect.poll(() => new URL(page.url()).pathname).toBe(path);
  const verifySecondTab = async verify => {
    const secondTab = await context.newPage();
    try {
      await secondTab.goto(origin+orderPath, {waitUntil:'domcontentloaded',timeout:90000});
      await showArtwork(secondTab);
      await verify(secondTab);
    } finally {
      await secondTab.close();
    }
  };
  const persistedFiles = async () => (await (await context.request.get(origin+files)).json()).data;
  const qty = page.getByRole('spinbutton', { name: 'Production quantity for '+filename, exact: true });
  const remove = name => page.getByRole('button', { name: 'Remove saved artwork '+name, exact: true });
  if (mode === 'upload-navigation') {
    const { verifyUploadNavigation } = await import('./verify-upload-navigation.mjs');
    await verifyUploadNavigation({page, origin, orderPath, panelTab, showArtwork, persistedFiles, expectClean, dialogs});
  } else {
    await open();
    await expectClean();
  }
  if (mode === 'proof-versions') {
    const upload = async (pages) => {
      const pdf = await PDFDocument.create();
      for (let i = 1; i <= pages; i++) pdf.addPage([2592, 576]).drawText('Synthetic version ' + pages + ', page ' + i);
      const buffer = Buffer.from(await pdf.save());
      const linked = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname === '/api' + orderPath + '/files');
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('line-item-artwork-dropzone').getByRole('button', { name: 'Upload Artwork' }).click();
      await (await chooser).setFiles({ name: filename, mimeType: 'application/pdf', buffer });
      const response = await linked;
      await ok(response);
      const {data} = await response.json();
      const retry = await context.request.post(response.url(), {data: response.request().postDataJSON()});
      await ok(retry);
      expect((await retry.json()).data.id).toBe(data.id);
      return { data, buffer };
    };
    const original = await upload(2);
    await expect.poll(async () => (await persistedFiles()).length).toBe(1);
    const originalBytes = await context.request.get(origin + '/api/artwork/file-records/' + original.data.fileRecordId + '/content');
    await ok(originalBytes);
    expect((await PDFDocument.load(await originalBytes.body())).getPageCount()).toBe(2);
    await ok(await context.request.post(origin + '/api' + orderPath + '/fixture-share-original'));
    const proofUrl = origin + '/production/proofing?lineItemId=' + lineId;
    const readProofing = async () => {
      const response = await context.request.get(origin + '/api/proofing/line-item/' + lineId);
      await ok(response);
      const { data } = await response.json();
      expect(data.proofVersionHistory).toEqual([]);
    };
    const openProofing = async () => {
      await page.goto(proofUrl, {waitUntil:'domcontentloaded',timeout:90000});
      await expect(page.getByText('Awaiting proof creation', {exact:true}).first()).toBeVisible({timeout:30000});
      await readProofing();
    };
    await openProofing();
    for (const width of [1440, 420]) {
      await page.setViewportSize({width, height:900});
      await page.reload({waitUntil:'domcontentloaded'});
      const region = page.getByRole('region', {name:'PDF page viewport'});
      const canvas = region.getByTestId('attachment-viewer-pdf-canvas');
      await expect(canvas).toBeVisible({timeout:30000});
      await canvas.scrollIntoViewIfNeeded();
      const fit = await canvas.evaluate((el) => {
        const paper = el.getBoundingClientRect(), pane = el.parentElement.getBoundingClientRect();
        return { width: paper.width, fullyVisible: paper.left >= pane.left && paper.right <= pane.right
          && paper.top >= pane.top && paper.bottom <= pane.bottom };
      });
      expect(fit.fullyVisible).toBe(true);
      await page.getByTitle('Next page').click();
      await expect(page.getByTitle('Current page')).toHaveText('Page 2/2');
      for (let i = 0; i < 3; i++) await page.getByTitle('Zoom in', {exact:true}).click();
      await expect.poll(() => canvas.evaluate(el => el.getBoundingClientRect().width)).toBeGreaterThan(fit.width);
      await expect(page.getByTitle('Current page')).toHaveText('Page 2/2');
      const reach = await region.evaluate((el) => {
        el.scrollLeft = el.scrollWidth; el.scrollTop = el.scrollHeight;
        const pane = el.getBoundingClientRect(), far = el.querySelector('canvas').getBoundingClientRect();
        el.scrollLeft = 0; el.scrollTop = 0;
        const near = el.querySelector('canvas').getBoundingClientRect();
        return pane.right >= far.right && pane.bottom >= far.bottom && pane.left <= near.left && pane.top <= near.top;
      });
      expect(reach).toBe(true);
      await readProofing();
    }
    await page.setViewportSize({width:1440,height:900});
    await open();
    const replacement = await upload(1);
    await expect.poll(async () => (await persistedFiles()).length).toBe(2);
    expect(original.data.fileRecordId).not.toBe(replacement.data.fileRecordId);
    await open();
    const front = page.getByTestId('order-front-artwork-select');
    const originalTag = original.data.fileRecordId.slice(0, 8);
    const replacementTag = replacement.data.fileRecordId.slice(0, 8);
    await expect(front.locator('option').filter({hasText:replacementTag})).toHaveCount(1);
    await expect(front.locator('option').filter({hasText:originalTag})).toHaveCount(1);
    const assignment = wait('PATCH', '/artwork-side');
    await front.selectOption({value:replacement.data.id});
    await ok(await assignment);
    const removed = wait('DELETE', '');
    await page.getByRole('button', {name: new RegExp('Remove saved artwork.*' + originalTag)}).click();
    await ok(await removed);
    await open();
    await expect.poll(async () => (await persistedFiles()).map(row => [row.id, row.side])).toEqual([[replacement.data.id, 'front']]);
    const both = wait('PATCH', '/artwork-side');
    await page.getByTestId('order-use-same-artwork-both-sides').click();
    await ok(await both);
    await expect.poll(async () => (await persistedFiles()).map(row => [row.id, row.side])).toEqual([[replacement.data.id, 'both']]);
    const saved = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download original file', exact: true }).click();
    const downloaded = await saved;
    expect(downloaded.suggestedFilename()).toBe('1000_' + filename);
    const bytes = await readFile(await downloaded.path());
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(createHash('sha256').update(replacement.buffer).digest('hex'));
    await openProofing();
    await page.reload({waitUntil:'domcontentloaded'});
    await readProofing();
    await expect(page.getByText('Source artwork', {exact:true}).first()).toBeVisible();
    const prepareProof = async (revision) => {
      if (!revision) {
        if (await page.getByLabel('Include in proof package').isVisible()) await page.getByLabel('Include in proof package').check();
        await page.getByRole('button', {name:'Generate Proof Draft',exact:true}).first().click();
      } else {
        await page.getByRole('button', {name:'Edit Draft (new version)',exact:true}).click();
      }
      const create = page.getByRole('dialog', {name:revision ? 'Create New Proof Revision' : 'Create Artwork Proof Draft'});
      const prepare = create.getByRole('button', {name:'Generate Proof Draft',exact:true});
      await create.getByRole('checkbox').check();
      const created = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname.endsWith('/versions'));
      await prepare.click();
      const response = await created;
      await ok(response);
      await expect(create).not.toBeVisible();
      await expect(page.getByText('Draft · Not sent',{exact:true}).first()).toBeVisible();
      await expect(page.getByRole('button',{name:'Open full proof'})).toBeEnabled();
      await expect(page.getByRole('dialog',{name:'Send Proof for Review'})).toHaveCount(0);
      const {data:{proofVersion}} = await response.json();
      expect(proofVersion.customerVersionNumber).toBeNull();
      return proofVersion;
    };
    await prepareProof(false);
    await prepareProof(true);
    const firstDraft = await prepareProof(true);
    const sendReview = page.getByRole('dialog',{name:'Send Proof for Review'});
    const sendProof = async (draft, number) => {
      await page.getByRole('button',{name:'Send proof',exact:true}).click();
      await expect(sendReview.locator('[data-proof-version-id]')).toHaveAttribute('data-proof-version-id', draft.id);
      await expect(sendReview).toContainText('Draft · Not sent');
      await sendReview.getByLabel(/Send to email/).fill('reviewer@example.test');
      const sent = page.waitForResponse(response => response.request().method() === 'POST'
        && new URL(response.url()).pathname.endsWith('/versions/' + draft.id + '/send'));
      await sendReview.getByRole('button',{name:'Send proof',exact:true}).click();
      const response = await sent;
      await ok(response);
      await expect(sendReview).not.toBeVisible();
      await expect(page.getByText('Sent proof v' + number, {exact:true}).first()).toBeVisible();
      return response;
    };
    const sent = await sendProof(firstDraft, 1);
    const retried = await context.request.post(sent.url(), { data: sent.request().postDataJSON(),
      headers: {'Idempotency-Key': sent.request().headers()['idempotency-key']} });
    expect(retried.status()).toBe(409);
    const nextDraft = await prepareProof(false);
    await sendProof(nextDraft, 2);
    await page.reload({waitUntil:'domcontentloaded'});
    await expect(page.getByText('Sent proof v2', {exact:true}).first()).toBeVisible();
    console.log('Browser verified same-name PDF uploads, side assignment, removal and reload with no proof versions; Fit Page, scrolling and page 2 at 1440/420 px; two draft revisions and controlled release of v1 then v2 with a duplicate send rejected.');
  } else if (mode !== 'upload-navigation') {
  const orderTab = page.locator(`[id="${await panelTab().getAttribute('id')}"]`);
  await page.getByRole('button', {name:'New navigation tab',exact:true}).click();
  await expect(orderTab).toHaveAttribute('aria-selected','false');
  const separateTab = page.locator(`[id="${await panelTab().getAttribute('id')}"]`);
  await orderTab.click();
  await expectPath(orderPath);
  await expect(qty).toHaveValue('28');
  const allocation = wait('PATCH', '/artwork-allocation');
  await qty.fill('26');
  await qty.press('Tab');
  await ok(await allocation);
  await expect(page.getByTestId('artwork-allocation-summary')).toContainText('26');
  await expectClean();
  const same = page.getByTestId('order-use-same-artwork-both-sides');
  await expect(same).toBeChecked();
  const side = wait('PATCH', '/artwork-side');
  await same.click();
  await ok(await side);
  await expect(page.getByTestId('order-front-artwork-select').locator('option:checked')).toHaveText(filename);
  await expectClean();
  const both = wait('PATCH', '/artwork-side');
  await same.click();
  await ok(await both);
  await expect(same).toBeChecked();
  await verifySecondTab(async secondTab => {
    await expect(secondTab.getByTestId('order-use-same-artwork-both-sides')).toBeChecked();
    await expect(secondTab.getByRole('spinbutton', {name:'Production quantity for '+filename,exact:true})).toHaveValue('26');
  });
  await expectClean();
  await expect(qty).toHaveValue('26');

  let releaseFailure;
  const held = new Promise(resolve => { releaseFailure = resolve; });
  const fileId = (await persistedFiles())[0].id;
  await page.route(origin+files+'/'+fileId, async route => {
    await held;
    await route.fulfill({status:409,json:{error:'Test rejection before the artwork write.'}});
  }, {times:1});
  await remove(filename).click();
  try {
    await expect(page.getByRole('status').filter({hasText:'Removing artwork…'})).toBeVisible();
    await expect(remove(filename)).toBeDisabled();
    expect((await persistedFiles()).map(file => file.id)).toEqual([fileId]);
  } finally {
    releaseFailure();
  }
  await expect(page.getByText('Delete Failed', {exact:true}).first()).toBeVisible();
  await expect(remove(filename)).toBeEnabled();
  await expectClean();

  const deleted = wait('DELETE', '');
  await remove(filename).click();
  await ok(await deleted);
  await expect(remove(filename)).toHaveCount(0);
  await verifySecondTab(async secondTab => {
    await expect(secondTab.getByRole('button', {name:'Remove saved artwork '+filename,exact:true})).toHaveCount(0);
  });
  await expectClean();
  await separateTab.click();
  await expect(separateTab).toHaveAttribute('aria-selected','true');
  await orderTab.click();
  await expectPath(orderPath);
  await expect(page.getByTestId('line-item-artwork-dropzone')).toBeVisible();
  await page.locator('aside a[href="/quotes"]').first().click();
  await expectPath('/quotes');
  await page.goBack();
  await expectPath(orderPath);
  await backToOrders.click();
  await expectPath('/orders');
  expect(dialogs).toEqual([]);
  await page.goBack();
  await expectPath(orderPath);
  await showArtwork(page);

  const directName = 'Direct PDF #2.pdf';
  const pdf = await PDFDocument.create();
  pdf.addPage([2592, 576]).drawText('Synthetic direct upload');
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('line-item-artwork-dropzone').getByRole('button', { name: 'Upload Artwork' }).click();
  await (await chooser).setFiles({ name: directName, mimeType: 'application/pdf', buffer: Buffer.from(await pdf.save()) });
  await expect(page.getByRole('button', { name: 'Preview '+directName, exact: true })).toBeVisible({ timeout: 15000 });
  const manageDirect = page.getByRole('button', { name: 'Manage artwork', exact: true });
  if (await manageDirect.isVisible()) await manageDirect.click();
  await expect(remove(directName)).toBeVisible();
  const directSide = wait('PATCH', '/artwork-side');
  await same.click();
  await ok(await directSide);
  await expect(same).toBeChecked();
  await expectClean();
  const staffNote = page.getByPlaceholder('Internal production notes...', {exact:true});
  const note = 'Retain this staff note across the artwork removal.';
  await staffNote.fill(note);
  const directDelete = wait('DELETE', '');
  await remove(directName).click();
  const removed = await directDelete;
  await ok(removed);
  const {savedLine} = await removed.json();
  expect(savedLine.updatedAt).not.toBe(savedLine.previousUpdatedAt);
  await expect(remove(directName)).toHaveCount(0);
  await expect(staffNote).toHaveValue(note);
  await expect(saveOrder).toBeEnabled();
  await backToOrders.click();
  await expectPath(orderPath);
  expect(dialogs).toEqual(['You have unsaved changes. Leave without saving?']);
  const lineSaved = page.waitForResponse(response => response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === '/api/order-line-items/'+lineId);
  await saveOrder.click();
  await ok(await lineSaved);
  await expectPath('/orders');
  await verifySecondTab(async secondTab => {
    await expect(secondTab.getByPlaceholder('Internal production notes...', {exact:true})).toHaveValue(note);
    await expect(secondTab.getByRole('button', {name:'Remove saved artwork '+directName,exact:true})).toHaveCount(0);
  });
  expect(await persistedFiles()).toEqual([]);

  await page.goBack();
  await expectPath(orderPath);
  await showArtwork(page);
  await expect(staffNote).toHaveValue(note);
  await expectClean();
  await staffNote.fill('An edit staff deliberately discard.');
  await expect(saveOrder).toBeEnabled();
  await page.getByRole('button', {name:'Discard',exact:true}).click();
  await expectClean();
  await backToOrders.click();
  await expectPath('/orders');
  expect(dialogs).toHaveLength(1);
  console.log('Browser verified artwork side changes, a blocked and retried removal, fresh-tab persistence, three exits in the original app, and a preserved staff note saved or discarded without duplicate artwork.');
  }
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) console.error((await page.locator('body').innerText().catch(() => '')).slice(0, 2500));
  throw error;
} finally {
  if (browser) await browser.close();
  await ui.close();
}
