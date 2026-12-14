import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, orderId, userId, organizationId, goal] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535 ||
    ![orderId, userId, organizationId].every(value => /^[a-f0-9-]{36}$/i.test(value ?? "")) || !goal) {
  throw new Error("Expected a disposable loopback chat fixture");
}
const origin = "http://127.0.0.1:4233";
const api = "http://127.0.0.1:" + port;
const orderPath = "/orders/" + orderId;
const fixture = await startFixture(origin, undefined, [orderPath]);
const headers = { "x-test-session": userId, "x-organization-id": organizationId };
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", args: [
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
  const page = await browser.newPage({ viewport: { width: 1500, height: 1050 }, serviceWorkers: "block" });
  page.setDefaultTimeout(20000);
  let confirmed;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: "INTERNAL_USER", role: "admin", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "admin", name: "Fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (url.pathname.startsWith("/api/assistant/") || url.pathname === "/api" + orderPath) {
      const forwarded = { ...route.request().headers(), ...headers };
      if (url.pathname.endsWith("/confirmations") && route.request().method() === "POST") {
        confirmed = { path: url.pathname, data: route.request().postDataJSON() };
      }
      return route.fulfill({ response: await route.fetch({ url: api + url.pathname + url.search, headers: forwarded }) });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + orderPath, { waitUntil: "domcontentloaded", timeout: 90000 });
  const open = page.getByRole("button", { name: "Open PrintersHero assistant", exact: true });
  await expect(open).toBeEnabled({ timeout: 85000 });
  await open.click();
  const created = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/api/assistant/conversations"));
  const loaded = page.waitForResponse(res => res.request().method() === "GET" && /\/api\/assistant\/conversations\/[a-f0-9-]{36}$/.test(res.url()));
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  expect((await created).status()).toBe(201);
  expect((await loaded).status()).toBe(200);
  const composer = page.getByPlaceholder("Ask about this workspace");
  await expect(composer).toBeEnabled();
  await composer.fill(goal);
  await page.getByRole("button", { name: "Send message", exact: true }).click();

  await expect(page.getByText(/Ready to add one line .* at \$9\.20/).first()).toBeVisible({ timeout: 45000 });
  await expect(page.getByText("Missing panel", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByText("30 × 18 in", { exact: true }).filter({ visible: true }).first()).toBeVisible();
  const nativeRead = "/api/orders/" + orderId + "/line-items";
  let saved = await (await page.request.get(api + nativeRead, { headers })).json();
  expect(saved).toHaveLength(2);

  const confirmation = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/confirmations"));
  await page.getByRole("button", { name: /^GO: Add order line/i }).click();
  const go = await confirmation;
  if (!go.ok()) throw new Error("Protected confirmation failed: " + (await go.json()).error?.code);
  const retry = await page.request.post(api + confirmed.path, { headers, data: confirmed.data });
  expect(retry.status()).toBe(200);
  saved = await (await page.request.get(api + nativeRead, { headers })).json();
  expect(saved.map(row => row.description).sort()).toEqual(["Existing panel", "Existing panel", "Missing panel"]);
  console.log("Browser New Chat sent the request, displayed the $9.20 missing line, and confirmed it once through GO after retry.");
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
