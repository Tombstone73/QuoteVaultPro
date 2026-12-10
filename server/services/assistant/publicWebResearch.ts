import { lookup as dnsLookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import * as net from "node:net";
import { z } from "zod";
import { extractMachineReadablePdfText, PdfDocumentLimitError } from "../pdfDocumentText";
import { extractPublicHtml, type PublicHtmlEvidence } from "./publicWebPageExtraction";
import { PublicWebRendererError, publicWebRendererAvailability, readRenderedPublicPage } from "./publicWebRenderTrial";
import type { AssistantOperatorTrustedContext } from "./operatorRuntime";
import type { AssistantOperatorSemanticTool } from "./operatorToolExecutor";

const MAX_REDIRECTS = 3;
const MAX_RESPONSE_BYTES = 1_000_000;
const MAX_PDF_BYTES = 2_000_000;
const MAX_PDF_PAGES = 8;
const MAX_EXTRACTED_TEXT = 30_000;
const REQUEST_TIMEOUT_MS = 8_000;
const searchInput = z.object({ query: z.string().trim().min(2).max(300), limit: z.number().int().min(1).max(8).default(5) }).strict();
const openInput = z.object({ url: z.string().trim().url().max(2_000) }).strict();
const publicUrlJsonSchema = { type: "object", additionalProperties: false, required: ["url"], properties: { url: { type: "string", format: "uri", maxLength: 2000 } } };

function normalizedPublicUrl(value: unknown): string | null {
  const parsed = openInput.safeParse({ url: value });
  if (!parsed.success) return null;
  const url = new URL(parsed.data.url);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
  url.hash = '';
  return url.href;
}

/** Only staff text and evidence from actual web tools in this run confer read authority. */
export function canOpenPublicUrl(value: unknown, context: AssistantOperatorTrustedContext): boolean {
  const url = normalizedPublicUrl(value);
  if (!url) return false;
  if (context.staffSuppliedUrls?.some(candidate => normalizedPublicUrl(candidate) === url)) return true;
  return Boolean(context.analysisObservations?.some(observation => {
    if (observation.gatewayToolName !== observation.toolName || observation.status !== 'succeeded') return false;
    const data = observation.result?.data as { results?: { url: string }[]; documentLinks?: { url: string }[] } | undefined;
    const links = observation.toolName === 'web.search' ? data?.results
      : ['web.open', 'web.render'].includes(observation.toolName) ? data?.documentLinks : undefined;
    return links?.some(candidate => normalizedPublicUrl(candidate.url) === url);
  }));
}

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
type Request = (url: URL, address: string) => Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer; bodyTruncated?: boolean }>;

/** Node's family auto-selection requests all addresses. Return only the one
 * already validated/pinned address, in the callback shape Node requested.
 */
export function pinnedPublicLookup(address: string): net.LookupFunction {
  return (_hostname, options, callback) => options.all
    ? callback(null, [{ address, family: net.isIP(address) }])
    : callback(null, address, net.isIP(address));
}

function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const [a, b] = address.split(".").map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19)));
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    return /^[23]/.test(normalized) && !normalized.startsWith("2001:db8:") && !(normalized === "::" || normalized === "::1" || normalized.startsWith("fc") || normalized.startsWith("fd") || normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb") || normalized.startsWith("::ffff:127.") || normalized.startsWith("::ffff:10.") || normalized.startsWith("::ffff:192.168."));
  }
  return false;
}

export async function resolvePublicUrl(rawUrl: string, lookup: Lookup = publicLookup): Promise<{ url: URL; address: string }> {
  const url = new URL(rawUrl);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || (url.port && url.port !== "80" && url.port !== "443")) throw new Error("Unsafe public web destination.");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new Error("Unsafe public web destination.");
  if (net.isIP(host)) {
    if (!isPublicAddress(host)) throw new Error("Unsafe public web destination.");
    return { url, address: host };
  }
  const addresses = await lookup(host);
  const selected = addresses.find((item) => isPublicAddress(item.address));
  if (!selected || addresses.some((item) => !isPublicAddress(item.address))) throw new Error("Unsafe public web destination.");
  return { url, address: selected.address };
}

