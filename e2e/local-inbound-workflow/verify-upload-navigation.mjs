import { expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Use Chromium's external file drag events. This includes hit testing on the
// nested button, DataTransfer.files, and the browser's default drop behavior.
async function dropArtwork(page, name, bytes, completed) {
  const zone = page.getByTestId('line-item-artwork-dropzone');
  await zone.evaluate(el => el.scrollIntoView({block:'center'}));
  const box = await zone.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  const session = await page.context().newCDPSession(page);
  const directory = await mkdtemp(join(tmpdir(), 'ph-artwork-'));
  const file = join(directory, name);
  await writeFile(file, bytes);
  try {
    const drag = (type, x, y) => session.send('Input.dispatchDragEvent', {
      type, x, y, data: { items: [], files: [file], dragOperationsMask: 1 },
    });
    await drag('dragEnter', page.viewportSize().width - 2, y);
    await drag('dragOver', x, y);
    await expect(zone).toContainText('Drop files to add artwork');
    await drag('drop', x, y);
    await expect(zone).not.toContainText('Drop files to add artwork');
    return await completed;
  } finally {
    await session.detach();
    await unlink(file);
    await rmdir(directory);
  }
}

export async function verifyUploadNavigation({ page, origin, orderPath, panelTab, showArtwork, persistedFiles, expectClean, dialogs }) {
  const pathIs = path => expect.poll(() => new URL(page.url()).pathname).toBe(path);
  const sidebar = path => page.locator('aside a[href="' + path + '"]').first();
  const currentTab = async () => page.locator('[id="' + await panelTab().getAttribute('id') + '"]');
  const back = page.getByRole('button', {name:'Open Orders', exact:true}).locator('..').getByRole('button', {name:'Back', exact:true});

  const orderLink = page.locator('a[href^="' + orderPath + '"]').first();
  // The first file replaces the empty drop zone with the compact artwork header.
  const upload = page.getByRole('button', {name: 'Upload artwork', exact: true});
  const reopen = async () => {
    await orderLink.click();
    await pathIs(orderPath);
    await showArtwork(page);
  };
  await page.goto(origin + '/orders', {waitUntil:'domcontentloaded', timeout:100000});
  await expect(orderLink).toBeVisible({timeout:90000});
  const orders = await currentTab();
  await page.getByRole('button', {name:'New navigation tab', exact:true}).click();
  await expect(orders).toHaveAttribute('aria-selected', 'false');
  await sidebar('/quotes').click();
  await pathIs('/quotes');
  await expect(panelTab()).toHaveAttribute('title', 'Quotes');
  const quotes = await currentTab();
  await orders.click();
  await expect(orders).toHaveAttribute('aria-selected', 'true');
  await reopen();
  await expectClean();
  expect(await persistedFiles()).toHaveLength(0);

  const jpg = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.getContext('2d').fillRect(0, 0, 100, 80);
    return canvas.toDataURL('image/jpeg').split(',')[1];
  }), 'base64');
  // The disposable local store has no derivative worker. Supply only the
  // thumbnail read, while originals and attachment links use the real API.
  await page.route('**/api/artwork/file-records/*/content?variant=thumbnail*', route =>
    route.fulfill({contentType: 'image/jpeg', body: jpg}));
  const pdf = await PDFDocument.create();
  pdf.addPage([600, 400]).drawText('Synthetic poster');
  const names = [];
  const linkResponse = () => page.waitForResponse(r => r.request().method() === 'POST' && r.url() === origin + '/api' + orderPath + '/files');
  const note = page.getByPlaceholder('Internal production notes...', {exact:true});
  const save = page.getByRole('button', {name:'Save Item', exact:true});
  const retry = page.getByRole('button', {name:'Retry refresh', exact:true});
  const detail = origin + '/api' + orderPath + '?view=line-editor';
  let writes = 0, reads = 0;
  page.on('request', request => {
    if (request.url() === detail && request.method() === 'GET') reads++;
    if (request.method() === 'PATCH' && request.url().includes('/api/order-line-items/')) writes++;
  });
  const savedNotes = async () => {
    const response = await page.request.get(origin + '/api' + orderPath);
    expect(response.ok()).toBe(true);
    return (await response.json()).lineItems.map(line => line.specsJson?.lineItemNotes?.descLong);
  };
  const offline = route => route.fulfill({status:503, json:{message:'Simulated read failure'}});
  await page.route(detail, offline, {times:2});
  await note.fill('First submitted version');
  await save.click();
  await expect.poll(savedNotes).toContain('First submitted version');
  console.log('Independent API confirmed first submission after failed refresh');
  await expectClean();
  await expect(page.getByText('Changes saved. Refresh failed.', {exact:true}).first()).toBeVisible();
  await retry.click();
  await expect.poll(() => reads).toBe(2);
  await expect(retry).toBeEnabled();
  await expectClean();
  await retry.click();
  await expect(page.getByRole('button', {name:/^(Retry refresh|Refreshing…)$/})).toHaveCount(0);
  expect(reads).toBe(3);
  expect(writes).toBe(1);
  await expectClean();
  await back.click();
  await pathIs('/orders');
  await reopen();
  await expect(note).toHaveValue('First submitted version');

  // No other dirty fields can mask a dropped navigation guard here.
  let finishWrite;
  const gate = new Promise(resolve => { finishWrite = resolve; });
  const patch = '**/api/order-line-items/*?view=line-editor';
  await page.route(patch, async route => { await gate; await route.continue(); }, {times:1});
  const started = page.waitForRequest(patch);
  const confirmed = page.waitForResponse(detail);
  await note.fill('Next submission');
  await save.click();
  await started;
  await note.fill('Newer unsaved notes');
  finishWrite();
  expect((await confirmed).ok()).toBe(true);
  await expect(save).toBeEnabled();
  await expect(note).toHaveValue('Newer unsaved notes');
  await expect(orders).toHaveAttribute('title', /unsaved changes/i);
  await back.click();
  expect(dialogs.pop()).toMatch(/unsaved changes/i);
  expect(await savedNotes()).toContain('Next submission');
  await note.fill('Next submission');
  await expectClean();

  for (const [name, bytes] of [['Banner.jpg', jpg], ['Poster.pdf', await pdf.save()]]) {
    // A secondary read can outlive both the durable link and the visible file.
    let release;
    const held = new Promise(resolve => { release = resolve; });
    let refreshing = false;
    await page.route('**/line-item-previews', async route => {
      refreshing = true;
      await held;
      await route.continue();
    }, {times:1});
    try {
      const linked = await dropArtwork(page, name, bytes, linkResponse());
      expect(linked.status()).toBe(200);
      const { data } = await linked.json();
      const original = await page.request.get(origin + '/api/artwork/file-records/' + data.fileRecordId + '/content');
      expect(original.status()).toBe(200);
      expect((await original.body()).equals(Buffer.from(bytes))).toBe(true);
      names.push(name);
      await expect(page.getByTestId('line-item-artwork-count')).toHaveText(String(names.length));
      await expect.poll(() => refreshing).toBe(true);
      await expect(upload).toBeEnabled();
      await expectClean();
      await expect(page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible')).toHaveCount(0);
      if (name.endsWith('.jpg')) await quotes.click();
      else await quotes.press('Enter');
      await pathIs('/quotes');
      await expect(quotes).toHaveAttribute('aria-selected','true');
      await orders.click();
      await pathIs(orderPath);
      await expect(orders).toHaveAttribute('aria-selected', 'true');
      await expect(back).toBeVisible();
    } finally {
      release();
    }
    await sidebar('/customers').click();
    await pathIs('/customers');
    await expect(orders).toHaveAttribute('title', 'Customers');
    await page.goBack();
    await pathIs(orderPath);
    await expect(back).toBeVisible({timeout:10000});
    await back.click();
    await pathIs('/orders');
    await reopen();
    await expect(page.getByRole('button',{name:'Preview ' + name,exact:true})).toHaveCount(1);
    expect((await persistedFiles()).map(row => row.fileName).sort()).toEqual(names);
    await expect(quotes).toHaveAttribute('title', 'Quotes');
    expect(dialogs).toEqual([]);
    console.log(name, 'saved once, tab, sidebar, history and Back passed');
  }

  await note.fill('Keep this independent order edit');
  await page.route('**/api/uploads/init', route => route.fulfill({status:500,json:{error:'Fixture rejection'}}), {times:1});
  await dropArtwork(page, 'Rejected.jpg', jpg, page.waitForResponse('**/api/uploads/init'));
  await expect(page.getByText(/Some Uploads Failed/).first()).toBeVisible();
  await expect(upload).toBeEnabled();
  expect((await persistedFiles()).map(row => row.fileName).sort()).toEqual(names);
  await expect(note).toHaveValue('Keep this independent order edit');
  const choosing = page.waitForEvent('filechooser');
  await upload.click();
  const linked = linkResponse();
  await (await choosing).setFiles({ name: 'Retry.jpg', mimeType: 'image/jpeg', buffer: jpg });
  expect((await linked).status()).toBe(200);
  names.push('Retry.jpg');
  await expect(page.getByTestId('line-item-artwork-count')).toHaveText('3');
  await expect(upload).toBeEnabled();
  await expect(orders).toHaveAttribute('title', /unsaved changes/i);
  await quotes.click();
  await pathIs('/quotes');
  await expect(quotes).toHaveAttribute('aria-selected', 'true');
  await orders.click();
  await expect(orders).toHaveAttribute('aria-selected', 'true');
  await back.click();
  await pathIs(orderPath);
  expect(dialogs).toEqual(['You have unsaved changes. Leave without saving?']);
  await expect(note).toHaveValue('Keep this independent order edit');
  expect((await persistedFiles()).map(row => row.fileName).sort()).toEqual(names);

  // The order guard must track edits newer than the submitted snapshot.
  const po = page.getByText('PO #', {exact:true}).locator('..').locator('input');
  await po.fill('Independent PO edit');
  await page.getByRole('button', {name:/Edit line name:/}).last().click();
  const title = page.getByLabel('Line item name', {exact:true});
  await title.fill('Second unsaved line');
  await title.press('Enter');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(detail, async route => { await held; await offline(route); }, {times:1});
  const reading = page.waitForRequest(detail);
  await note.fill('Submitted during delay');
  await save.click();
  await reading;
  await note.fill('Keep my newer draft');
  release();
  await expect(retry).toBeEnabled();
  const countBeforeRetry = writes;
  await retry.click();
  await expect(page.getByRole('button', {name:/^(Retry refresh|Refreshing…)$/})).toHaveCount(0);
  expect(writes).toBe(countBeforeRetry);
  await expect(note).toHaveValue('Keep my newer draft');
  await expect(po).toHaveValue('Independent PO edit');
  await expect(page.getByRole('button', {name:/Edit line name: Second unsaved line/})).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(orders).toHaveAttribute('title', /unsaved changes/i);
  await back.click();
  expect(dialogs).toHaveLength(2);
  expect(await savedNotes()).toContain('Submitted during delay');

  await page.route(patch, route => route.fulfill({status:409, json:{message:'Rejected synthetic write'}}), {times:1});
  await save.click();
  await expect(page.getByText(/Rejected synthetic write/).first()).toBeVisible();
  await expect(note).toHaveValue('Keep my newer draft');
  await expect(save).toBeEnabled();
  expect(await savedNotes()).toContain('Submitted during delay');
  await back.click();
  expect(dialogs).toHaveLength(3);

  // Capture an intercepted click, followed by a real switch. Neither the
  // overlay's text nor a workspace title may appear in diagnostic records.
  const box = await quotes.boundingBox();
  await page.evaluate(({x,y,width,height}) => {
    const cover = document.createElement('div');
    cover.id = 'test-cover';
    cover.textContent = 'Synthetic private text';
    cover.style.cssText = 'position:fixed;z-index:2147483647;left:'+x+'px;top:'+y+'px;width:'+width+'px;height:'+height+'px';
    document.body.appendChild(cover);
  }, box);
  await page.mouse.click(box.x+5,box.y+5);
  await pathIs(orderPath);
  await page.locator('#test-cover').evaluate(el=>el.remove());
  const delivered = page.waitForResponse(r => r.url().endsWith('/api/orders/navigation-diagnostics') &&
    r.request().postDataJSON().events.some(e => e.phase === 'route' && e.path === '/quotes'), {timeout:10000});
  await quotes.press('Enter');
  await pathIs('/quotes');
  expect((await delivered).status()).toBe(204);
  const context = page.context();
  await page.close();
  const traces = (await context.storageState()).origins.find(o => o.origin === origin).localStorage
    .find(item => item.name.startsWith('ph.order-navigation.v1:'));
  const batches = JSON.parse(traces.value);
  expect(batches.length).toBeLessThanOrEqual(5);
  expect(batches.map(batch => batch.operation)).toEqual(expect.arrayContaining(['artwork-drop', 'artwork-picker']));
  const last = batches[0];
  expect(last.operation).toBe('line-save');
  expect(last.events.map(e=>e.phase)).toEqual(expect.arrayContaining(['failed','blocked','pointer','keyboard','tab-handler','navigate','route']));
  expect(last.events.some(e=>e.phase==='pointer' && e.control==='other' && e.targetTab===1)).toBe(true);
  expect(last.events.some(e=>e.phase==='route' && e.selectedTab===1 && e.path==='/quotes')).toBe(true);
  expect(traces.value).not.toMatch(/private text|unsaved line|Independent PO|newer draft|\.jpg|\.pdf|https?:|Bearer/i);
  expect(traces.value).not.toContain(orderPath);
  console.log('Verified versioned save, GET-only retry, guards and post-close trace', last.correlationId);
}