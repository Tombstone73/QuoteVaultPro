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

type RendererConfig = NonNullable<ReturnType<typeof rendererConfig>>;
type Availability = "ready" | "unconfigured" | "unreachable" | "authentication_failed" | "service_unavailable";
type Failure = `renderer_${Exclude<Availability, "ready">}` | "renderer_destination_denied" | "renderer_page_unavailable";
const brokerHeader = "x-ph-render-service";

export class PublicWebRendererError extends Error {
  constructor(readonly code: Failure) {
    super({
      renderer_unconfigured: "Browser rendering is not configured in this environment.",
      renderer_unreachable: "PrintersHero could not reach its browser rendering service. The vendor page was not rendered.",
      renderer_authentication_failed: "PrintersHero could not authenticate to its browser rendering service.",
      renderer_service_unavailable: "PrintersHero's browser rendering service is temporarily unavailable.",
      renderer_destination_denied: "This public destination is outside the DEV rendering trial.",
      renderer_page_unavailable: "The browser rendering service ran but could not retrieve the requested public page.",
    }[code]);
  }
}

let readiness: { config: RendererConfig; expires: number; value: Promise<Availability> } | undefined;

function remember(config: RendererConfig, value: Promise<Availability>) {
  readiness = { config, expires: Date.now() + 60_000, value };
  return value;
}

async function signedRequest(config: RendererConfig, body: string, timeout: number): Promise<Response> {
  const time = String(Date.now());
  const nonce = randomUUID();
  const proof = createHmac("sha256", config.token).update([time, nonce, body].join("\n")).digest("hex");
  return fetch(config.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-PH-Render-Time": time, "X-PH-Render-Nonce": nonce, "X-PH-Render-Proof": proof },
    body, redirect: "error", signal: AbortSignal.timeout(timeout),
  });
}

function failedResponse(response: Response): Exclude<Availability, "ready" | "unconfigured"> {
  if (response.headers.get(brokerHeader) !== "1") return "unreachable";
  if (response.status === 401) return "authentication_failed";
  return "service_unavailable";
}

/** Probe only after a public HTML read. Coalesce probes and cool down subsequent turns. */
export function publicWebRendererAvailability(): Promise<Availability> {
  const config = rendererConfig();
  if (!config) return Promise.resolve("unconfigured");
  if (readiness && readiness.config.url.href === config.url.href && readiness.config.token === config.token && readiness.expires > Date.now()) {
    return readiness.value;
  }
  return remember(config, signedRequest(config, JSON.stringify({ ready: true }), 1500).then(async response => {
    await response.body?.cancel().catch(() => {});
    if (response.status === 204 && response.headers.get(brokerHeader) === "1") return "ready";
    return failedResponse(response);
  }, () => "unreachable"));
}

export async function readRenderedPublicPage(url: string) {
  const config = rendererConfig();
  if (!config) throw new PublicWebRendererError("renderer_unconfigured");
  const availability = await publicWebRendererAvailability();
  if (availability !== "ready") throw new PublicWebRendererError(`renderer_${availability}`);
  let response: Response;
  try { response = await signedRequest(config, JSON.stringify({ url }), 25_000); }
  catch {
    remember(config, Promise.resolve("unreachable"));
    throw new PublicWebRendererError("renderer_unreachable");
  }
  if (!response.ok || !response.body || response.headers.get(brokerHeader) !== "1") {
    await response.body?.cancel().catch(() => {});
    if (response.headers.get(brokerHeader) === "1") {
      if (response.status === 403) throw new PublicWebRendererError("renderer_destination_denied");
      if (response.status === 422) throw new PublicWebRendererError("renderer_page_unavailable");
    }
    const failure = failedResponse(response);
    remember(config, Promise.resolve(failure));
    throw new PublicWebRendererError(`renderer_${failure}`);
  }
  try {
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
    remember(config, Promise.resolve("service_unavailable"));
    throw new PublicWebRendererError("renderer_service_unavailable");
  }
}