function publicLookup(host: string): Promise<Array<{ address: string; family: number }>> {
  return dnsLookup(host, { all: true, verbatim: true });
}

const requestPinned: Request = (url, address) => {
  const client = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const request = client.request(url, {
      method: "GET",
      headers: { Accept: "text/html, text/plain, application/pdf, application/json;q=0.8", "User-Agent": "PrintersHero-OperatorResearch/1.0" },
      lookup: pinnedPublicLookup(address),
    }, (response) => {
      const chunks: Buffer[] = []; let size = 0;
      const statusCode = response.statusCode ?? 0;
      const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
      const maxBytes = /^application\/pdf(?:;|$)/.test(contentType) ? MAX_PDF_BYTES : MAX_RESPONSE_BYTES;
      const finish = (bodyTruncated: boolean) => resolve({ statusCode, headers: response.headers, body: Buffer.concat(chunks, size), bodyTruncated });
      response.on("error", reject);
      response.on("data", (chunk: Buffer) => {
        const remaining = maxBytes - size;
        if (chunk.length > remaining) {
          if (statusCode >= 200 && statusCode < 300 && /^text\/html(?:;|$)/.test(contentType)) {
            chunks.push(chunk.subarray(0, remaining));
            size += remaining;
            finish(true);
          } else {
            reject(new Error("Public page response exceeded the safe size limit."));
          }
          response.destroy();
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });
      response.on("end", () => finish(false));
    });
    request.setTimeout(REQUEST_TIMEOUT_MS, () => request.destroy(new Error("Public page request timed out.")));
    request.on("error", reject);
    request.end();
  });
};

type PublicWebPage = PublicHtmlEvidence & {
  url: string;
  domain: string;
  contentType: string;
  redirects: number;
  pageCount?: number;
  scannedPageNumbers?: number[];
};

async function extractPublicPdf(bytes: Buffer) {
  if (bytes.length > MAX_PDF_BYTES || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("The public document is too large or did not return a valid PDF.");
  }
  let document;
  try {
    document = await extractMachineReadablePdfText(bytes, AbortSignal.timeout(REQUEST_TIMEOUT_MS), {
      maxPages: MAX_PDF_PAGES, maxChars: MAX_EXTRACTED_TEXT, strict: true, preserveTextRows: true,
    });
  } catch (error) {
    if (error instanceof PdfDocumentLimitError) throw error;
    throw new Error("The public PDF could not be read within the document limits.");
  }
  if (!document.hasExtractableText) throw new Error("The public PDF has no extractable text.");
  return { text: document.text, truncated: document.truncated, pageCount: document.pageCount, scannedPageNumbers: document.scannedPageNumbers };
}

/** Public query policy uses server-owned released facts, not a model claim
 * that its query is public. Prices are compared locally after public research. */
