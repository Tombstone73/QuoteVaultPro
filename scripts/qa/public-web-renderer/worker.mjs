// One browser per invocation. The broker supplies all responses over stdio.
import { chromium } from "playwright-core";
import { createInterface } from "node:readline";

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const pending = new Map();
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
let begin;
const start = new Promise(resolve => { begin = resolve; });
lines.on("line", line => {
  const message = JSON.parse(line);
  if (message.kind === "start") begin(message);
  if (message.kind === "response") {
    pending.get(message.id)?.(message);
    pending.delete(message.id);
  }
});
lines.on("close", () => process.exit(1));
const { url } = await start;
const browser = await chromium.launch({
  chromiumSandbox: true,
  headless: true,
  args: ["--disable-setuid-sandbox", "--disable-quic", "--disable-background-networking", "--disable-dev-shm-usage"],
  timeout: 6000,
});
try {
  const context = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
  await context.routeWebSocket("**/*", socket => socket.close());
  let sequence = 0;
  await context.route("**/*", async route => {
    const request = route.request();
    // No cookies, authorization, request bodies or referring PH URL cross the boundary.
    const id = ++sequence;
    try {
      const reply = await new Promise(resolve => {
        pending.set(id, resolve);
        send({ kind: "request", id, url: request.url(), method: request.method(), resource: request.resourceType() });
      });
      if (!reply.status) await route.abort("blockedbyclient");
      else await route.fulfill({ status: reply.status, contentType: reply.contentType, headers: {"cache-control":"no-store"}, body: Buffer.from(reply.body, "base64") });
    } catch { await route.abort().catch(() => {}); }
  });
  const page = await context.newPage();
  const initial = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 9000 });
  if (!initial?.ok()) throw Error("navigation_failed");
  // The response can go idle before a product application adds its rows or documents.
  await page.waitForFunction(() => {
    const links = Array.from(document.querySelectorAll("a[href]"));
    return links.some(link => /\.pdf(?:[?#]|$)/i.test(link.getAttribute("href") ?? "")) ||
      Array.from(document.querySelectorAll("table tr")).some(row => row.children.length > 1 && row.textContent.trim());
  }, undefined, { polling: 200, timeout: 7500 }).catch(() => {});
  await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
  const html = await page.evaluate(() => {
    const clone = document.documentElement.cloneNode(true);
    for (const element of clone.querySelectorAll("script:not([type='application/ld+json']),style,svg,iframe,img,video,canvas")) element.remove();
    return clone.outerHTML.slice(0, 450_000);
  });
  send({ kind: "done", html, url: page.url() });
} catch {
  send({ kind: "failed" });
  process.exitCode = 1;
} finally {
  await browser.close();
  lines.close();
  process.stdin.destroy();
}
