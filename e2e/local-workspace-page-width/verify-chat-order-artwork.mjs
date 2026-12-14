import { readFile } from "node:fs/promises";
import path from "node:path";
import { request } from "node:http";
import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, userId, organizationId, root, label, inspect, prepare] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535 ||
    ![userId, organizationId].every(value => /^[a-f0-9-]{36}$/i.test(value ?? "")) || !root || !label || !inspect || !prepare) {
  throw new Error("Expected a disposable loopback chat fixture");
}
const origin = "http://127.0.0.1:4233";
const api = "http://127.0.0.1:" + port;
const routes = [];
const headers = { "x-test-session": userId, "x-organization-id": organizationId };
const isUpload = (method, pathname) => method === "POST" &&
  /^\/api\/assistant\/conversations\/[a-f0-9-]{36}\/attachments$/.test(pathname);
const fixture = await startFixture(origin, undefined, routes, (incoming, outgoing, url) => {
  if (!isUpload(incoming.method, url.pathname)) return false;
  // Forward the original stream. Browser request interception omits multipart file bytes.
  const upstream = request(api + url.pathname, { method: incoming.method, headers: { ...incoming.headers, ...headers } }, response => {
    outgoing.writeHead(response.statusCode, response.headers);
    response.pipe(outgoing);
  });
  upstream.on("error", () => outgoing.destroy());
  incoming.on("aborted", () => upstream.destroy());
  incoming.pipe(upstream);
  return true;
});
const filenames = [1, 2, 3, 4].map(panel => "Panel-" + panel + ".pdf");
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", args: [
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
  const page = await browser.newPage({ viewport: { width: 1600, height: 1050 }, serviceWorkers: "block" });
  page.setDefaultTimeout(20000);
  let confirmed;
  await page.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (isUpload(route.request().method(), url.pathname)) return route.continue();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: "INTERNAL_USER", role: "admin", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "admin", name: "Fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (/^\/api\/(?:assistant\/|orders(?:\/|$)|order-line-items\/|artwork\/)/.test(url.pathname)) {
      if (url.pathname.endsWith("/confirmations") && route.request().method() === "POST") {
        confirmed = { path: url.pathname, data: route.request().postDataJSON() };
      }
      return route.fulfill({ response: await route.fetch({
        url: api + url.pathname + url.search, headers: { ...route.request().headers(), ...headers },
      }) });
    }
    return route.continue();
  });
  await page.routeWebSocket(/.*/, socket => socket.close());
  await page.goto(origin + "/orders", { waitUntil: "domcontentloaded", timeout: 90000 });
  const open = page.getByRole("button", { name: "Open PrintersHero assistant", exact: true });
  await expect(open).toBeEnabled({ timeout: 85000 });
  await open.click();
  await page.getByRole("button", { name: "New chat", exact: true }).click();
  const composer = page.getByPlaceholder("Ask about this workspace");
  await expect(composer).toBeEnabled();
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files", exact: true }).click();
  const uploads = [];
  const uploadFinished = response => {
    if (response.request().method() === "POST" && response.url().endsWith("/attachments")) uploads.push(response);
  };
  page.on("response", uploadFinished);
  await (await choosing).setFiles(filenames.map(name => path.join(root, name)));
  for (const name of filenames) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  await expect.poll(() => uploads.length, { timeout: 20000 }).toBe(4);
  page.off("response", uploadFinished);
  for (const response of uploads) {
    expect({ status: response.status(), error: (await response.json()).error }).toEqual({ status: 201, error: undefined });
  }
  await composer.fill(inspect);
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await send.click();
  await expect(page.getByText("Inspected four panels.", { exact: true })).toBeVisible({ timeout: 45000 });
  await composer.fill(prepare);
  await send.click();
  const goButton = page.getByRole("button", { name: /^GO: Create order/i });
  await expect(goButton).toBeVisible({ timeout: 45000 });
  const review = page.getByRole("region", { name: /^Execution plan: Create order/i });
  const orderPanels = [3, 1, 4, 2];
  const reviewText = await review.innerText();
  let priorIndex = -1;
  for (const panel of orderPanels) {
    const next = reviewText.indexOf(filenames[panel - 1], priorIndex + 1);
    expect(next).toBeGreaterThan(priorIndex);
    expect(reviewText.slice(priorIndex + 1, next)).toContain("Print panel " + panel);
    priorIndex = next;
  }
  const confirmation = page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/confirmations"));
  await goButton.click();
  const go = await confirmation;
  if (!go.ok()) throw new Error("Protected confirmation failed: " + (await go.json()).error?.code);
  const retry = await page.request.post(api + confirmed.path, { headers, data: confirmed.data });
  expect(retry.status()).toBe(200);

  const listed = await page.request.get(api + "/api/orders", { headers, params: { search: label } });
  expect(listed.status()).toBe(200);
  const result = await listed.json();
  const matches = (Array.isArray(result) ? result : result.items).filter(order => order.label === label);
  expect(matches).toHaveLength(1);
  const orderPath = "/orders/" + matches[0].id;
  routes.push(orderPath);
  await page.goto(origin + orderPath, { waitUntil: "domcontentloaded" });
  for (const [index, panel] of orderPanels.entries()) {
    const name = filenames[panel - 1];
    await page.getByRole("button", { name: "View artwork for Line " + (index + 1), exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading")).toContainText(name);
    const reading = page.waitForResponse(res => res.url().includes("/api/artwork/file-records/") && res.url().includes("variant=original"));
    await dialog.getByRole("button", { name: "Download original", exact: true }).first().click();
    expect(await (await reading).body()).toEqual(await readFile(path.join(root, name)));
    await dialog.getByRole("button", { name: "Close viewer", exact: true }).click();
    await expect(dialog).toBeHidden();
  }
  console.log("Browser New Chat inspected four PDFs, reviewed reordered line assignments, confirmed and retried one order, and opened each matching original from Order Details.");
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