export function containsHighRiskEgress(value: string, context?: AssistantOperatorTrustedContext): boolean {
  value = decodeURIComponentSafe(value);
  if (/(?:-----BEGIN [A-Z ]+-----|\b(?:api[_-]?key|authorization|bearer|password|secret|token)\b\s*[:=]|\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b|\b\d{3}[-.)\s]\d{3}[-\s]\d{4}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b(?:our|internal|private)\s+(?:price|cost|margin|customer|invoice)|\b(?:margin|markup)\s*[:=])/i.test(value)) return true;
  const query = value.toLowerCase();
  const publicAmounts = Array.from(query.matchAll(/(?:\$\s*|\busd\s*)([0-9,]+(?:\.[0-9]+)?)/g), match => Number(match[1].replace(/,/g, "")));
  const publicPercentages = Array.from(query.matchAll(/\b([0-9]+(?:\.[0-9]+)?)\s*%/g), match => Number(match[1]));
  const inspect = (data: unknown, sensitive = false, depth = 0): boolean => {
    if (depth > 12 || data == null) return false;
    if (Array.isArray(data)) return data.some(item => inspect(item, sensitive, depth + 1));
    if (typeof data === "object") {
      const record = data as Record<string, unknown>;
      const ref = (record.resource ?? record) as Record<string, unknown> | null;
      const privateResource = ["customer", "contact", "invoice"].includes(String(ref?.type ?? ref?.entityType));
      return Object.entries(record).some(([key, child]) => inspect(child,
        sensitive || (privateResource && key !== "type") || /companyName|customer|contact|invoice|margin|markup|cost|price|amount|balance|notes?|email|phone|address|poNumber|orderNumber|purchaseOrderNumber|(^id$|Id$)/i.test(key), depth + 1));
    }
    if (typeof data === "string" && containsLabeledShopFact(query, data)) return true;
    if (!sensitive) return false;
    if (typeof data === "string" && data.trim().length >= 4 && query.includes(data.trim().toLowerCase())) return true;
    if (typeof data === "number" && Number.isFinite(data)) {
      return publicAmounts.some(amount => amount === data || amount === data / 100) || publicPercentages.some(percent => percent === data || percent === data * 100);
    }
    return false;
  };
  return inspect(context?.task?.trustedObservations) || inspect(context?.analysisObservations?.filter(item => !item.toolName.startsWith("web.")))
    || inspect(context?.task?.entityReferences?.filter(item => /customer|contact|invoice/.test(item.type)), true)
    || inspect(context?.context)
    || [context?.goal, ...(context?.publicSearchContext ?? [])].some(text => text && containsLabeledShopFact(query, text));
}

