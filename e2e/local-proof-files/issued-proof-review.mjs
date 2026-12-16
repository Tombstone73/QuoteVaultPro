import { chromium, expect } from "@playwright/test";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import { startFixture } from "../local-workspace-page-width/server.mjs";

const [port, args] = process.argv.slice(2);
if (!/^\d+$/.test(port)) throw new Error("Disposable proof fixture required");
const { shared, separate, legacy, sharedToken, legacyToken } = JSON.parse(args);
const backend = "http://127.0.0.1:" + port;
const uiPort = Number(process.env.PH_ISSUED_PROOF_UI_PORT ?? 4250);
if (!Number.isInteger(uiPort) || uiPort < 1024 || uiPort > 65535) throw new Error("Invalid loopback browser port");
const origin = "http://127.0.0.1:" + uiPort;
const artifacts = process.env.PH_ISSUED_PROOF_CAPTURE_DIR;
const hasBaseline = Boolean(artifacts && await stat("e2e/local-proof-files/.before-proof-review.tsx").catch(() => null));
const path = id => "/portal/proofs/" + id;
const tokenPath = token => "/portal/proof/" + token;
const server = await startFixture(origin, "/e2e/local-proof-files/issued-proof-fixture.tsx",
  ["/portal/proofs", path(shared), path(separate), path(legacy), tokenPath(sharedToken), tokenPath(legacyToken)]);
