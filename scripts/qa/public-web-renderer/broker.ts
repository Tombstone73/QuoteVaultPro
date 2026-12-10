import { spawn, execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { request } from "node:https";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { containsHighRiskEgress, pinnedPublicLookup, resolvePublicUrl } from "../../../server/services/assistant/publicWebResearch";

const exec = promisify(execFile);
const image = "ph-public-web-renderer:dev";
const byteLimit = 12_000_000;
const fileLimit = 3_000_000;
const maxRequests = 48;
const allowedTypes = new Set(["document", "script", "stylesheet", "xhr", "fetch"]);
const publicAssetType = /^(?:text\/(?:html|css|plain|javascript)|application\/(?:json|javascript|x-javascript|ecmascript))(?:;|$)/i;
const input = z.union([z.object({ url: z.string().url().max(2000) }).strict(), z.object({ ready: z.literal(true) }).strict()]);
const unavailablePage = z.object({kind:z.literal("failed")}).strict();
const browserRequest = z.object({
  kind: z.literal("request"), id: z.number().int().positive().max(2000),
  url: z.string().max(2000), method: z.string(), resource: z.string(),
}).strict();
const browserResult = z.object({ kind: z.literal("done"), url: z.string().max(2000), html: z.string().min(1).max(450_000) }).strict();
type BrowserRequest = z.infer<typeof browserRequest>;
type BrokerConfig = { docker: string; seccomp: string; allowedOrigins: ReadonlySet<string> };

export function allowBrowserRequest(message: BrowserRequest, page: URL): boolean {
  if (message.method !== "GET" || !allowedTypes.has(message.resource)) return false;
  if (containsHighRiskEgress(message.url)) return false;
  try {
    const url = new URL(message.url);
    return url.origin === page.origin && url.protocol === "https:" && !url.username && !url.password &&
      (message.resource !== "document" || url.href === page.href);
  } catch { return false; }
}

async function fetchAsset(rawUrl: string, signal: AbortSignal, remaining: () => number, charge: (size: number) => void) {
  const { url, address } = await resolvePublicUrl(rawUrl);
  signal.throwIfAborted();
  return new Promise<{status: number; contentType: string; body: string}>((resolve, reject) => {
    const req = request(url, {
      lookup: pinnedPublicLookup(address),
      signal,
      headers: { Accept: "*/*", "User-Agent": "PrintersHero-OperatorResearch/1.0" },
    }, response => {
      const status = response.statusCode ?? 0;
      const contentType = String(response.headers["content-type"] ?? "");
      // The browser never receives a redirect, a cookie, or a non-page asset.
      if (status < 200 || status >= 300 || !publicAssetType.test(contentType)) {
        response.destroy();
        reject(new Error("asset_unavailable"));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        if (chunk.length > remaining() || size + chunk.length > fileLimit) {
          charge(Math.min(remaining(), chunk.length));
          response.destroy(new Error("asset_budget"));
          return;
        }
        charge(chunk.length);
        size += chunk.length;
        chunks.push(chunk);
      });
      response.on("end", () => resolve({ status, contentType, body: Buffer.concat(chunks, size).toString("base64") }));
    });
    req.on("error", reject);
    req.end();
  });
}