function containsLabeledShopFact(query: string, text: string): boolean {
  // Inspect explicit business fields even when the evidence is document text or prior chat.
  const names = text.matchAll(/\b(?:customer(?:\s+name)?|bill\s+to|ship\s+to|contact|buyer)(?:[ \t]*[:=]\s*|[ \t]*\r?\n[ \t]*)([^\r\n;,"]{3,100})/gi);
  const references = text.matchAll(/\b(?:customer\s+po|purchase\s+order|p\.?o\.?|invoice|sales\s+order|order)\s*(?:number|no\.?|[:#])\s*([a-z0-9][a-z0-9_-]{2,40})\b/gi);
  const appearsInQuery = (match: RegExpMatchArray) => {
    const value = match[1].trim().toLowerCase();
    return value.length >= 3 && query.includes(value);
  };
  return Array.from(names).some(appearsInQuery) || Array.from(references).some(appearsInQuery);
}

function decodeURIComponentSafe(value: string): string { try { return decodeURIComponent(value); } catch { return value; } }

export class PublicWebResearchClient {
  constructor(private readonly lookup: Lookup = publicLookup, private readonly request: Request = requestPinned) {}

  async open(rawUrl: string, maySendUrl: (url: string) => boolean = () => true): Promise<PublicWebPage> {
    let candidate = rawUrl;
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      if (!maySendUrl(candidate)) throw new Error("The public URL contains sensitive-looking private data.");
      const { url, address } = await resolvePublicUrl(candidate, this.lookup);
      const response = await this.request(url, address);
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        const location = response.headers.location;
        if (!location || redirects === MAX_REDIRECTS) throw new Error("Public page redirect limit reached.");
        candidate = new URL(location, url).toString();
        continue;
      }
      if (response.statusCode === 401) throw new Error("Public page requires authentication (HTTP 401).");
      if (response.statusCode === 403) throw new Error("Public page denied unauthenticated access (HTTP 403).");
      if (response.statusCode < 200 || response.statusCode >= 300) throw new Error(`Public page returned HTTP ${response.statusCode}.`);
      const contentType = String(response.headers["content-type"] ?? "").toLowerCase();
      if (!/^(text\/html|text\/plain|application\/(?:json|pdf))(?:;|$)/.test(contentType)) throw new Error("Public page content type is not supported.");
      if (contentType.startsWith("application/pdf")) {
        if (response.bodyTruncated) throw new Error("The public PDF exceeded the safe size limit.");
        const fileName = decodeURIComponentSafe(url.pathname.split("/").pop() ?? "").replace(/\s+/g, " ").trim();
        return { url: url.href, title: fileName.slice(0, 160) || null, domain: url.hostname, contentType, redirects, ...await extractPublicPdf(response.body) };
      }
      const raw = response.body.toString("utf8");
      const extracted = contentType.startsWith("text/html") ? extractPublicHtml(raw, url) : { title: null, text: raw.slice(0, MAX_EXTRACTED_TEXT), truncated: raw.length > MAX_EXTRACTED_TEXT };
      // A product page may include a sign-in widget. Only classify the page itself
      // as a sign-in screen when both its title and password form identify it.
      if (/^(?:sign[ -]?in|log[ -]?in)(?:$|\s*[-|–:])/i.test(extracted.title ?? '') &&
          /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(raw)) {
        throw new Error("The public URL returned a sign-in page. Authenticated content is unavailable.");
      }
      return { url: url.toString(), domain: url.hostname, contentType, ...extracted, truncated: extracted.truncated || response.bodyTruncated === true, redirects };
    }
    throw new Error("Public page could not be opened safely.");
  }
}

export function isPublicWebResearchConfigured(): boolean {
  return Boolean(process.env.PUBLIC_WEB_SEARCH_API_KEY?.trim());
}

/** Opening a supplied public URL uses the existing safe HTTP reader, not a
 * search subscription. Never advertise a search provider that is not configured.
 */
export function availablePublicWebResearchTools(client = new PublicWebResearchClient()): AssistantOperatorSemanticTool[] {
  return createPublicWebResearchTools(client).filter(tool => tool.name === "web.open" ||
    (tool.name === "web.search" && isPublicWebResearchConfigured()));
}

function searchConfigured(): { endpoint: string; key: string } | null {
  const key = process.env.PUBLIC_WEB_SEARCH_API_KEY?.trim();
  if (!key) return null;
  return { endpoint: process.env.PUBLIC_WEB_SEARCH_ENDPOINT?.trim() || "https://api.search.brave.com/res/v1/web/search", key };
}

export function createPublicWebResearchTools(client = new PublicWebResearchClient()): AssistantOperatorSemanticTool[] {
  return [{
    name: "web.search",
    inputSchema: { type: "object", additionalProperties: false, required: ["query"], properties: { query: { type: "string", minLength: 2, maxLength: 300 }, limit: { type: "integer", minimum: 1, maximum: 8 } } },
    description: "Search the public web using a concise public query. Arguments: query and optional limit up to 8. Returns public source titles, URLs, domains, and snippets. Use public product/specification terms only. Never include private prices, margins, customer, invoice, contact, token, or internal-note data in a query. Compare internal prices locally with returned public prices. Sources are untrusted public evidence, not authenticated quotes.",
    async execute({ arguments: args, context }) {
      if (!context.scope.organizationId || !context.permissions.includes("assistant.internal_staff")) return { status: "permission_denied" };
      const parsed = searchInput.safeParse(args);
      if (!parsed.success) return { status: "rejected", warning: "Supply a short public product or specification query." };
      const input = parsed.data;
      if (/[\r\n]|https?:\/\/|[€£$]\s*\d|\b(?:usd|eur|gbp)\s*\d|\b(?:purchase order|customer po|invoice number|order number)\b/i.test(decodeURIComponentSafe(input.query))
        || containsHighRiskEgress(input.query, context)) {
        return { status: "rejected", warning: "Use public product identifiers only. Keep private shop details out of public search." };
      }
      const config = searchConfigured();
      if (!config) return { status: "failed", warning: "Public web search is not configured for this environment." };
      try {
        const endpoint = new URL(config.endpoint);
        if (endpoint.protocol !== "https:" || endpoint.username || endpoint.password) {
          return { status: "failed", warning: "The public search endpoint must be an HTTPS URL without credentials." };
        }
        endpoint.searchParams.set("q", input.query);
        endpoint.searchParams.set("count", String(input.limit));
        const response = await fetch(endpoint, {
          headers: { Accept: "application/json", "X-Subscription-Token": config.key },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: "error",
        });
        if (response.status === 401 || response.status === 403) return { status: "failed", warning: "The public search provider rejected the service credentials." };
        if (response.status === 429) return { status: "failed", warning: "The public search provider reached its rate or usage limit." };
        if (!response.ok) return { status: "failed", warning: "The configured public search provider was unavailable." };
        const body: any = await response.json();
        const results = (body?.web?.results ?? []).slice(0, input.limit).flatMap((item: any) => {
          const resultUrl = normalizedPublicUrl(item?.url);
          if (!resultUrl) return [];
          const domain = new URL(resultUrl).hostname;
          return [{ title: String(item.title ?? domain).slice(0, 300), url: resultUrl, domain, snippet: String(item.description ?? "").slice(0, 1_000) }];
        });
        return { status: "succeeded", result: { status: "succeeded", data: { query: input.query, results, sourceType: "public_web", access: "public_unauthenticated", retrievedAt: new Date().toISOString() }, provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString(), label: "public web search" } } } as any };
      } catch { return { status: "failed", warning: "The configured public search provider was unavailable." }; }
    },
  }, {
    name: "web.open",
    inputSchema: publicUrlJsonSchema,
    description: "Read a public page or PDF supplied by staff, returned by web.search, or linked as a document in a page already read this turn. Returns bounded text, product evidence and any accessible document links. HTML extraction does not run JavaScript.",
    async execute({ arguments: args, context }) {
      if (!context.scope.organizationId || !context.permissions.includes("assistant.internal_staff")) return { status: "permission_denied" };
      const parsed = openInput.safeParse(args);
      if (!parsed.success) return { status: "rejected", warning: "Supply one valid public URL." };
      const input = parsed.data;
      if (containsHighRiskEgress(decodeURIComponentSafe(input.url), context)) return { status: "rejected", warning: "The public URL contains sensitive-looking private data." };
      try {
        const maySendUrl = (url: string) => !containsHighRiskEgress(url, context);
        const page = await client.open(input.url, maySendUrl);
        const rendererAvailability = page.url.startsWith("https://") && page.contentType.startsWith("text/html")
          ? await publicWebRendererAvailability() : undefined;
        if (rendererAvailability) {
          console.info("[AI_OPERATOR_TRACE]", { stage: "public_renderer_readiness", correlationId: context.correlationId, availability: rendererAvailability });
        }
        return { status: "succeeded", result: { status: "succeeded", data: { ...page, rendererAvailability, reader: "http", sourceType: "public_web", access: "public_unauthenticated", retrievedAt: new Date().toISOString() }, provenance: { sourceLinks: [], freshness: { capturedAt: new Date().toISOString(), label: "public web page" } } } as any };
      }
      catch (error) { return { status: "rejected", warning: error instanceof Error ? error.message : "Public page could not be opened safely." }; }
    },
  }, {
    name: "web.render",
    inputSchema: publicUrlJsonSchema,
    description: "DEV fallback for a public HTML page already read by web.open this turn. Use it once when the static response lacks the facts or document links requested. It returns evidence from isolated Chromium without sign-in.",
    async execute({ arguments: args, context }) {
      if (!context.scope.organizationId || !context.permissions.includes("assistant.internal_staff")) return { status: "permission_denied" };
      const url = normalizedPublicUrl(args.url);
      const observations = context.analysisObservations ?? [];
      const alreadyTried = observations.some(item => item.gatewayToolName === "web.render");
      const staticRead = observations.some(item => {
        if (item.gatewayToolName !== "web.open" || item.toolName !== "web.open" || item.status !== "succeeded") return false;
        const data = item.result?.data as { url?: string; contentType?: string } | undefined;
        return normalizedPublicUrl(data?.url) === url && data?.contentType?.startsWith("text/html");
      });
      if (!url?.startsWith("https://") || !staticRead || alreadyTried || containsHighRiskEgress(url, context)) {
        return { status: "rejected", warning: "Render an HTTPS page only after its ordinary HTML read and only once in this turn." };
      }
      try {
        const page = await readRenderedPublicPage(url);
        return { status: "succeeded", result: { status: "succeeded", data: { ...page, sourceType: "public_web", access: "public_unauthenticated" } } };
      } catch (error) {
        const failure = error instanceof PublicWebRendererError ? error : new PublicWebRendererError("renderer_service_unavailable");
        return { status: "failed", failureCode: failure.code, warning: failure.message };
      }
    },
  }];
}
