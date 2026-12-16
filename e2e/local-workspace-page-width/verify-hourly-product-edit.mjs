import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, organizationId, userId, productId] = process.argv.slice(2);
if (!Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535 ||
    ![organizationId, userId, productId].every(id => /^[a-f0-9-]{36}$/i.test(id ?? ""))) {
  throw new Error("Expected a disposable loopback Product Catalog fixture");
}
const origin = "http://127.0.0.1:4286";
const api = "http://127.0.0.1:" + port;
const productPath = "/api/products/" + productId;
const editPath = "/products/" + productId + "/edit";
const fixture = await startFixture(origin, undefined, ["/products", editPath]);
let browser;
let page;
try {
  browser = await chromium.launch({
    channel: "chrome",
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1050 }, serviceWorkers: "block" });
  await context.routeWebSocket(/.*/, socket => socket.close());
  let writes = 0;
  const omitTreeOnce = new WeakSet();
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, email: "fixture@example.invalid",
        lastActiveOrgId: organizationId, accountType: "INTERNAL_USER", role: "admin", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "admin",
        slug: organizationId, name: "Hourly pricing fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (["/api/materials", "/api/product-types", "/api/pricing-formulas"].includes(url.pathname)) {
      return route.fulfill({ json: [] });
    }
    if (url.pathname === "/api/products" || url.pathname.startsWith(productPath) ||
        url.pathname.startsWith("/api/pbv2/pricing-preview")) {
      if (url.pathname === productPath && request.method() === "PATCH") writes++;
      const response = await route.fetch({ url: api + url.pathname + url.search });
      if (url.pathname === productPath && request.method() === "GET" && omitTreeOnce.delete(request.frame().page())) {
        const body = await response.json();
        delete body.pbv2ActiveTreeVersionId;
        return route.fulfill({ response, json: body });
      }
      return route.fulfill({ response });
    }
    return route.continue();
  });

  const open = async page => {
    await page.goto(origin + "/products", { waitUntil: "commit", timeout: 90000 });
    const row = page.getByRole("row").filter({ hasText: "Hourly Service fixture" });
    await expect(row).toBeVisible({ timeout: 85000 });
    await row.getByRole("button").nth(1).click();
    await expect(page).toHaveURL(origin + editPath);
    const input = page.getByText("Hourly Rate ($/hr)", { exact: true }).locator("..").locator("input");
    await expect(input).toBeVisible();
    return input;
  };
  const save = page => page.getByRole("button", { name: "Save Changes", exact: true });
  const waitForPatch = page => page.waitForResponse(response =>
    new URL(response.url()).pathname === productPath && response.request().method() === "PATCH");

  page = await context.newPage();
  page.setDefaultTimeout(20000);
  omitTreeOnce.add(page);
  const rate = await open(page);
  await expect(rate).toHaveValue("40");
  await rate.clear();
  const stalePage = await context.newPage();
  const staleRate = await open(stalePage);
  await expect(staleRate).toHaveValue("40");

  // Chromium's keyboard path must preserve the decimal point and zero.
  for (const [index, digit] of [..."50.05"].entries()) {
    await rate.pressSequentially(digit);
    await expect(rate).toHaveValue("50.05".slice(0, index + 1));
  }
  await rate.clear();
  await save(page).click();
  await expect(page.getByText("Enter an hourly rate of zero or more with up to two decimal places.")).toBeVisible();
  expect(writes).toBe(0);

  for (const [index, digit] of [..."50.25"].entries()) {
    await rate.pressSequentially(digit);
    await expect(rate).toHaveValue("50.25".slice(0, index + 1));
  }
  await rate.clear();

  await page.bringToFront();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.evaluate(() => navigator.clipboard.writeText("50.25"));
  await rate.focus();
  await rate.press("Control+V");
  await expect(rate).toHaveValue("50.25");
  const firstSave = waitForPatch(page);
  await save(page).click();
  const first = await firstSave;
  expect(first.status()).toBe(200);
  expect(first.request().postDataJSON()).toEqual({
    pricingProfileConfig: expect.objectContaining({ formulaVariables: expect.objectContaining({ hourly_rate: 50.25 }) }),
    expectedUnversionedUpdatedAt: expect.any(String),
  });
  await expect(page.getByText("Product saved", { exact: true })).toBeVisible();

  await staleRate.fill("70.50");
  const staleSave = waitForPatch(stalePage);
  await save(stalePage).click();
  const stale = await staleSave;
  expect(stale.status()).toBe(409);
  expect((await stale.json()).message).toContain("The live Product changed");
  await expect(staleRate).toHaveValue("70.50");

  const fresh = await context.newPage();
  const reopenedRate = await open(fresh);
  await expect(reopenedRate).toHaveValue("50.25");
  const hours = fresh.getByText("Billable Hours", { exact: true }).locator("..").getByRole("spinbutton");
  await expect(hours).toHaveAttribute("step", "0.25");
  const price = (quantity) => fresh.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/pbv2/pricing-preview" &&
    response.request().method() === "POST" && response.request().postDataJSON().quantity === quantity);
  const twoHours = price(2);
  await hours.fill("2");
  const calculation = await twoHours;
  expect(calculation.status(), await calculation.text()).toBe(200);
  await expect(fresh.getByText("$100.50", { exact: true }).first()).toBeVisible();
  const quarterHours = price(1.25);
  await hours.fill("1.25");
  const quarterCalculation = await quarterHours;
  expect(quarterCalculation.status(), await quarterCalculation.text()).toBe(200);
  await expect(fresh.getByText("$62.81", { exact: true }).first()).toBeVisible();
  await hours.fill("1.10");
  await expect(fresh.getByText("Billable hours must use 0.25-hour increments.").first()).toBeVisible();
  console.info("Catalog browser verified typing 50.05 and 50.25, clearing and pasting, a missing field refetch, live Save, a stale tab, and fresh-tab pricing at 2 and 1.25 hours.");
} catch (error) {
  console.error(error);
  if (page) console.error((await page.locator('body').innerText({ timeout: 1000 }).catch(() => '')).slice(0, 1600));
  process.exitCode = 1;
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
