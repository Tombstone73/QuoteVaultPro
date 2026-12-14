import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, orderId, userId, organizationId, rollLineId] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535
  || ![orderId, userId, organizationId, rollLineId].every(value => /^[a-f0-9-]{36}$/i.test(value ?? ""))) {
  throw new Error("Expected a disposable loopback Order Details fixture");
}

const origin = "http://127.0.0.1:4231";
const orderPath = "/orders/" + orderId;
const fixture = await startFixture(origin, undefined, [orderPath]);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", args: [
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, serviceWorkers: "block" });
  page.setDefaultTimeout(18000);
  const copyKeys = [];
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: "STAFF", role: "admin", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "admin", name: "Fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (/^\/api\/(?:orders|quotes)\/[a-f0-9-]{36}(?:\/|$)/i.test(url.pathname)) {
      const response = await route.fetch({ url: "http://127.0.0.1:" + port + url.pathname + url.search });
      if (url.pathname.endsWith("/duplicate-as-quote")) {
        copyKeys.push(route.request().headers()["idempotency-key"]);
        // The first commit really took place. Lose only the response to exercise replay.
        if (copyKeys.length === 1 && response.ok()) return route.abort();
      }
      return route.fulfill({ response });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + orderPath, { waitUntil: "domcontentloaded", timeout: 90000 });
  const copy = page.getByRole("button", { name: "Duplicate as Quote", exact: true });
  await expect(copy).toBeVisible({ timeout: 80000 });
  await copy.click();
  await expect(page.getByText("Could not duplicate as quote", { exact: true })).toBeVisible();
  const replay = page.waitForResponse(res => res.url().endsWith("/duplicate-as-quote"));
  await copy.click();
  const response = await replay;
  expect(response.status()).toBe(200);
  expect(copyKeys).toHaveLength(2);
  expect(copyKeys[1]).toBe(copyKeys[0]);
  const { id: quoteId } = (await response.json()).data;
  await expect(page).toHaveURL(origin + "/quotes/" + quoteId + "/edit");
  await expect(page.getByText("Quote copy buyer", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Fixture Roll", { exact: true })).toBeVisible();
  await expect(page.getByText("Historical Flatbed", { exact: true })).toBeVisible();
  await expect(page.getByText("$63.85", { exact: true }).first()).toBeVisible();

  const quotePath = "/api/quotes/" + quoteId;
  const artwork = await page.evaluate(async path => {
    const quote = await (await fetch(path)).json();
    const result = await fetch(path + "/line-items/" + quote.lineItems[0].id + "/files");
    return result.json();
  }, quotePath);
  expect(JSON.stringify(artwork)).toContain("front.pdf");
  expect(JSON.stringify(artwork)).toContain("back.pdf");
  expect(JSON.stringify(artwork)).toContain("notes.pdf");
  expect(JSON.stringify(artwork)).not.toContain("customer-po.pdf");

  await page.getByRole("button", { name: "Edit line name: Panel A" }).click();
  const title = page.getByRole("textbox", { name: "Line item name" });
  await title.fill("Browser edited quote only");
  await title.press("Enter");
  const saved = page.waitForResponse(res => res.request().method() === "PATCH" && res.url().endsWith("/editor-save"));
  await page.getByRole("button", { name: /^(Save|Save Changes)$/ }).first().click();
  expect((await saved).ok()).toBe(true);

  await page.getByRole("button", { name: "Convert to Order", exact: true }).click();
  const conversion = page.getByRole("dialog", { name: "Convert Quote to Order" });
  await expect(conversion).toBeVisible();
  await conversion.getByRole("checkbox", { name: /Line 2/ }).uncheck();
  await expect(conversion).toContainText("Selected subtotal $25.00");
  const orderSaved = page.waitForResponse(res => res.url().endsWith("/convert-to-order"));
  await conversion.getByRole("button", { name: "Create Order" }).click();
  const convertResponse = await orderSaved;
  const data = await convertResponse.json();
  if (!convertResponse.ok()) throw new Error(data.message ?? "Order could not be created");
  const newOrderId = data.data.order.id;
  expect(newOrderId).not.toBe(orderId);
  await expect(page).toHaveURL(origin + "/orders/" + newOrderId);
  await page.goto(origin + orderPath, { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("button", { name: "Duplicate as Quote", exact: true })).toBeVisible();
  const originalLine = page.locator('[data-line-key="' + rollLineId + '"]');
  await expect(originalLine).toBeVisible();
  await expect(originalLine.getByText("Panel A", { exact: true })).toBeVisible();
  const reopened = await page.evaluate(async path => (await fetch("/api" + path)).json(), orderPath);
  expect(Number(reopened.total)).toBe(63.85);
  console.log("Order Details and Quote editor used the native routes for copy, lost-response retry, edit, and selected-line conversion.");
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
