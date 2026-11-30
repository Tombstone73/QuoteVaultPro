import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { startFixture } from '../local-inbound-workflow/server.mjs';

const output = 'node_modules/.cache/workspace-tabs-browser';
await mkdir(output, { recursive: true });
const server = process.env.WORKSPACE_TABS_SERVER ? {close:async()=>{}} : await startFixture(4195, '/e2e/local-workspace-tabs/fixture.tsx');
const browser = await chromium.launch({headless:true,executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe'});
const page = await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:1});
// Prevent Vite from reloading the browser while a fixture is exercising dirty state.
await page.routeWebSocket('**/*', () => {});
page.setDefaultTimeout(15000);
const errors = []; page.on('pageerror', error => errors.push(error.message));
const active = () => page.locator('[data-workspace-active="true"][role="tabpanel"]');
const tab = name => page.getByRole('tab', {name,exact:false});
const newWorkspace = async name => { const before=await page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab').count(); const previous=await active().getAttribute('data-workspace-id'); await page.getByRole('group',{name:'New workspaces'}).getByRole('button',{name,exact:true}).click(); await expect(page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab')).toHaveCount(before+1); await expect(active()).not.toHaveAttribute('data-workspace-id',previous); await page.keyboard.press('Escape'); };
try {
  await page.goto('http://127.0.0.1:4195/orders/new',{waitUntil:'domcontentloaded',timeout:90000});
  await expect(active().getByTestId('order-entry-workspace')).toBeVisible({timeout:60000}); await page.keyboard.press('Escape');
  console.log('Browser: New Order mounted');
  const aId = await active().getAttribute('data-workspace-id');
  const a = page.locator(`[data-workspace-id="${aId}"]`);
  await a.getByLabel('PO #',{exact:true}).fill('ORDER-A-UNSAVED');
  if (await a.getByRole('combobox').filter({hasText:'Search customers...'}).getAttribute('aria-expanded') !== 'true') await a.getByRole('combobox').filter({hasText:'Search customers...'}).click();
  await a.getByText('Synthetic buyer',{exact:true}).last().click();
  await a.getByRole('combobox',{name:'Add Product'}).click(); await a.getByText('Yard Signs 24x18',{exact:true}).last().click();
  await a.getByRole('textbox',{name:'Quantity',exact:true}).fill('28'); await a.getByRole('textbox',{name:'Quantity',exact:true}).blur();
  console.log('Browser: customer/product/quantity selected');
  const sides = a.getByRole('combobox').filter({hasText:'Single Sided 4/0'}); await sides.click(); await a.getByText('Double Sided 4/4',{exact:true}).last().click();
  const pricing = a.getByTestId('order-line-pricing-row');
  await pricing.getByRole('button',{name:'$164.92',exact:true}).click(); await pricing.getByRole('textbox').last().fill('165.00'); await pricing.getByRole('textbox').last().blur();
  console.log('Browser: PBV2/pricing entered');
  // Stage a synthetic attachment through the real upload controls. No remote object is written.
  await page.evaluate(() => {
    const previous = window.fetch.bind(window); let latest;
    window.fetch = async (input,init) => {
      const path = new URL(typeof input==='string'?input:input.url,location.origin).pathname;
      const response = data => new Response(JSON.stringify({success:true,data}),{status:200,headers:{'Content-Type':'application/json'}});
      if(path==='/api/uploads/init') { latest=crypto.randomUUID(); return response({uploadId:latest,chunkSizeBytes:8388608,totalChunks:1}); }
      if(/\/api\/uploads\/.+\/chunks\//.test(path))return response({received:true});
      if(/\/api\/uploads\/.+\/finalize/.test(path))return response({fileId:latest});
      return previous(input,init);
    };
  });
  await a.locator('input[type=file]').first().setInputFiles({name:'tab-artwork.png',mimeType:'image/png',buffer:Buffer.from('synthetic attachment fixture')});
  await expect(a.getByTestId('staged-artwork-allocation')).toContainText('tab-artwork.png');
  await a.evaluate(node=>{node.scrollTop=500;node.dispatchEvent(new Event('scroll'));}); const scroll=await a.evaluate(node=>node.scrollTop);
  console.log('Browser: artwork staged');
  await newWorkspace('New Order'); const bId=await active().getAttribute('data-workspace-id'); const b=page.locator(`[data-workspace-id="${bId}"]`);
  expect(bId).not.toBe(aId); await expect(b.getByLabel('PO #',{exact:true})).toHaveValue('');
  await b.getByLabel('PO #',{exact:true}).fill('ORDER-B-UNSAVED');
  if (await b.getByRole('combobox').filter({hasText:'Search customers...'}).getAttribute('aria-expanded') !== 'true') await b.getByRole('combobox').filter({hasText:'Search customers...'}).click();
  await b.getByText('Synthetic buyer',{exact:true}).last().click();
  await b.getByRole('combobox',{name:'Add Product'}).click(); await b.getByText('Coroplast Custom',{exact:true}).last().click();
  await b.getByLabel('Width',{exact:true}).fill('7'); await b.getByLabel('Height',{exact:true}).fill('8');
  await b.getByRole('textbox',{name:'Quantity',exact:true}).fill('3'); await b.getByRole('textbox',{name:'Quantity',exact:true}).blur();
  await tab('New Order 1').click(); await expect(a.getByLabel('PO #',{exact:true})).toHaveValue('ORDER-A-UNSAVED');
  await expect(a.getByRole('textbox',{name:'Quantity',exact:true})).toHaveValue('28'); await expect(pricing).toContainText('$165.00');
  await expect(a.getByRole('combobox').filter({hasText:'Double Sided 4/4'})).toBeVisible();
  await expect(a.getByTestId('staged-artwork-allocation')).toContainText('tab-artwork.png'); expect(await a.evaluate(node=>node.scrollTop)).toBe(scroll);
  console.log('Browser: two orders retain state');
  await newWorkspace('New Quote'); const quoteId=await active().getAttribute('data-workspace-id'); const quote=page.locator(`[data-workspace-id="${quoteId}"]`);
  const quoteJob=quote.getByPlaceholder('Job name or reference',{exact:true}); await quoteJob.fill('Independent quote');
  await tab('New Order 1').click(); await tab('New Quote 1').click(); await expect(quoteJob).toHaveValue('Independent quote');
  // Back/Forward return to retained instances, including two identical /orders/new URLs.
  await page.goBack(); await expect(a).toBeVisible(); await page.goForward(); await expect(quote).toBeVisible();
  console.log('Browser: quote/history passed');
  // General tabs render the real Orders list with independent route/filter state.
  const attemptsBeforeTabs = await page.evaluate(() => window.__fixtureState().directOrderAttempts);
  await newWorkspace('New navigation tab');
  const generalId = await active().getAttribute('data-workspace-id'), general = page.locator(`[data-workspace-id="${generalId}"]`);
  await general.getByPlaceholder('Search orders...', {exact:true}).fill('20720');
  await page.waitForTimeout(600); // existing debounced list search
  await newWorkspace('New navigation tab');
  const secondGeneralId = await active().getAttribute('data-workspace-id');
  await expect(active().getByPlaceholder('Search orders...', {exact:true})).toHaveValue('');
  await page.locator(`[role="tab"][aria-controls="panel-${generalId}"]`).click();
  await expect(general.getByPlaceholder('Search orders...', {exact:true})).toHaveValue('20720');
  await page.goBack(); await expect(active()).toHaveAttribute('data-workspace-id',secondGeneralId);
  await page.goForward(); await expect(active()).toHaveAttribute('data-workspace-id',generalId);
  expect(await page.evaluate(() => window.__fixtureState().directOrderAttempts)).toBe(attemptsBeforeTabs);
  // Close clean general tab without any unsaved confirmation.
  let unexpectedCleanConfirmation = false;
  const rejectClean = dialog => { unexpectedCleanConfirmation = true; void dialog.dismiss(); };
  page.on('dialog', rejectClean);
  await page.locator(`[role="tab"][aria-controls="panel-${generalId}"]`).locator('..').getByRole('button',{name:/^Close /}).click();
  expect(unexpectedCleanConfirmation).toBe(false); page.off('dialog', rejectClean);
  await expect(general).toHaveCount(0);
  await page.locator(`[role="tab"][aria-controls="panel-${secondGeneralId}"]`).click();
  // Adopting a saved record retains the general tab's identity.
  await page.getByRole('button',{name:'Existing Order A',exact:true}).click(); await expect(tab('Order #QA-ORDER-A')).toBeVisible();
  const existingId=await active().getAttribute('data-workspace-id');
  expect(existingId).toBe(secondGeneralId);
  await page.getByRole('button',{name:'Existing Order B',exact:true}).click(); await expect(tab('Order #QA-ORDER-B')).toBeVisible();
  await page.getByRole('button',{name:'Existing Order A',exact:true}).click(); await expect(active()).toHaveAttribute('data-workspace-id',existingId);
  await page.getByRole('button',{name:'Customer',exact:true}).click(); await expect(tab('Synthetic buyer')).toBeVisible();
  await newWorkspace('New navigation tab');
  const parkedId = await active().getAttribute('data-workspace-id');
  await tab('Synthetic buyer').click();
  await active().getByRole('button',{name:'Edit Company',exact:true}).click(); await page.getByLabel('Company Name *',{exact:true}).fill('Retained company edit');
  await page.goBack(); await expect(active()).toHaveAttribute('data-workspace-id',parkedId);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await tab('Synthetic buyer').click(); await expect(page.getByLabel('Company Name *',{exact:true})).toHaveValue('Retained company edit');
  page.once('dialog', dialog => dialog.accept());
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await tab('New Order 1').click();
  page.once('dialog',dialog=>dialog.dismiss()); await page.getByRole('button',{name:'Close New Order 1',exact:true}).click(); await expect(a).toBeVisible();
  await expect(a.getByLabel('PO #',{exact:true})).toHaveValue('ORDER-A-UNSAVED');
  page.once('dialog',dialog=>dialog.accept()); await page.getByRole('button',{name:'Close New Order 2',exact:true}).click(); await expect(b).toHaveCount(0);
  // A failed canonical submission retains the original tab and every edited value.
  await a.getByRole('button',{name:'Create Order',exact:true}).click();
  await expect.poll(()=>page.evaluate(()=>window.__fixtureState().directOrderAttempts)).toBe(1);
  await expect(a.getByRole('textbox',{name:'Quantity',exact:true})).toHaveValue('28'); await expect(pricing).toContainText('$165.00');
  for(const theme of ['Light','Dark']) {
    await page.getByRole('button',{name:theme,exact:true}).click(); await tab('New Order 1').focus(); await expect(tab('New Order 1')).toBeFocused();
    await page.screenshot({path:`${output}/${theme.toLowerCase()}.png`,fullPage:false});
  }
  // R1 recovers the original uncertain submission through the same tab.
  const countBeforeSave=await page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab').count();
  await a.getByRole('button',{name:'Recover submitted Order',exact:true}).click();
  await expect(tab('Order #QA-DIRECT-1')).toBeVisible();
  await expect(active()).toHaveAttribute('data-workspace-id',aId);
  await expect(page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab')).toHaveCount(countBeforeSave);
  const readback=await page.evaluate(async()=>await(await fetch('/api/orders/qa-direct-order')).json());
  expect(readback.lineItems[0].quantity).toBe(28);expect(readback.lineItems[0].totalPrice).toBe(165);
  expect(readback.lineItems[0].pendingOrderAttachmentUploadIds).toHaveLength(1);
  await page.setViewportSize({width:1050,height:800});
  // Grow the bar beyond its viewport and verify one-row internal scrolling.
  for(let i=0;i<4;i++) await newWorkspace('New Order');
  const bar=page.getByRole('tablist',{name:'Open workspaces'});
  expect(await bar.evaluate(node=>node.scrollWidth>node.clientWidth)).toBe(true);
  expect(await page.getByTestId('workspace-tab-bar').evaluate(node=>node.getBoundingClientRect().height)).toBe(36);
  for (const name of ['New Order','New Quote','New navigation tab']) {
    const button = page.getByRole('group',{name:'New workspaces'}).getByRole('button',{name,exact:true}); await expect(button).toBeVisible();
    const rect = await button.boundingBox(); expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(1050);
  }
  await page.screenshot({path:`${output}/narrow.png`,fullPage:false});
  await page.setViewportSize({width:600,height:800});
  for (const name of ['New Order','New Quote','New navigation tab']) {
    const button = page.getByRole('group',{name:'New workspaces'}).getByRole('button',{name,exact:true});
    await button.focus(); await expect(button).toBeFocused();
    const rect = await button.boundingBox(); expect(rect.x).toBeGreaterThanOrEqual(0); expect(rect.x + rect.width).toBeLessThanOrEqual(600);
  }
  const stripRect = await bar.boundingBox(), actionsRect = await page.getByRole('group',{name:'New workspaces'}).boundingBox();
  expect(stripRect.x + stripRect.width).toBeLessThanOrEqual(actionsRect.x + 1);
  await page.screenshot({path:`${output}/compact.png`,fullPage:false});
  expect(await page.evaluate(()=>Object.keys(localStorage).filter(key=>/workspace.*draft|unsaved/i.test(key)))).toEqual([]);
  // Browser refresh is explicitly destructive only after its native unsaved warning is accepted.
  const restoredCount=await page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab').count();
  page.once('dialog',dialog=>dialog.accept()); await page.reload({waitUntil:'domcontentloaded'});
  await expect(page.getByRole('tablist',{name:'Open workspaces'}).getByRole('tab')).toHaveCount(restoredCount); await expect(active().getByLabel('PO #',{exact:true})).toHaveValue('');
  expect(errors).toEqual([]);
  console.log('PASS: three blue toolbar actions; actual tab manager + real Orders list, New Order, Quote, Order Detail and Customer editors; independent general filters/navigation, clean/dirty close, adopted/reused records, PBV2/dimensions/quantity/$165/artwork, modal retention, failed-save retention, successful save/tab adoption and synthetic readback, history, refresh warning, light/dark and narrow horizontal tabs. HTTP/storage/persistence mocked; no live records changed.');
} catch(error) { await page.screenshot({path:output+'/failure.png',fullPage:false}); console.error('PAGE ERRORS',errors); throw error; }
finally {await browser.close();await server.close();}
