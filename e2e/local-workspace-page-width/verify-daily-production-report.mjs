import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";
import { buildDailyProductionReport } from "../../shared/dailyProductionReportProjection.ts";

const origin = "http://127.0.0.1:4225";
const reportPath = "/reports/daily-production";
const asOf = "2026-12-18";
const requested = { date: "2026-12-21", kind: "date_only", sourceText: null, localTime: null, timezone: null, instant: null };
const production = { id: "production", key: "in_production", name: "In Production", color: "#2563eb", isActive: true, stateScope: "open" };
const ready = { id: "ready", key: "ready_for_pickup", name: "Ready for Pickup", color: "#15803d", isActive: true, stateScope: "open" };
const makeOrder = (orderNumber, dueDate, label, station) => ({
  id: "order-" + orderNumber, orderNumber, dueDate, label, station, canonicalState: "in_production", state: "open",
  status: "in_production", statusPillId: production.id, statusPillValue: production.name, statusPillKey: production.key,
  customerId: "qa-customer", customer: { id: "qa-customer", companyName: "Fixture buyer" }, priority: "normal",
  createdAt: "2026-12-11T12:00:00.000Z", updatedAt: "2026-12-11T12:00:00.000Z",
  shippingMethod: "pickup", promisedDate: null, deadlineJson: { requested, accepted: null },
  subtotal: "0", total: "0", tax: "0", discount: "0", shippingCents: 0,
  attachments: [], lineItems: [], payments: [], invoices: [],
});
const fixtures = [
  makeOrder("21273", "2026-12-17", "Lobby", "roll"),
  makeOrder("21274", null, "Entrance", "roll"),
  makeOrder("21275", "2026-12-16", "A long customer job name for five different entrance graphics with extra wording so that the label naturally wraps across several available lines", "flatbed"),
];
const orderPath = "/orders/order-21274";
const fixture = await startFixture(origin, undefined, [reportPath, orderPath]);
const syntheticReport = (orders) => {
  const rows = orders.map(order => ({
    ...order, orderId: order.id, displayNumber: null, jobNumber: null, poNumber: null,
    customerName: order.customer.companyName, statusPillName: order.statusPillValue,
    statusPillColor: order.statusPillId === production.id ? production.color : ready.color,
    lineItemId: order.id + "-line", quantity: 2, remainingQuantity: 2, productionBypassed: false,
    defaultStationKey: order.station, jobStationKey: order.station, isService: false, workflowIntent: null,
  }));
  return buildDailyProductionReport({ organizationName: "Report fixture", asOf, timezone: "America/Indiana/Indianapolis",
    rows: rows.filter(row => row.statusPillId === production.id), fulfillmentRows: rows });
};

async function openReport(browser, width, editable) {
  const page = await browser.newPage({ viewport: { width, height: 1000 }, serviceWorkers: "block" });
  page.setDefaultTimeout(8000);
  const saved = structuredClone(fixtures);
  const requests = [];
  let rejectDate = false;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    const method = route.request().method();
    if (url.pathname === "/api" + reportPath && method === "GET") {
      return route.fulfill({ json: { success: true, data: syntheticReport(saved), canEditOrderFields: editable } });
    }
    if (url.pathname === "/api/order-status-pills" && method === "GET") {
      return route.fulfill({ json: { data: [production, ready], success: true } });
    }
    const order = saved.find(order => url.pathname === "/api/orders/" + order.id || url.pathname === "/api/orders/" + order.id + "/status-pill");
    if (order && method === "GET") return route.fulfill({ json: order });
    if (order && method === "PATCH") {
      const body = route.request().postDataJSON();
      requests.push(body);
      if (url.pathname.endsWith("/status-pill")) {
        expect(body).toEqual({ statusPillId: ready.id });
        Object.assign(order, { statusPillId: ready.id, statusPillValue: ready.name, statusPillKey: ready.key });
        return route.fulfill({ json: { success: true, data: order, statusPill: ready, openCountChanged: true } });
      }
      if (rejectDate) return route.fulfill({ status: 409, json: { message: "The fixture could not save the date." } });
      expect(Object.keys(body)).toEqual(["acceptedDeadline"]);
      order.dueDate = body.acceptedDeadline.date;
      order.deadlineJson.accepted = body.acceptedDeadline;
      return route.fulfill({ json: order });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + reportPath, { waitUntil: "domcontentloaded", timeout: 90000 });
  await expect(page.getByRole("heading", { name: "Open Production Report" })).toBeVisible({ timeout: 60000 });
  const row = (number) => page.getByRole("row").filter({ has: page.getByRole("link", { name: number, exact: true }) });
  return { page, row, requests, rejectNextDate: () => { rejectDate = true; } };
}

