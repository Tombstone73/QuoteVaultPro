import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const origin = "http://127.0.0.1:4226";
const originalPath = "/orders/printer-original";
const duplicatePath = "/orders/printer-repeat";
const stationOptions = { roll: ["Fixture Roll A", "Fixture Roll B"], flatbed: ["Fixture Flatbed A", "Fixture Flatbed B"] };
const assignments = (stationKey, printerName = null) => ({
  stationKey, printerName, options: stationOptions[stationKey], editable: true,
});
const startDate = "2026-12-11T12:00:00.000Z";
const makeLine = (orderId, number, stationKey) => ({
  id: orderId + "-line-" + number, orderId, description: stationKey === "roll" ? "Roll artwork" : "Flatbed artwork",
  productId: stationKey, productType: stationKey, width: "24", height: "24", quantity: 2, unitPrice: "10", totalPrice: "20",
  status: "new", workflowState: "new", sortOrder: number, createdAt: startDate, updatedAt: startDate,
  printerAssignment: assignments(stationKey),
  product: { id: stationKey, name: stationKey === "roll" ? "Fixture roll" : "Fixture flatbed", requiresProductionJob: true },
});
const original = {
  id: "printer-original", orderNumber: "21280", canonicalState: "new", state: "open", status: "new", label: "Two printers",
  customerId: "qa-customer", customer: { id: "qa-customer", companyName: "Fixture buyer" }, priority: "normal",
  shippingMethod: "pickup", createdAt: startDate, updatedAt: startDate, subtotal: "40", total: "40", tax: "0", discount: "0",
  shippingCents: 0, dueDate: null, promisedDate: null, attachments: [], payments: [], invoices: [],
  lineItems: [makeLine("printer-original", 1, "roll"), makeLine("printer-original", 2, "flatbed")],
};

const fixture = await startFixture(origin, undefined, [originalPath, duplicatePath]);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  const saved = new Map([[original.id, structuredClone(original)]]);
  const requests = [];
  let viewOnly = false;
  const apiFixture = async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const method = route.request().method();
    const [, , section, orderId, tail, lineId] = url.pathname.split("/");
    const order = saved.get(orderId);
    if (section === "orders" && order) {
      if (method === "GET" && !tail) {
        const data = structuredClone(order);
        if (viewOnly) data.lineItems.forEach(line => { line.printerAssignment.editable = false; });
        return route.fulfill({ json: data });
      }
      if (method === "PATCH" && url.pathname.endsWith("/printer-assignment")) {
        const line = order.lineItems.find(candidate => candidate.id === lineId);
        const { stationKey, printerName } = route.request().postDataJSON();
        expect(stationKey).toBe(line.printerAssignment.stationKey);
        expect(line.printerAssignment.options).toContain(printerName);
        requests.push({ orderId, lineId, printerName });
        line.printerAssignment.printerName = printerName;
        return route.fulfill({ json: { jobId: null } });
      }
      if (method === "POST" && tail === "duplicate") {
        const copy = { ...structuredClone(order), id: "printer-repeat", orderNumber: "21281" };
        copy.lineItems.forEach((line, index) => Object.assign(line, { id: `printer-repeat-line-${index + 1}`, orderId: copy.id }));
        saved.set(copy.id, copy);
        return route.fulfill({ status: 201, json: { success: true, data: { order: copy } } });
      }
    }
    if (url.pathname === "/api/invoices") return route.fulfill({ json: { data: [] } });
    return route.continue();
  };
  async function openPage(width) {
    const next = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: "block" });
    next.setDefaultTimeout(10000);
    await next.route("**/*", apiFixture);
    await next.routeWebSocket(/.*/, socket => socket.close());
    await next.goto(origin + originalPath, { waitUntil: "domcontentloaded", timeout: 90000 });
    return next;
  }
  let page = await openPage(1440);
  const printer = number => page.getByRole("combobox", { name: `Printer for line ${number}`, exact: true });
  const collapsed = () => page.getByRole("button", { name: "Expand line item", exact: true });
  await expect(printer(1)).toBeVisible({ timeout: 60000 });
  await expect(printer(1)).toHaveValue("");
  await expect(printer(1).getByRole("option", { name: "Fixture Flatbed A" })).toHaveCount(0);
  await expect(collapsed()).toHaveCount(2);
  await printer(1).click();
  await printer(1).selectOption("Fixture Roll A");
  await printer(2).selectOption("Fixture Flatbed A");
  await expect(printer(1)).toHaveValue("Fixture Roll A");
  await expect(printer(2)).toHaveValue("Fixture Flatbed A");
  await expect(collapsed()).toHaveCount(2);
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(printer(1)).toHaveValue("Fixture Roll A");
  await expect(printer(2)).toHaveValue("Fixture Flatbed A");

  // Simulate the refreshed Order Details payload after the independently verified native job reassignment.
  saved.get(original.id).lineItems[0].printerAssignment.printerName = "Fixture Roll B";
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(printer(1)).toHaveValue("Fixture Roll B");
  await page.getByRole("button", { name: "Duplicate Order", exact: true }).click();
  await expect(page).toHaveURL(origin + duplicatePath);
  const copiedLine = number => page.locator('[data-line-key="printer-repeat-line-' + number + '"]').getByRole("combobox");
  await expect(copiedLine(1)).toHaveValue("Fixture Roll B", { timeout: 20000 });
  await expect(copiedLine(2)).toHaveValue("Fixture Flatbed A");
  await copiedLine(1).selectOption("Fixture Roll A");
  await expect(copiedLine(1)).toHaveValue("Fixture Roll A");
  expect(saved.get(original.id).lineItems[0].printerAssignment.printerName).toBe("Fixture Roll B");
  await page.close();
  page = await openPage(390);
  await expect(printer(1)).toHaveValue("Fixture Roll B", { timeout: 35000 });
  expect(requests).toEqual([
    { orderId: original.id, lineId: original.id + "-line-1", printerName: "Fixture Roll A" },
    { orderId: original.id, lineId: original.id + "-line-2", printerName: "Fixture Flatbed A" },
    { orderId: "printer-repeat", lineId: "printer-repeat-line-1", printerName: "Fixture Roll A" },
  ]);

  await expect(printer(1)).toBeVisible();
  const firstRow = page.locator('[data-line-key="printer-original-line-1"]');
  const firstExpand = firstRow.getByRole("button", { name: "Expand line item", exact: true });
  await firstExpand.scrollIntoViewIfNeeded();
  await expect(firstExpand).toBeInViewport();
  await expect(firstRow.getByText("$20.00", { exact: true })).toBeInViewport();
  await firstExpand.press("Enter");
  await expect(firstRow.getByRole("button", { name: "Collapse line item" })).toBeVisible();
  await firstRow.getByRole("button", { name: "Collapse line item" }).press("Enter");
  await expect(printer(1)).toBeVisible();

  viewOnly = true;
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("Fixture Roll B", { exact: true })).toBeVisible();
  await expect(printer(1)).toHaveCount(0);
  console.log("Order Details at 1440 and 390 px: collapsed printer selection, reload, downstream readback, independent duplicate, price, expand, and view-only display passed.");
} finally {
  await browser?.close();
  await fixture.close();
}
