import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, quoteId, userId, organizationId, optionsId, optionsNumber, untouchedNumber] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535
  || ![quoteId, userId, organizationId, optionsId].every(value => /^[a-f0-9-]{36}$/i.test(value ?? ""))) {
  throw new Error("Expected a disposable loopback quote conversion fixture");
}
const origin = "http://127.0.0.1:4218";
const quotePath = "/quotes/" + quoteId;
const fixture = await startFixture(origin, "/e2e/local-workspace-page-width/quote-line-conversion-fixture.tsx", [quotePath, "/quotes"]);
let browser, page;
try {
  browser = await chromium.launch({ channel: "chrome", headless: true,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
  page = await browser.newPage({ viewport: { width: 1440, height: 1050 }, serviceWorkers: "block" });
  page.on("pageerror", error => console.error(error.message));
  page.setDefaultTimeout(12000);
  let posts = 0;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: "STAFF", role: "owner", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "owner", name: "Fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (url.pathname === "/api/quotes" || [quoteId, optionsId].some(id => url.pathname.startsWith("/api/quotes/" + id))) {
      if (route.request().method() === "POST" && url.pathname.endsWith("/convert-to-order")) posts++;
      const response = await route.fetch({ url: "http://127.0.0.1:" + port + url.pathname + url.search });
      return route.fulfill({ response });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  const quote = () => page.goto(origin + quotePath, { waitUntil: "commit", timeout: 15000 });
  const dialog = page.getByRole("dialog", { name: "Convert Quote to Order" });
  const open = (name = "Convert to Order") => page.getByRole("button", { name, exact: true }).click({ timeout: 80000 });
  const line = number => dialog.getByRole("checkbox", { name: new RegExp("Line " + number + " · Panel") });
  const create = dialog.getByRole("button", { name: "Create Order" });
  const posted = async () => {
    const response = await page.waitForResponse(reply => reply.url().endsWith("/convert-to-order"));
    if (!response.ok()) throw new Error("Quote conversion HTTP " + response.status() + ": " + (await response.json()).message);
    return response;
  };

  await page.goto(origin + "/quotes", { waitUntil: "commit" });
  const row = number => page.getByRole("row").filter({ has: page.getByText(number, { exact: true }) });
  const options = row(optionsNumber);
  const untouched = row(untouchedNumber);
  const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
  await expect(options.getByText("Draft", { exact: true })).toBeVisible({ timeout: 80000 });
  await options.getByTitle("Convert to order").click();
  await line(1).uncheck();
  await line(3).uncheck();
  await cancel.click();
  expect(posts).toBe(0);
  await expect(options.getByText("Draft", { exact: true })).toBeVisible();
  await options.getByTitle("Convert to order").click();
  await line(1).uncheck();
  await line(3).uncheck();
  await expect(dialog).toContainText("Selected subtotal $30.00");
  const conversion = posted();
  await create.click();
  const selected = (await (await conversion).json()).data.order;
  await expect(page).toHaveURL(new RegExp("/orders/" + selected.id));
  await page.getByRole("link", { name: "Quotes" }).click();
  const converted = options.getByText("Converted", { exact: true });
  await expect(converted).toBeVisible();
  await page.reload();
  await expect(converted).toBeVisible();
  await expect(untouched.getByText("Draft", { exact: true })).toBeVisible();
  await expect(options.getByTitle("Edit quote")).toBeEnabled();
  await page.getByRole("tab", { name: "Converted", exact: true }).click();
  await expect(untouched).toHaveCount(0);
  await expect(converted).toBeVisible();
  await options.getByTitle("Convert to order").click();
  await expect(line(1)).toBeChecked();
  await expect(line(2)).toBeDisabled();
  await expect(line(3)).toBeChecked();
  await cancel.click();
  expect(posts).toBe(1);
  console.log("Quotes verified Cancel, one selected option, return, reload, untouched draft, Converted tab and remaining options.");

  posts = 0;
  await quote();
  await open();
  await expect(dialog).toContainText("Selected subtotal $100.00", { timeout: 12000 });
  await dialog.getByRole("checkbox", { name: "Select all eligible lines" }).uncheck();
  await expect(create).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(posts).toBe(0);

  await open();
  await expect(line(1)).toBeChecked();
  await expect(line(2)).toBeChecked();
  await expect(line(3)).toBeChecked();
  await line(2).uncheck();
  await expect(dialog).toContainText("2 of 3 eligible lines selected");
  await expect(dialog).toContainText("Selected subtotal $70.00");
  let response = posted();
  await create.click();
  const first = (await (await response).json()).data.order;
  await expect(page).toHaveURL(new RegExp("/orders/" + first.id));
  await quote();
  await open();
  await expect(line(1)).toBeDisabled();
  await expect(line(3)).toBeDisabled();
  await expect(line(2)).toBeChecked();
  await expect(dialog.getByRole("link", { name: "Order #" + first.orderNumber, exact: true }).first()).toHaveAttribute("href", "/orders/" + first.id);
  await expect(dialog).toContainText("Selected subtotal $30.00");
  response = posted();
  await create.click();
  const second = (await (await response).json()).data.order;
  expect(second.id).not.toBe(first.id);
  await expect(page).toHaveURL(new RegExp("/orders/" + second.id));
  await quote();
  await open("View converted lines");
  await expect(dialog).toContainText("This quote has already been converted.");
  for (const order of [first, second]) {
    await expect(dialog.getByRole("link", { name: "Order #" + order.orderNumber, exact: true }).first()).toHaveAttribute("href", "/orders/" + order.id);
  }
  await expect(dialog.getByRole("button", { name: "Create Order" })).toHaveCount(0);
  expect(posts).toBe(2);
  console.log("Quote editor verified Cancel, selected subtotal, conversion of lines 1 and 3, reload with only line 2 eligible, and both order links after completion.");
} catch (error) {
  console.error(error);
  if (page) console.error((await page.locator("body").innerText({ timeout: 1000 }).catch(() => "")).slice(0, 2000));
  process.exitCode = 1;
} finally {
  const shutdown = setTimeout(() => process.exit(process.exitCode ?? 1), 4000);
  await browser?.close();
  await fixture.close();
  clearTimeout(shutdown);
}
