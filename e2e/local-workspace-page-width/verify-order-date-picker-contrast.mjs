import { mkdir } from "node:fs/promises";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const origin = "http://127.0.0.1:43873";
const orderPath = "/orders/21274000-0000-4000-8000-000000000001";
const orderApi = "/api" + orderPath;
const output = process.env.PH_DATE_PICKER_SCREENSHOTS;
const baseline = process.env.PH_DATE_PICKER_BASELINE === "1";
const order = {
  id: orderPath.split("/").at(-1), orderNumber: "21274", canonicalState: "new", state: "draft", status: "new",
  label: "Synthetic date picker order", customerId: "qa-customer", customer: { id: "qa-customer", companyName: "Synthetic buyer" },
  priority: "normal", shippingMethod: "pickup", createdAt: "2026-06-01T12:00:00.000Z", updatedAt: "2026-06-01T12:00:00.000Z",
  dueDate: "2026-06-12", promisedDate: "2026-07-14", deadlineJson: null,
  subtotal: "0", total: "0", tax: "0", discount: "0", shippingCents: 0,
  attachments: [], lineItems: [], payments: [], invoices: [],
};
const fields = ["Due Date", "Promised Date"];

function findIndicator(node) {
  if (node.pseudoType === "calendar-picker-indicator" || node.attributes?.includes("-webkit-calendar-picker-indicator")) return node;
  for (const child of [...(node.shadowRoots ?? []), ...(node.pseudoElements ?? []), ...(node.children ?? [])]) {
    const indicator = findIndicator(child);
    if (indicator) return indicator;
  }
}

async function measurePicker(cdp, name) {
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `[aria-label="${name}"] input[type="date"]` });
  const { node } = await cdp.send("DOM.describeNode", { nodeId, depth: -1, pierce: true });
  const indicator = findIndicator(node);
  if (!indicator) throw new Error("Chromium did not expose the native date indicator for " + name);
  const { nodeIds: [indicatorId] } = await cdp.send("DOM.pushNodesByBackendIdsToFrontend", { backendNodeIds: [indicator.backendNodeId] });
  const { computedStyle } = await cdp.send("CSS.getComputedStyleForNode", { nodeId: indicatorId });
  const { model: { content } } = await cdp.send("DOM.getBoxModel", { nodeId: indicatorId });
  const own = Object.fromEntries(computedStyle.map(({ name, value }) => [name, value]));
  return {
    scheme: own["color-scheme"], filter: own.filter, opacity: own.opacity,
    x: (content[0] + content[2]) / 2, y: (content[1] + content[5]) / 2,
  };
}

const fixture = await startFixture(origin, undefined, [orderPath, orderPath + "/edit"]);
let browser;
try {
  if (output) await mkdir(output, { recursive: true });
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  for (const theme of ["light", "dark", "command"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 2, locale: "en-US", serviceWorkers: "block" });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    await page.addInitScript(id => localStorage.setItem("themeId", id), theme);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    let saved = { ...order };
    const patches = [];
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === orderApi && route.request().method() === "GET") return route.fulfill({ json: saved });
      if (url.pathname === orderApi && route.request().method() === "PATCH") {
        const patch = route.request().postDataJSON();
        patches.push(patch);
        saved = { ...saved, ...patch };
        return route.fulfill({ json: saved });
      }
      if (url.pathname === "/api/invoices") return route.fulfill({ json: { data: [] } });
      return route.continue();
    });
    await page.routeWebSocket(/.*/, socket => socket.close());
    await page.goto(origin + orderPath + "/edit", { waitUntil: "domcontentloaded", timeout: 90000 });
    const card = page.getByRole("region", { name: "Order details", exact: true });
    const group = name => card.getByRole("group", { name, exact: true });
    const field = name => group(name).getByLabel(name, { exact: true });
    for (const name of fields) {
      const edit = group(name).getByRole("button", { name: "Edit " + name });
      await expect(edit).toBeVisible({ timeout: 60000 });
      await edit.press("Enter");
      await expect(field(name)).toBeVisible();
    }
    const row = group("Due Date").locator("..");
    await row.scrollIntoViewIfNeeded();
    const computed = {};
    for (const name of fields) {
      const ui = await measurePicker(cdp, name);
      const colorScheme = await field(name).evaluate(input => getComputedStyle(input).colorScheme);
      computed[name] = { colorScheme, scheme: ui.scheme, filter: ui.filter, opacity: ui.opacity };
      if (!baseline) {
        expect(ui).toMatchObject({ scheme: theme === "light" ? "light" : "dark", filter: "none", opacity: "1" });
      }
    }
    console.log(theme, JSON.stringify(computed));
    if (output) await row.screenshot({ path: path.join(output, `${baseline ? "before" : "after"}-${theme}.png`), animations: "disabled" });
    if (!baseline) {
      const values = {
        "Due Date": ["2026-06-12", "2026-06-13"],
        "Promised Date": ["2026-07-14", "2026-07-15"],
      };
      for (const name of fields) {
        const input = field(name);
        const other = field(fields.find(other => other !== name));
        const [original, next] = values[name];
        await input.scrollIntoViewIfNeeded();
        const { x, y } = await measurePicker(cdp, name);
        await page.mouse.click(x, y);
        await expect.poll(() => input.evaluate(element => element.matches(":open"))).toBe(true);
        if (await other.count()) expect(await other.evaluate(element => element.matches(":open"))).toBe(false);
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("Enter");
        await expect(input).toHaveValue(next);
        await expect.poll(() => input.evaluate(element => element.matches(":open"))).toBe(false);
        await group(name).getByRole("button", { name: "Cancel " + name + " edit" }).press("Enter");

        await group(name).getByRole("button", { name: "Edit " + name }).press("Enter");
        await expect(input).toHaveValue(original);
        await input.click({ position: { x: 17, y: 15 } });
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("ArrowUp");
        await expect(input).toHaveValue(next);
        await group(name).getByRole("button", { name: "Apply " + name }).press("Enter");
      }
      expect(patches).toHaveLength(0);
      await page.getByRole("button", { name: "Save Order", exact: true }).click();
      await expect(page).toHaveURL(origin + orderPath);
      expect(patches).toHaveLength(1);
      expect(patches[0]).toMatchObject({ dueDate: expect.stringMatching(/^2026-06-13/), promisedDate: expect.stringMatching(/^2026-07-15/) });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(group("Due Date").getByText("Jun 13, 2026", { exact: true })).toBeVisible();
      await expect(group("Promised Date").getByText("Jul 15, 2026", { exact: true })).toBeVisible();
      expect(errors).toEqual([]);
      console.log(theme + ": both native pickers opened and accepted a date, Cancel restored the saved dates, and keyboard edits survived save and reload.");
    }
    await page.close();
  }
} finally {
  await browser?.close();
  await fixture.close();
}