// Run after the client build. The real editors use loopback HTTP fixtures.
import assert from 'node:assert/strict';
import { preview } from 'vite';
import { chromium } from 'playwright';

const server = await preview({ preview: { host: '127.0.0.1', port: 4193, strictPort: true } });
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage();
page.on('pageerror', error => console.error('Browser error:', error.message));
const origin = 'http://127.0.0.1:4193';
const customer = { id: 'company-1', companyName: 'ISF Signs', status: 'active' };
const contact = { id: 'contact-1', customerId: customer.id, firstName: 'Logan', lastName: 'Payne', email: 'logan@example.test', linkedCustomers: [] };
let order = {
  id: 'order-1', orderNumber: '20068', displayNumber: 'ORD-20068', state: 'open', status: 'new',
  customerId: customer.id, customer, contactId: contact.id, contact, lineItems: [],
  subtotal: '0.00', total: '0.00', tax: '0.00', discount: '0.00', priority: 'normal',
  fulfillmentStatus: 'pending', shippingCents: 0, createdAt: '2026-09-01T12:00:00Z', updatedAt: '2026-09-01T12:00:00Z',
};
const product = { id: "product", name: "Stickers", isActive: true, measurementMode: "dimensions_required", optionsJson: [], variants: [] };
const seed = ["first", "second"].map((id, i) => ({ id, productId: product.id, productName: product.name, product, productType: "wide_roll", width: 2, height: 2, quantity: 1, sortOrder: i, displayOrder: i, description: "Description", status: "active", linePrice: 12, totalPrice: "12.00", unitPrice: "12.00", workflowState: "new", specsJson: {}, selectedOptions: [], updatedAt: order.updatedAt }));
order.lineItems = structuredClone(seed);
const quote = { ...order, id: "quote", status: "draft", quoteNumber: 100, revision: 1, totalPrice: 24, subtotal: 24, taxAmount: 0, taxRate: 0, lineItems: structuredClone(seed) };
let copies = 0;
const requests = new Set();
await page.route('**/*', async route => {
  const request = route.request();
  const url = new URL(request.url());
  if (url.pathname.startsWith('/api/')) {
    requests.add(url.pathname);
    let body = { success: true, data: [] };
    if (url.pathname === '/api/auth/session') body = { authenticated: true, user: { id: 'staff-1', role: 'admin', isAdmin: true, accountType: 'STAFF', email: 'staff@example.test' } };
    else if (url.pathname === '/api/me/orgs') body = { success: true, data: { orgs: [{ id: 'org-1', name: 'Test only', slug: 'test', role: 'admin' }], lastActiveOrgId: 'org-1' } };
    else if (url.pathname === '/api/organization/preferences') body = { success: true, data: { orders: {}, inventory: { reservations: { mode: 'off' } } } };
    else if (url.pathname === '/api/system/environment') body = { success: true, data: { appRuntime: 'local', apiRuntime: 'local', databaseRuntime: 'unknown', databaseLabel: 'No database: mocked HTTP', canMutateSharedDevData: false, migrationRunsOnStartup: false, warningMessage: null, buildFingerprint: { gitSha: null, buildId: 'local-ui', environment: 'local', operatorArchitectureVersion: 'v1' } } };
    else if (url.pathname === '/api/operational-summary') body = { success: true, data: { inboundOrders: 0, overview: 0, design: 0, proofing: 0, prepress: 0, flatbed: 0, roll: 0, fulfillment: 0, invoices: { readyToFinalizeNeverSent: 0, pendingSend: 0, unpaid: 0 } } };
    else if (url.pathname === '/api/orders' && request.method() === 'POST') {
      const data = request.postDataJSON();
      order = { ...order, ...data, lineItems: data.lineItems.map((line, i) => ({ ...line, id: "new-line-" + i, product })) };
      body = order;
    }
    else if (url.pathname === '/api/orders/order-1') {
      if (request.method() === 'PATCH') {
        const patch = request.postDataJSON();
        Object.assign(order, patch);
        body = order;
      } else body = order;
    }
    else if (url.pathname === '/api/customers/company-1') body = { ...customer, contacts: [contact] };
    else if (url.pathname === '/api/customers') body = { customers: [customer], data: { customers: [customer], pagination: { page: 1, pageSize: 25, total: 1, totalPages: 1 } } };
    else if (url.pathname === '/api/products') body = [product];
    else if (url.pathname === '/api/quotes/quote') body = quote;
    else if (url.pathname === '/api/quotes/quote/editor-save') {
      const { lines } = request.postDataJSON();
      for (const { id, data } of lines.update) {
        const line = quote.lineItems.find(line => line.id === id);
        if ("customTitle" in data) line.specsJson.customTitle = data.customTitle;
        else Object.assign(line, data);
      }
      const created = lines.create.map(({clientKey, data}) => {
        const id = "quote-copy-" + ++copies; quote.lineItems.push({ ...data, id }); return { clientKey, id };
      });
      quote.lineItems.sort((a,b) => a.displayOrder-b.displayOrder);
      quote.revision++;
      body = {quote, created, changed: true};
    } else if (url.pathname === '/api/order-line-items' && request.method() === 'POST') {
      const data = request.postDataJSON();
      const index = order.lineItems.findIndex(line => line.id === data.duplicateSourceLineItemId);
      body = { ...order.lineItems[index], ...data, id: "order-copy-" + ++copies };
      order.lineItems.splice(index + 1, 0, body);
      order.lineItems.forEach((line, i) => line.sortOrder = i);
    } else if (url.pathname.startsWith('/api/order-line-items/') && request.method() === 'PATCH') {
      const line = order.lineItems.find(l => l.id === url.pathname.split('/').pop());
      const data = request.postDataJSON();
      if (line) { line.specsJson.customTitle = data.customTitle; body = line; }
    }
    else if (url.pathname === '/api/contacts/contact-1') body = { contact, customer };
    else if (url.pathname === '/api/contacts') body = { contacts: [contact], total: 1 };
    else if (url.pathname.includes('payment-resolution')) body = { success: true, data: { resolutionStatus: 'NO_INVOICE', invoiceCandidates: [], selectedInvoice: null } };
    else if (url.pathname.includes('workflow')) body = { success: true, data: { statuses: [], transitions: [] } };
    else if (url.pathname === '/api/invoices' || url.pathname.includes('/shipments')) body = [];
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    return;
  }
  if (url.origin !== origin) { await route.abort(); return; }
  await route.continue();
});
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const nameInput = page.getByRole("textbox", { name: "Line item name" });
async function addNamedStickers() {
  for (const title of ["Raccoon stickers", "Jar labels"]) {
    await page.getByRole("combobox", { name: "Add Product" }).click();
    await page.getByRole("option", { name: /Stickers/ }).click();
    const newLine = page.locator('[data-line-key^="temp-"]:visible').last();
    await button(newLine, "Edit line name: Stickers").click();
    await nameInput.fill(title);
    if (title === "Raccoon stickers") await nameInput.press("Enter");
  }
}
page.setDefaultTimeout(9000);
try {
  for (const kind of ["quote", "order"]) {
    const model = kind === "quote" ? quote : order;
    await page.goto(origin + (kind === "quote" ? "/quotes/quote/edit" : "/orders/order-1/edit"));
    const source = page.locator('[id$="line-item-first"]:visible');
    await button(source, "Edit line name: Stickers").click();
    await nameInput.fill("Discard me");
    await nameInput.press("Escape");
    await button(source, "Edit line name: Stickers").click();
    await nameInput.fill("Raccoon stickers");
    await nameInput.press("Enter");
    await button(page.locator('[id$="line-item-second"]:visible'), "Edit line name: Stickers").click();
    await nameInput.fill("Jar labels");
    const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes(kind === "quote" ? "editor-save" : "order-line-items/second"));
    await button(page, kind === "quote" ? "Save Changes" : "Save Order").click();
    await page.waitForFunction(() => !document.querySelector('input[aria-label="Line item name"]'));
    await saved;
    assert.deepEqual(model.lineItems.map(l => [l.specsJson.customTitle,l.productId,Number(l.linePrice)]), [["Raccoon stickers","product",12],["Jar labels","product",12]]);
    await page.reload();
    await button(page, "Edit line name: Jar labels").waitFor();
    for (const expanded of [false,true]) {
      const expand = button(source, "Expand line item");
      const collapse = button(source, "Collapse line item");
      if (expanded && await expand.count()) await expand.click();
      if (!expanded && await collapse.count()) await collapse.click();
      await source.locator('button[title="Duplicate line item"]').click();
      const copy = page.locator('[data-line-key]:visible').nth(1);
      await button(copy, "Collapse line item").waitFor();
      assert.notEqual(await copy.getAttribute("data-line-key"), await source.getAttribute("data-line-key"));
      await button(copy,"Edit line name: Raccoon stickers").click();
      await nameInput.fill("Editable copy");
      await nameInput.press("Enter");
      await button(source,"Expand line item").waitFor();
    }
    await button(source, "Edit line name: Raccoon stickers").click();
    await nameInput.fill("");
    const cleared = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes(kind === "quote" ? "editor-save" : "order-line-items/first"));
    await button(page, kind === "quote" ? "Save Changes" : "Save Order").click();
    await cleared;
    await page.reload();
    await button(source, "Edit line name: Stickers").waitFor();
    assert.equal(Number(model.lineItems.find(line => line.id === "first").linePrice), 12);
    console.log(kind + ": focused save, reload, clear, Escape and adjacent duplication from both expansion states passed");
  }
  await page.goto(origin + "/quotes/quote/edit");
  await addNamedStickers();
  const committed = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().includes("editor-save"));
  await button(page, "Save Changes").click();
  await committed;
  const added = quote.lineItems.slice(-2);
  assert.deepEqual(added.map(line => [line.specsJson.customTitle, line.productId]), [["Raccoon stickers", product.id], ["Jar labels", product.id]]);
  await page.reload();
  for (const line of added) await button(page.locator(`[id$="line-item-${line.id}"]:visible`), "Edit line name: " + line.specsJson.customTitle).waitFor();
  console.log("quote: added Stickers twice from the catalog picker, named and reopened both lines");
  await page.goto(origin + "/orders/new");
  await page.getByRole("option").filter({ hasText: customer.companyName }).first().click();
  await addNamedStickers();
  const createdOrder = page.waitForResponse(r => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/orders");
  await page.getByRole("button", { name: /^Create Order$|^Create & Route Eligible Items$/ }).first().click();
  await createdOrder;
  assert.deepEqual(order.lineItems.map(line => [line.specsJson.customTitle, line.productId]), [["Raccoon stickers", product.id], ["Jar labels", product.id]]);
  await page.goto(origin + "/orders/order-1/edit");
  for (const line of order.lineItems) await button(page.locator(`[id$="line-item-${line.id}"]:visible`), "Edit line name: " + line.specsJson.customTitle).waitFor();
  console.log("order: created directly with two catalog picks and reopened both names");
} catch(error) {
  console.error((await page.locator("body").innerText()).slice(0,5000), [...requests].slice(-20));
  throw error;
} finally { await browser.close(); await new Promise(resolve => server.httpServer.close(resolve)); }
