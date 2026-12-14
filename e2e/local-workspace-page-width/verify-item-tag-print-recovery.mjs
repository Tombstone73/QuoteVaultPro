import { chromium, expect } from "@playwright/test";
import { startFixture } from "./server.mjs";

const [port, orderId, lineId, userId, organizationId, profileId] = process.argv.slice(2);
if (!/^\d+$/.test(port ?? "") || Number(port) < 1024 || Number(port) > 65535 ||
    ![orderId, lineId, userId, organizationId, profileId].every(value => /^[a-f0-9-]{36}$/i.test(value ?? ""))) {
  throw new Error("Expected a disposable loopback print fixture");
}
const origin = "http://127.0.0.1:4244";
const api = "http://127.0.0.1:" + port;
const workspace = "/fulfillment/orders/" + orderId;
const orders = "/api/orders/" + orderId;
const settings = "/settings/printers";
const profileName = "Fixture label profile";
const fixture = await startFixture(origin, undefined, [workspace, settings]);
let browser;
try {
  browser = await chromium.launch({ channel: "chrome", args: [
    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  ] });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, serviceWorkers: "block" });
  context.setDefaultTimeout(20000);
  const attempts = [];
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/auth/session") {
      return route.fulfill({ json: { authenticated: true, user: { id: userId, accountType: "INTERNAL_USER", role: "admin", isAdmin: true } } });
    }
    if (url.pathname === "/api/me/orgs") {
      return route.fulfill({ json: { success: true, data: { orgs: [{ id: organizationId, role: "admin", name: "Print fixture" }], lastActiveOrgId: organizationId } } });
    }
    if (url.pathname.startsWith("/api/direct-print/") || url.pathname.startsWith("/api/printer-profiles") ||
        url.pathname === "/api/local-bridge/admin/agents" || url.pathname === "/api" + workspace ||
        url.pathname.startsWith(orders + "/production-item-labels") || url.pathname === orders + "/direct-print/item-tag") {
      const response = await route.fetch({ url: api + url.pathname + url.search, headers: { ...request.headers(), "x-staff": "admin" } });
      if (request.method() === "POST" && (url.pathname.endsWith("/print") || url.pathname.endsWith("/item-tag"))) {
        const input = request.postDataJSON();
        const output = await response.json();
        const mode = input.options?.mode ?? "standard";
        attempts.push({ mode, profile: input.destinationId, key: request.headers()["idempotency-key"], status: response.status(), job: output.data?.id });
        if (mode === "batches" && attempts.filter(item => item.mode === "batches").length === 1 && response.ok()) {
          return route.fulfill({ status: 503, json: { success: false, error: "Fixture lost the first batch response." } });
        }
      }
      return route.fulfill({ response });
    }
    return route.continue();
  });
  await context.routeWebSocket(/.*/, socket => socket.close());
  const page = await context.newPage();
  await page.goto(origin + workspace, { waitUntil: "domcontentloaded", timeout: 90000 });
  const open = page.getByTestId("fulfillment-line-" + lineId).getByRole("button", { name: "Print Item Tag", exact: true });
  await expect(open).toBeVisible({ timeout: 85000 });
  await open.click();

  const dialog = page.getByRole("dialog", { name: "Print Item Tag" });
  const labelType = dialog.getByLabel("Label type");
  const method = dialog.getByLabel("Print Method");
  const printer = dialog.getByLabel("Printer destination");
  const travelerPrinter = dialog.getByRole("combobox", { name: /^Printer\b(?! destination)/ });
  await expect(method).toHaveValue("printer");
  await travelerPrinter.selectOption(profileId);
  for (const mode of ["description", "panels", "batches"]) {
    await labelType.selectOption(mode);
    await expect(dialog.getByText(profileName + " · Production Item Labels is disabled for this profile.")).toBeVisible();
    await expect(method).toHaveValue("browser");
  }

  await dialog.getByRole("radio", { name: "Partial Quantity of Selected Line Item" }).check();
  await dialog.getByRole("spinbutton", { name: "Partial quantity (of 50)", exact: true }).fill("50");
  const batchSize = dialog.getByLabel("Quantity per batch");
  await batchSize.fill("10");
  const editProfile = dialog.getByRole("link", { name: "Edit " + profileName + " profile" });
  const [profilePage] = await Promise.all([page.waitForEvent("popup"), editProfile.click()]);
  await expect(profilePage).toHaveURL(origin + settings + "?edit=" + profileId);
  const profile = profilePage.getByRole("dialog");
  await expect(profile).toBeVisible();
  await expect(profile.getByRole("checkbox", { name: "Traveler", exact: true })).toBeChecked();
  await profile.getByRole("checkbox", { name: "Production Item Labels", exact: true }).check();
  await expect(profile.getByLabel("Label width (mm)", { exact: true })).toHaveValue("");
  await expect(profile.getByLabel("Label height (mm)", { exact: true })).toHaveValue("");
  await profile.getByLabel("Label width (mm)", { exact: true }).fill("80");
  await profile.getByLabel("Label height (mm)", { exact: true }).fill("50");
  const save = profilePage.waitForResponse(response => response.request().method() === "PATCH" && response.url().endsWith("/api/printer-profiles/" + profileId));
  await profile.getByRole("button", { name: "Save Printer" }).click();
  expect((await save).status()).toBe(200);
  await expect(profile).not.toBeVisible();
  await profilePage.close();

  await dialog.getByRole("button", { name: "Refresh printers" }).click();
  await expect(printer).toHaveValue(profileId);
  await expect(dialog.getByRole("radio", { name: "Partial Quantity of Selected Line Item" })).toBeChecked();
  await expect(batchSize).toHaveValue("10");
  await expect(dialog.getByText("Calculated labels: 5")).toBeVisible();

  async function previewLabels(count) {
    await dialog.getByRole("button", { name: "Preview", exact: true }).click();
    await expect(dialog.getByText(new RegExp(count + " physical labels · " + profileName))).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Print", exact: true })).toBeEnabled();
  }
  const print = () => dialog.getByRole("button", { name: "Print", exact: true }).click();
  await previewLabels(5);
  await print();
  await expect(dialog.getByRole("alert")).toHaveText("Fixture lost the first batch response.");
  await labelType.selectOption("standard");
  await expect(travelerPrinter).toHaveValue(profileId);
  await labelType.selectOption("batches");
  await expect(batchSize).toHaveValue("10");
  await previewLabels(5);
  await print();
  await expect(dialog.getByText(/5 labels · Queued/)).toBeVisible();

  await dialog.getByRole("radio", { name: "Selected Line Item", exact: true }).check();
  await labelType.selectOption("panels");
  await expect(printer).toHaveValue(profileId);
  await dialog.getByLabel("Number of panels").fill("4");
  await dialog.getByLabel("Print panel selection").selectOption("range");
  await dialog.getByLabel("From panel").fill("2");
  await dialog.getByLabel("Through panel").fill("3");
  await dialog.getByRole("button", { name: "Refresh printers" }).click();
  await expect(dialog.getByLabel("From panel")).toHaveValue("2");
  await expect(dialog.getByLabel("Through panel")).toHaveValue("3");
  await previewLabels(2);
  await print();
  await expect(dialog.getByText(/2 labels · Queued/)).toBeVisible();

  await labelType.selectOption("description");
  await expect(printer).toHaveValue(profileId);
  await previewLabels(1);
  await print();
  await expect(dialog.getByText(/1 labels · Queued/)).toBeVisible();

  await labelType.selectOption("standard");
  await expect(travelerPrinter).toHaveValue(profileId);
  await dialog.getByRole("button", { name: "Print to PrintersHero" }).click();
  await expect(dialog.getByText(/Fixture label profile · Queued/)).toBeVisible();

  expect(attempts.map(item => [item.mode, item.profile, item.status])).toEqual([
    ["batches", profileId, 202], ["batches", profileId, 200], ["panels", profileId, 202], ["description", profileId, 202], ["standard", profileId, 202],
  ]);
  expect(attempts[1].key).toBe(attempts[0].key);
  expect(attempts[1].job).toBe(attempts[0].job);
  console.log("Fulfillment sent all four formats to the saved queue. A five-label batch reused its job after the response was lost.");
} finally {
  const stop = setTimeout(() => process.exit(process.exitCode ?? 1), 5000);
  await browser?.close();
  await fixture.close();
  clearTimeout(stop);
}
