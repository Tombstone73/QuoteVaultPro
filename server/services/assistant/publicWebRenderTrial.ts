import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { extractPublicHtml } from "./publicWebPageExtraction";

const maxResponseBytes = 900_000;
const renderedPage = z.object({
  url: z.string().url().max(2000),
  html: z.string().min(1).max(450_000),
  metrics: z.object({
    milliseconds: z.number().int().nonnegative().max(25_000),
    requests: z.number().int().nonnegative().max(48),
    denied: z.number().int().nonnegative(),
    downloadedBytes: z.number().int().nonnegative().max(12_000_000),
  }).strict(),
}).strict();

function rendererConfig() {
  const endpoint = process.env.PUBLIC_WEB_RENDERER_URL?.trim();
  const token = process.env.PUBLIC_WEB_RENDERER_TOKEN?.trim();
  if (!endpoint || !token || token.length < 32) return null;
  try {
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash || url.pathname !== "/render") return null;
    const devBackend = process.env.APP_PUBLIC_WEB_ORIGIN?.replace(/\/$/, "") === "https://dev.printershero.com";
    const localBroker = process.env.NODE_ENV !== "production" && url.hostname === "127.0.0.1" && url.protocol === "http:";
    return (devBackend && url.protocol === "https:") || localBroker ? { url, token } : null;
  } catch { return null; }
}

export function isPublicWebRendererConfigured(): boolean {
  return rendererConfig() !== null;
}

export async function readRenderedPublicPage(url: string) {
  const config = rendererConfig();
  if (!config) throw new Error("The DEV public renderer is not configured.");
  try {
    const body = JSON.stringify({ url });
    const time = String(Date.now());
    const nonce = randomUUID();
    const proof = createHmac("sha256", config.token).update([time, nonce, body].join("\n")).digest("hex");
    const response = await fetch(config.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-PH-Render-Time": time, "X-PH-Render-Nonce": nonce, "X-PH-Render-Proof": proof },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok || !response.body) throw new Error("render_failed");
    const reader = response.body.getReader();
    const buffers: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxResponseBytes) throw new Error("response_size");
        buffers.push(value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    const page = renderedPage.parse(JSON.parse(Buffer.concat(buffers, size).toString("utf8")));
    if (page.url !== url) throw new Error("destination_changed");
    const source = new URL(page.url);
    return {
      ...extractPublicHtml(page.html, source), url: page.url, domain: source.hostname,
      contentType: "text/html", reader: "chromium", renderMetrics: page.metrics,
    };
  } catch {
    throw new Error("The DEV renderer could not recover the public page.");
  }
}