let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  for (const width of [1440, 1920]) {
    const { page, row, requests, rejectNextDate } = await openReport(browser, width, true);
    const shortRow = row("21273");
    const status = shortRow.getByRole("combobox", { name: /order status/i });
    const date = shortRow.getByRole("button", { name: /edit due date/i });
    const setDate = row("21274").getByRole("button", { name: "Set due date for order 21274" });
    await expect(status).toContainText("In Production");
    await expect(date).toHaveText("12/17/26");
    await expect(shortRow.getByText("OVERDUE", { exact: true })).not.toBeVisible();
    await expect(setDate.locator("svg")).toBeVisible();
    await expect(setDate).toHaveText("");
    const lineCount = locator => locator.evaluate(node => {
      const textNodes = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const tops = new Set();
      for (let text = textNodes.nextNode(); text; text = textNodes.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(text);
        for (const rect of range.getClientRects()) if (rect.width) tops.add(Math.round(rect.top));
      }
      return tops.size;
    });
    expect(await lineCount(status.getByText("In Production", { exact: true }))).toBe(1);
    expect(await lineCount(date)).toBe(1);
    expect(await lineCount(row("21275").getByText(/^A long customer job name/))).toBeGreaterThan(1);
    const geometry = await page.locator(".daily-production-report").evaluate(main => ({
      width: Math.round(main.getBoundingClientRect().width),
      aligned: Math.abs(main.querySelector("header").getBoundingClientRect().left -
        main.querySelector("table").getBoundingClientRect().left) <= 1,
    }));
    expect(geometry.width).toBeGreaterThan(width - 360);
    expect(geometry.aligned).toBe(true);
    await date.hover();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await date.focus();
    await expect(page.getByRole("tooltip")).toContainText("Dec 17, 2026 · OVERDUE");
    await setDate.press("Enter");
    const dialog = page.getByRole("dialog");
    const field = dialog.getByLabel("Production due date", { exact: true });
    await expect(field).toHaveValue("");
    await field.fill("2026-12-19");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(setDate).toBeFocused();
    expect(requests).toHaveLength(0);

    await setDate.click();
    await field.fill("2026-12-19");
    await dialog.getByRole("button", { name: "Save due date" }).click();
    await expect(row("21274")).toHaveAttribute("data-due-state", "tomorrow");
    await expect(row("21274").getByRole("button", { name: /edit due date/i })).toHaveText("12/19/26");

    await date.click();
    await field.fill(asOf);
    await dialog.getByRole("button", { name: "Save due date" }).click();
    await expect(shortRow).toHaveAttribute("data-due-state", "today");
    const count = label => page.getByText(label, { exact: true }).filter({ visible: true }).locator("..").getByText(/^\d+$/);
    await expect(count("Due Today")).toHaveText("1");
    await expect(count("Due Tomorrow")).toHaveText("1");
    await expect(count("Overdue")).toHaveText("1");
    await expect(count("No Due Date")).toHaveText("0");
    await expect(page.locator("tbody a[href^='/orders/']").first()).toHaveText("21275");

    await page.getByRole("button", { name: "Roll Printing" }).click();
    const rollPill = row("21274").getByRole("combobox", { name: /order status/i });
    await rollPill.press("Space");
    await page.getByRole("option", { name: "Ready for Pickup" }).click();
    await expect(row("21274")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Roll Printing" })).toHaveAttribute("aria-pressed", "true");
    await page.getByRole("button", { name: "Fulfillment", exact: true }).click();
    await expect(row("21274").getByRole("combobox", { name: /order status/i })).toContainText("Ready for Pickup");
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect(count("Open Jobs")).toHaveText("2");

    rejectNextDate();
    await shortRow.getByRole("button", { name: /edit due date/i }).click();
    await field.fill("2026-12-20");
    await dialog.getByRole("button", { name: "Save due date" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("The fixture could not save the date.");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(shortRow.getByRole("button", { name: /edit due date/i })).toHaveText("12/18/26");
    expect(requests).toHaveLength(4);

    await page.emulateMedia({ media: "print" });
    await expect(shortRow.getByText("DUE TODAY", { exact: true })).toBeVisible();
    await expect(shortRow.getByText("Dec 18, 2026", { exact: true })).toBeVisible();
    await expect(shortRow.getByRole("combobox")).toHaveCount(0);
    await expect(shortRow.getByRole("button")).toHaveCount(0);
    const checkoff = shortRow.locator(".daily-production-checkoff");
    await expect(checkoff).toHaveCSS("border-top-color", "rgb(0, 0, 0)");
    await expect(shortRow).toHaveCSS("break-inside", "avoid");
    expect((await page.pdf({ format: "Letter", printBackground: false })).subarray(0, 4).toString()).toBe("%PDF");
    await page.emulateMedia({ media: "screen" });

    await page.getByRole("button", { name: "Fulfillment", exact: true }).click();
    await row("21274").getByRole("link", { name: "21274" }).click();
    await expect(page).toHaveURL(origin + orderPath);
    const details = page.getByRole("region", { name: "Order details", exact: true });
    await expect(details).toBeVisible({ timeout: 35000 });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
    await expect(details).toBeVisible({ timeout: 35000 });
    const reread = await page.evaluate(async url => (await fetch(url)).json(), "/api" + orderPath);
    expect(reread).toMatchObject({ dueDate: "2026-12-19", promisedDate: null, statusPillId: ready.id,
      deadlineJson: { requested, accepted: { date: "2026-12-19" } } });
    await expect(details.getByRole("group", { name: "Due Date", exact: true }).getByText("Dec 19, 2026")).toBeVisible();
    await expect(details.getByRole("group", { name: "Promised Date", exact: true }).getByText("\u2014", { exact: true })).toBeVisible();
    console.log(width + " px: " + geometry.width + " px report, compact dates and status, long label wrap, date/status reads after save, print checks passed.");
    await page.close();
  }

  const { page, row, requests } = await openReport(browser, 1440, false);
  const undatedCell = row("21274").locator("td.daily-production-due");
  await expect(undatedCell.locator(".print\\:hidden")).toHaveCount(0);
  await expect(row("21274").getByRole("button")).toHaveCount(0);
  await expect(row("21274").getByRole("combobox")).toHaveCount(0);
  const readOnlyDate = row("21273").getByText("12/17/26", { exact: true });
  await readOnlyDate.focus();
  await expect(page.getByRole("tooltip")).toContainText("Dec 17, 2026 · OVERDUE");
  expect(requests).toEqual([]);
  console.log("View-only: no edit controls, undated cell blank, dated cell exposes full date and urgency on focus.");
} finally {
  await browser?.close();
  await fixture.close();
}
