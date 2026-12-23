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
  await expect(orderLink).toBeVisible({timeout:30000});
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
  expect((await dropArtwork(page, 'Retry.jpg', jpg, linkResponse())).status()).toBe(200);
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
}