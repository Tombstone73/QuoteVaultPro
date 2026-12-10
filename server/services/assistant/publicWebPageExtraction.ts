import { parse, type DefaultTreeAdapterTypes as Html } from "parse5";

export type PublicDocumentLink = { label: string; url: string };
export type PublicHtmlEvidence = {
  title: string | null;
  text: string;
  truncated: boolean;
  documentLinks?: PublicDocumentLink[];
  tableRows?: string[][];
  structuredProducts?: Record<string, unknown>[];
  metadata?: { description?: string; keywords?: string; keywordScope?: "catalog_lookup_only" };
};

const hidden = new Set(["script", "style", "template", "noscript", "svg"]);
const specificationLabel = /\b(?:data\s*sheet|spec(?:ification)?\s*sheet|technical\s+(?:data|specification|bulletin)|product\s+sheet)\b/i;
const normalize = (value: string) => value.replace(/\s+/g, " ").trim();
const attribute = (element: Html.Element, name: string) => element.attrs.find(attr => attr.name === name)?.value;

function* elements(root: Html.ParentNode): Generator<Html.Element> {
  const stack = root.childNodes.slice().reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if (!("tagName" in node)) continue;
    yield node;
    if (!hidden.has(node.tagName)) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) stack.push(node.childNodes[index]);
    }
  }
}

function plainText(root: Html.ParentNode): string {
  const text: string[] = [];
  const stack = root.childNodes.slice().reverse();
  while (stack.length) {
    const node = stack.pop()!;
    if ("value" in node) text.push(node.value);
    else if ("tagName" in node && !hidden.has(node.tagName)) {
      for (let index = node.childNodes.length - 1; index >= 0; index--) stack.push(node.childNodes[index]);
    }
  }
  return normalize(text.join(" "));
}

function documentLink(element: Html.Element, pageUrl: URL): PublicDocumentLink | null {
  if (element.tagName !== "a" && element.tagName !== "link") return null;
  const href = attribute(element, "href");
  if (!href || href.startsWith("#")) return null;
  try {
    const url = new URL(href, pageUrl);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 2000 ||
        (url.port && !["80", "443"].includes(url.port))) return null;
    const label = (plainText(element) || attribute(element, "aria-label") || attribute(element, "title") || "").slice(0, 160);
    if (!/\.pdf$/i.test(url.pathname) && attribute(element, "type")?.toLowerCase() !== "application/pdf" && !specificationLabel.test(label)) return null;
    url.hash = "";
    return { label: label || url.pathname.split("/").pop()?.slice(0, 160) || url.hostname, url: url.href };
  } catch { return null; }
}

function scalar(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") return normalize(value).slice(0, 360) || undefined;
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function productFacts(payload: unknown, save: (fact: Record<string, unknown>) => void, depth = 0): void {
  if (depth > 5) return;
  if (Array.isArray(payload)) {
    for (const child of payload.slice(0, 30)) productFacts(child, save, depth + 1);
    return;
  }
  const record = object(payload);
  if (!record) return;
  const types = Array.isArray(record["@type"]) ? record["@type"] : [record["@type"]];
  const type = types.find(item => typeof item === "string" && /(?:^|[/:])Product(?:Group)?$/.test(item));
  if (type) {
    const facts: Record<string, unknown> = { type };
    for (const key of ["name", "description", "sku", "mpn", "gtin", "model", "width", "height", "depth", "color", "material", "brand"]) {
      const field = record[key];
      const structured = object(field);
      const value = scalar(field) ?? scalar(structured?.name) ??
        (scalar(structured?.value) !== undefined ? {value: scalar(structured?.value), unit: scalar(structured?.unitText ?? structured?.unitCode)} : undefined);
      if (value !== undefined) facts[key] = value;
    }
    if (Array.isArray(record.additionalProperty)) {
      const properties = record.additionalProperty.slice(0, 12).flatMap(property => {
        const item = object(property);
        const name = scalar(item?.name);
        const value = scalar(item?.value);
        return name !== undefined && value !== undefined ? [{ name, value, unit: scalar(item?.unitText ?? item?.unitCode) }] : [];
      });
      if (properties.length) facts.additionalProperty = properties;
    }
    if (Object.keys(facts).length > 1) save(facts);
    productFacts(record.hasVariant, save, depth + 1);
  }
  productFacts(record["@graph"], save, depth + 1);
  productFacts(record.mainEntity, save, depth + 1);
}

/** Parse the HTTP document without executing scripts, loading subresources or opening links. */
export function extractPublicHtml(input: string, pageUrl: URL): PublicHtmlEvidence {
  const document = parse(input);
  const links: PublicDocumentLink[] = [];
  const tableRows: string[][] = [];
  const structuredProducts: Record<string, unknown>[] = [];
  const metadata: NonNullable<PublicHtmlEvidence["metadata"]> = {};
  const linkUrls = new Set<string>();
  let title: string | null = null;
  let body: Html.Element | undefined;
  let truncated = false;
  let linkBudget = 2800, tableBudget = 5000, productBudget = 4000;

  for (const element of Array.from(elements(document))) {
    if (element.tagName === "title" && title === null) title = plainText(element).slice(0, 300) || null;
    if (element.tagName === "body") body = element;
    if (element.tagName === "meta") {
      const name = attribute(element, "name")?.toLowerCase();
      const value = normalize(attribute(element, "content") ?? "").slice(0, 500);
      if (value && (name === "description" || name === "keywords")) metadata[name] ??= value;
    }
    if (element.tagName === "tr") {
      const cells = element.childNodes.filter((cell): cell is Html.Element => "tagName" in cell && ["td", "th"].includes(cell.tagName));
      if (cells.length < 2) continue;
      const row = cells.slice(0, 8).map(cell => plainText(cell).slice(0, 220));
      if (!row.some(Boolean)) continue;
      const size = JSON.stringify(row).length + 1;
      if (tableRows.length < 40 && size <= tableBudget) { tableRows.push(row); tableBudget -= size; }
      else truncated = true;
    }
    if (element.tagName === "script" && attribute(element, "type")?.toLowerCase() === "application/ld+json") {
      const raw = element.childNodes.flatMap(node => "value" in node ? [node.value] : []).join("");
      if (raw.length > 160_000) { truncated = true; continue; }
      try {
        productFacts(JSON.parse(raw), fact => {
          const size = JSON.stringify(fact).length + 1;
          if (structuredProducts.length < 8 && size <= productBudget) { structuredProducts.push(fact); productBudget -= size; }
          else truncated = true;
        });
      } catch { /* An invalid or incomplete JSON-LD block is not product evidence. */ }
    }
    const link = documentLink(element, pageUrl);
    if (link && !linkUrls.has(link.url)) {
      const size = JSON.stringify(link).length + 1;
      if (links.length < 12 && size <= linkBudget) { links.push(link); linkUrls.add(link.url); linkBudget -= size; }
      else truncated = true;
    }
  }
  const text = normalize([title, body && plainText(body)].filter(Boolean).join(" "));
  const textLimit = 16_000;
  return {
    title, text: text.slice(0, textLimit), truncated: truncated || text.length > textLimit,
    ...(links.length && { documentLinks: links }),
    ...(tableRows.length && { tableRows }),
    ...(structuredProducts.length && { structuredProducts }),
    ...(Object.keys(metadata).length && { metadata: { ...metadata, ...(metadata.keywords && { keywordScope: "catalog_lookup_only" as const }) } }),
  };
}
