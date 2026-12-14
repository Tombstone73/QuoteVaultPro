import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const origin = "http://127.0.0.1:4223";
const id = "21274000-0000-4000-8000-000000000001";
const noRequestId = "21274000-0000-4000-8000-000000000002";
const orderPath = "/orders/" + id;
const editPath = orderPath + "/edit";
const noRequestPath = "/orders/" + noRequestId;
const orderApi = "/api" + orderPath;
const requested = { date: "2026-12-21", kind: "date_only", sourceText: null, localTime: null, timezone: null, instant: null };
const order = {
  id, orderNumber: "21274", canonicalState: "new", state: "draft", status: "new", label: "Synthetic date layout order",
  customerId: "qa-customer", customer: { id: "qa-customer", companyName: "Synthetic buyer" }, priority: "normal",
  shippingMethod: "pickup", createdAt: "2026-12-11T12:00:00.000Z", updatedAt: "2026-12-11T12:00:00.000Z",
  dueDate: null, promisedDate: null, deadlineJson: { requested, accepted: null },
  subtotal: "0", total: "0", tax: "0", discount: "0", shippingCents: 0,
  attachments: [], lineItems: [], payments: [], invoices: [],
};
const fixture = await startFixture(origin, undefined, [orderPath, editPath, noRequestPath]);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  for (const width of [1440, 390]) {
    const page = await browser.newPage({ viewport: { width, height: 950 }, serviceWorkers: "block" });
    const pageErrors = [];
    page.on("pageerror", error => pageErrors.push(error.message));
    const patches = [];
    let saved = { ...order };
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      const method = route.request().method();
      if (url.pathname === orderApi && method === "GET") return route.fulfill({ json: saved });
      if (url.pathname === orderApi && method === "PATCH") {
        const patch = route.request().postDataJSON();
        patches.push(patch);
        saved = { ...saved, ...patch };
        return route.fulfill({ json: saved });
      }
      if (url.pathname === "/api" + noRequestPath && method === "GET") {
        return route.fulfill({ json: { ...order, orderNumber: "21275", id: noRequestId, deadlineJson: null } });
      }
      if (url.pathname === "/api/invoices" && method === "GET") return route.fulfill({ json: { data: [] } });
      return route.continue();
    });
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.goto(origin + editPath, { waitUntil: "domcontentloaded" });
    const card = page.getByRole("region", { name: "Order details", exact: true });
    const due = card.getByRole("group", { name: "Due Date", exact: true });
    const promised = card.getByRole("group", { name: "Promised Date", exact: true });
    const dueIcon = due.getByRole("button", { name: "Edit Due Date" });
    const promisedIcon = promised.getByRole("button", { name: "Edit Promised Date" });
    const note = due.getByText("Requested: Dec 21, 2026 (not accepted)", { exact: true });
    await expect(note).toBeVisible({ timeout: 20000 });
    await expect(card.getByText(/^(Dec 11, 2026|12\/11\/2026)$/)).toBeVisible();
    await expect(due.getByText("—", { exact: true })).toBeVisible();
    await expect(promised.getByText("—", { exact: true })).toBeVisible();

    const geometry = await note.evaluate(node => {
      const due = node.closest('[aria-label="Due Date"]');
      const row = due.querySelector('button').parentElement;
      const promised = due.parentElement.querySelector('[aria-label="Promised Date"]');
      const note = node.getBoundingClientRect();
      const field = due.getBoundingClientRect();
      const other = promised.getBoundingClientRect();
      const controls = row.getBoundingClientRect();
      const control = row.querySelector("button").getBoundingClientRect();
      const value = row.querySelector("span").getBoundingClientRect();
      return {
        beneath: note.top >= controls.bottom && note.bottom <= field.bottom + 1,
        fits: note.left >= field.left - 1 && note.right <= field.right + 1 && node.scrollWidth <= node.clientWidth + 1,
        clearOfPromised: note.right <= other.left || note.bottom <= other.top || note.top >= other.bottom,
        adjacent: value.right <= control.left && Math.abs((value.top + value.bottom) - (control.top + control.bottom)) <= 2,
        stacked: other.top >= field.bottom,
      };
    });
    expect(geometry).toMatchObject({ beneath: true, fits: true, clearOfPromised: true, adjacent: true });
    if (width === 390) expect(geometry.stacked).toBe(true);

    if (width === 1440) await promisedIcon.click();
    else await promisedIcon.press("Enter");
    const promisedInput = promised.getByLabel("Promised Date", { exact: true });
    await expect(promisedInput).toHaveValue("");
    await expect(due.locator('input[type="date"]')).toHaveCount(0);
    await promised.getByRole("button", { name: "Cancel Promised Date edit" }).press("Enter");
    if (width === 1440) await dueIcon.press("Enter");
    else await dueIcon.click();
    const dueInput = due.getByLabel("Due Date", { exact: true });
    await expect(dueInput).toHaveValue("");
    await expect(promised.locator('input[type="date"]')).toHaveCount(0);
    await expect(note).toBeVisible();
    await dueInput.fill("2026-12-18");
    await due.getByRole("button", { name: "Apply Due Date" }).click();
    const save = page.getByRole("button", { name: "Save Order", exact: true });
    await expect(save).toBeEnabled();
    expect(patches).toHaveLength(0);
    await save.click();
    await expect(page).toHaveURL(origin + orderPath);
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({
      dueDate: expect.stringMatching(/^2026-12-18/),
      deadlineJson: { requested, accepted: { date: "2026-12-18", kind: "date_only" } },
    });
    expect(patches[0]).not.toHaveProperty("promisedDate");

    const read = page.waitForResponse(response => new URL(response.url()).pathname === orderApi && response.request().method() === "GET");
    await page.reload({ waitUntil: "domcontentloaded" });
    const reread = await (await read).json();
    expect(reread).toMatchObject({ dueDate: expect.stringMatching(/^2026-12-18/), promisedDate: null });
    await expect(due.getByText("Dec 18, 2026", { exact: true })).toBeVisible();
    await expect(promised.getByText("—", { exact: true })).toBeVisible();
    await page.goto(origin + noRequestPath, { waitUntil: "domcontentloaded" });
    await expect(dueIcon).toBeVisible();
    await expect(promisedIcon).toBeVisible();
    await expect(card.getByText(/^Requested:/)).toHaveCount(0);
    expect(patches).toHaveLength(1);
    expect(pageErrors).toEqual([]);
    console.log(width + " px: full note below Due Date, both editors accessible, Due Date saved and reloaded, Promised Date blank, no-note case passed.");
    await page.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}