const browser = await chromium.launch({ channel: "chrome", headless: true,
  args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"] });
async function makePage(preview = false) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1050 },
    serviceWorkers: "block", acceptDownloads: true, reducedMotion: "reduce" });
  await context.route("**/*", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.startsWith("/api/portal/")) {
      return route.fulfill({ response: await route.fetch({ url: backend + url.pathname + url.search,
        headers: { ...route.request().headers(), ...(preview && { "x-proof-fixture-preview": "1" }) } }) });
    }
    return route.continue();
  });
  await context.routeWebSocket(/.*/, socket => socket.close());
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.on("pageerror", error => console.error("Fixture document error:", error.message));
  return page;
}
const open = (page, relativePath) => page.goto(origin + relativePath, { waitUntil: "domcontentloaded", timeout: 90000 });
const snapshot = (page, name) => artifacts && page.screenshot({ path: join(artifacts, name), animations: "disabled", fullPage: true });
const waitForCanvas = async (page) => {
  const canvas = page.getByTestId("attachment-viewer-pdf-canvas");
  await expect(canvas).toBeVisible({ timeout: 30000 });
  await expect.poll(() => canvas.evaluate(node => node.width), { timeout: 15000 }).toBeGreaterThan(100);
  return canvas;
};
const view = (page, name) => page.getByRole("group", { name: "Issued proof views" }).getByRole("button", { name, exact: true });
const magenta = canvas => canvas.evaluate(node => {
  const data = node.getContext("2d").getImageData(0, 0, node.width, node.height).data;
  let hits = 0;
  for (let offset = 0; offset < data.length; offset += 4) {
    if (data[offset] > 180 && data[offset + 1] < 105 && data[offset + 2] > 180 && data[offset + 3] > 200) hits++;
  }
  return hits;
});
async function download(page) {
  const event = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download Proof File", exact: true }).click();
  const saved = await event;
  const localPath = await saved.path();
  expect(localPath).toBeTruthy();
  const bytes = await readFile(localPath);
  const pdf = await PDFDocument.load(bytes);
  return { filename: saved.suggestedFilename(), hash: createHash("sha256").update(bytes).digest("hex"),
    pages: pdf.getPages().map(p => [p.getWidth(), p.getHeight(), p.getRotation().angle]) };
}
try {
  const customer = await makePage();
  if (hasBaseline) {
    await open(customer, path(legacy) + "?before=1");
    const button = customer.getByRole("button", { name: "Download Proof File" });
    await expect(button).toBeVisible({ timeout: 60000 });
    await expect(customer.getByTestId("attachment-viewer-pdf-canvas")).toHaveCount(0);
    await snapshot(customer, "proof-review-before.png");
  }

  await open(customer, "/portal/proofs");
  await customer.locator('a[href="' + path(shared) + '"]').first().click({ timeout: 60000 });
  const artwork = view(customer, "Artwork");
  await expect(artwork).toHaveAttribute("aria-pressed", "true", { timeout: 60000 });
  await expect(customer.getByText("Same artwork on both sides", { exact: true })).toBeVisible();
  await expect(customer.getByText("Check the magenta trim line.", { exact: true })).toBeVisible();
  const canvas = await waitForCanvas(customer);
  await expect.poll(() => magenta(canvas)).toBeGreaterThan(30);
  const fullWidth = await canvas.evaluate(node => node.getBoundingClientRect().width);
  const viewportWidth = await customer.getByRole("region", { name: "PDF page viewport" }).evaluate(node => node.clientWidth);
  expect(viewportWidth).toBeGreaterThan(750);
  const viewport = customer.getByRole("region", { name: "PDF page viewport" });
  expect(await viewport.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await snapshot(customer, "proof-review-after-desktop.png");
  for (let i = 0; i < 7; i++) await customer.getByRole("button", { name: "Zoom in", exact: true }).click();
  await expect.poll(() => canvas.evaluate(node => node.getBoundingClientRect().width)).toBeGreaterThan(fullWidth * 2);
  await expect.poll(() => magenta(canvas)).toBeGreaterThan(100);
  expect(await viewport.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  await viewport.evaluate(node => node.scrollLeft = Math.min(200, node.scrollWidth - node.clientWidth));
  expect(await viewport.evaluate(node => node.scrollLeft)).toBeGreaterThan(0);
  await viewport.evaluate(node => { node.scrollLeft = 0; node.scrollTop = 0; });
  await snapshot(customer, "proof-review-after-zoom.png");

  await view(customer, "Proof document").click();
  await expect(customer.getByRole("button", { name: "Page 1/3", exact: true })).toBeVisible();
  await customer.getByRole("button", { name: "Next page" }).click();
  await expect(customer.getByRole("button", { name: "Page 2/3", exact: true })).toBeVisible();
  await customer.getByTitle("Actual size", { exact: true }).click();
  await expect.poll(() => canvas.evaluate(node => node.getBoundingClientRect().width)).toBe(2592);
  expect(await viewport.evaluate(node => {
    const page = node.querySelector("canvas").getBoundingClientRect();
    const pane = node.getBoundingClientRect();
    const offset = page.top - pane.top - node.clientTop;
    return Math.abs(offset - parseFloat(getComputedStyle(node).paddingTop));
  })).toBeLessThanOrEqual(1);
  const saved = await download(customer);
  expect(saved.filename).toBe("21288-oppbogga-Proof-v1.pdf");
  expect(saved.pages).toEqual([[612, 792, 0], [2592, 576, 0], [612, 792, 0]]);

  await customer.setViewportSize({ width: 390, height: 844 });
  await artwork.click();
  await waitForCanvas(customer);
  expect(await customer.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await snapshot(customer, "proof-review-after-narrow.png");
  await customer.setViewportSize({ width: 1600, height: 1050 });

  const token = await makePage();
  await open(token, tokenPath(sharedToken));
  await expect(view(token, "Artwork")).toHaveAttribute("aria-pressed", "true", { timeout: 60000 });
  await waitForCanvas(token);
  const replaced = await fetch(backend + "/__issued_proof_fixture/replace", { method: "POST" });
  expect(replaced.status).toBe(200);
  await token.reload({ waitUntil: "domcontentloaded", timeout: 90000 });
  await expect(view(token, "Artwork")).toHaveAttribute("aria-pressed", "true", { timeout: 60000 });
  expect(await download(token)).toEqual(saved);
  await open(customer, path(shared));
  await expect(customer.getByText("OppBogga", { exact: true })).toBeVisible();
  expect(await download(customer)).toEqual(saved);

  const staff = await makePage(true);
  await open(staff, path(separate));
  await expect(view(staff, "Front artwork")).toHaveAttribute("aria-pressed", "true", { timeout: 60000 });
  await expect(staff.getByRole("button", { name: "Approve Proof" })).toBeDisabled();
  await expect(view(staff, "Back artwork")).toBeVisible();
  await view(staff, "Back artwork").click();
  await expect(staff.getByRole("button", { name: "Page 1/2", exact: true })).toBeVisible();
  await staff.getByRole("button", { name: "Next page" }).click();
  await expect(staff.getByRole("button", { name: "Page 2/2", exact: true })).toBeVisible();
  await staff.getByRole("button", { name: "Fit Width", exact: true }).click();
  await expect(staff.getByRole("button", { name: "Page 2/2", exact: true })).toBeVisible();
  const denied = await fetch(backend + "/api/portal/proofs/" + separate + "/approve", {
    method: "POST", headers: { "x-proof-fixture-preview": "1", "content-type": "application/json" }, body: "{}",
  });
  expect(denied.status).toBe(403);
  await open(customer, path(separate));
  await customer.getByRole("button", { name: "Approve Proof" }).click({ timeout: 60000 });
  await expect(customer.getByText("Approved", { exact: true }).first()).toBeVisible();

  await open(token, tokenPath(legacyToken));
  await expect(token.getByText(/without dedicated artwork pages/)).toBeVisible({ timeout: 60000 });
  await waitForCanvas(token);
  await expect(view(token, "Artwork")).toHaveCount(0);
  const historical = await download(token);
  expect(historical.filename).toBe("21289-Proof-v1.pdf");
  expect(historical.pages).toEqual([[612, 792, 0]]);
  const legacyBytes = await fetch(backend + "/api/portal/proofs/" + legacy + "/file");
  expect(legacyBytes.status).toBe(200);
  expect(historical.hash).toBe(createHash("sha256").update(Buffer.from(await legacyBytes.arrayBuffer())).digest("hex"));
  console.log(JSON.stringify({ filename: saved.filename, pages: saved.pages, historicalFilename: historical.filename,
    viewerWidth: viewportWidth, canvasFitWidth: fullWidth, desktop: 1600, mobile: 390, before: hasBaseline,
    stableIssuedBytes: true, customerApproved: true, previewWriteDenied: true }));
} finally {
  await browser.close();
  let timer;
  try {
    await Promise.race([server.close(), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
  } finally { clearTimeout(timer); }
}