export async function renderSandboxedPage(rawUrl: string, config: BrokerConfig) {
  const page = new URL(rawUrl);
  if (page.protocol !== "https:" || page.username || page.password || page.hash ||
      !config.allowedOrigins.has(page.origin) || containsHighRiskEgress(rawUrl)) throw Error("destination_unavailable");
  const started = performance.now();
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new Error("renderer_deadline")), 20_000);
  const name = "ph-public-render-" + randomUUID();
  const child = spawn(config.docker, [
    "run", "--name", name, "--rm", "-i", "--init", "--network", "none",
    "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    "--security-opt", "seccomp=" + config.seccomp,
    "--tmpfs", "/tmp:rw,nosuid,nodev,size=160m", "-e", "HOME=/tmp",
    "--memory", "768m", "--cpus", "1", "--pids-limit", "128", image,
  ], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  let bytes = 0, requests = 0, denied = 0;
  const write = (value: unknown) => {
    if (!controller.signal.aborted && child.stdin.writable) child.stdin.write(JSON.stringify(value) + "\n");
  };
  try {
    const result = await new Promise<z.infer<typeof browserResult>>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(Error("renderer_exited")));
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
      let active = 0, admitted = 0;
      const queued: Array<() => Promise<void>> = [];
      const drain = () => {
        while (active < 8 && queued.length && !controller.signal.aborted) {
          const run = queued.shift()!;
          active++;
          void run().finally(() => { active--; drain(); });
        }
      };
      lines.on("line", line => {
        if (controller.signal.aborted) return;
        if (line.length > 600_000) { controller.abort(new Error("renderer_response_budget")); return; }
        let value: unknown;
        try { value = JSON.parse(line); } catch { controller.abort(new Error("renderer_protocol")); return; }
        const done = browserResult.safeParse(value);
        if (done.success) {
          if (done.data.url !== page.href) { reject(Error("renderer_destination_changed")); return; }
          resolve(done.data);
          return;
        }
        if (unavailablePage.safeParse(value).success) { reject(Error("renderer_page_unavailable")); return; }
        const parsed = browserRequest.safeParse(value);
        if (!parsed.success) { reject(Error("renderer_unavailable")); return; }
        const message = parsed.data;
        const respond = (answer?: {status: number; contentType: string; body: string}) =>
          write({ kind: "response", id: message.id, ...answer });
        if (!allowBrowserRequest(message, page) || admitted >= maxRequests || bytes >= byteLimit) {
          denied++;
          respond();
          return;
        }
        admitted++;
        queued.push(async () => {
          if (bytes >= byteLimit) { denied++; respond(); return; }
          requests++;
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
          await fetchAsset(message.url, signal, () => byteLimit - bytes, size => { bytes += size; })
            .then(respond, () => respond());
        });
        drain();
      });
      write({ kind: "start", url: page.href });
    });
    return { url: result.url, html: result.html, metrics: { milliseconds: Math.round(performance.now() - started), requests, denied, downloadedBytes: bytes } };
  } finally {
    clearTimeout(deadline);
    controller.abort();
    lines.close();
    child.stdin.destroy();
    // The name is generated here. Force-removal also handles a broker deadline
    // while the Docker client is still attached to the container.
    await exec(config.docker, ["rm", "-f", name], { timeout: 3500, windowsHide:true }).catch(() => {});
    if (child.exitCode === null) child.kill();
  }
}

async function readBody(req: IncomingMessage) {
  let body = "";
  for await (const chunk of req) {
    body += chunk.toString("utf8");
    if (body.length > 3000) throw Error("request_budget");
  }
  return body;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config: BrokerConfig = {
    docker: process.env.PH_RENDER_DOCKER || "docker",
    seccomp: process.env.PH_RENDER_SECCOMP_PROFILE || "",
    allowedOrigins: new Set((process.env.PH_RENDER_ALLOWED_ORIGINS || "").split(",").map(value => value.trim()).filter(Boolean)),
  };
  const token = process.env.PH_RENDER_TOKEN;
  if (!token || token.length < 32 || !config.seccomp || !config.allowedOrigins.size) throw Error("Set the DEV render token, origin allowlist and seccomp profile.");
  const usedNonces = new Map<string, number>();
  let active = false;
  const server = createServer({ requestTimeout: 5000, maxHeaderSize: 8192 }, async (req, res) => {
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    if (req.method !== "POST" || req.url !== "/render") { res.writeHead(404).end(); return; }
    res.setHeader("x-ph-render-service", "1");
    const time = req.headers["x-ph-render-time"];
    const nonce = req.headers["x-ph-render-nonce"];
    const proof = req.headers["x-ph-render-proof"];
    const now = Date.now();
    if (typeof time !== "string" || !/^\d{13}$/.test(time) || Math.abs(now - Number(time)) > 30_000 ||
        typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce) ||
        typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) { res.writeHead(401).end(); return; }
    let body: string;
    try { body = await readBody(req); } catch { res.writeHead(400).end(); return; }
    const expected = createHmac("sha256", token).update([time, nonce, body].join("\n")).digest();
    if (!timingSafeEqual(expected, Buffer.from(proof, "hex"))) { res.writeHead(401).end(); return; }
    usedNonces.forEach((expires, key) => { if (expires <= now) usedNonces.delete(key); });
    if (usedNonces.has(nonce)) { res.writeHead(401).end(); return; }
    if (active || usedNonces.size >= 32) { res.writeHead(429).end(); return; }
    usedNonces.set(nonce, now + 60_000);
    try {
      const payload = input.parse(JSON.parse(body));
      if ("ready" in payload) { res.writeHead(204).end(); return; }
      active = true;
      const page = await renderSandboxedPage(payload.url, config);
      console.info(JSON.stringify({ event:"public_render_completed", ...page.metrics }));
      res.end(JSON.stringify(page));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      const status = reason === "destination_unavailable" ? 403 : reason === "renderer_page_unavailable" ? 422 : 503;
      res.writeHead(status).end();
    } finally { active = false; }
  });
  server.headersTimeout = 5000;
  server.listen(Number(process.env.PH_RENDER_PORT || 4529), "127.0.0.1", () => console.info("DEV public renderer is listening on loopback."));
}
