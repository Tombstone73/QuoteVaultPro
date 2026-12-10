import { inflateSync } from "node:zlib";
import { pdfDocumentResources } from "./pdfDocumentResources";

type Bounds = [number, number, number, number]; // left, bottom, right, top in PDF user space
type RasterRegion = { kind: 'unknown'; bounds?: Bounds } | { kind: 'item_adjacent_candidate'; bounds: Bounds; candidateText: string[] };
export type PdfRasterPage = { pageNumber: number; regions: RasterRegion[] };
export type PdfDocumentText = { text: string; pageCount: number; formPageNumbers?: number[]; rasterPageNumbers?: number[]; pdfRasterPages?: PdfRasterPage[]; scannedPageNumbers: number[]; hasExtractableText: boolean; truncated: boolean };
export class PdfDocumentLimitError extends Error {}
const MAX_ATTACHMENT_TEXT_CHARS = 50_000;
function normalizeWhitespace(value: string): string {
  return value.replace(/\r/g, "\n").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

type TextRun = { str?: string; transform?: number[]; width?: number; height?: number };
function classifyBounds(bounds: Bounds, view: number[], items: TextRun[]): RasterRegion {
  const unknown = { kind: 'unknown', bounds } as const;
  const [l,b,r,t] = bounds;
  const w = view[2] - view[0], h = view[3] - view[1];
  if (!(l >= view[0] && r <= view[2] && b >= view[1]+h*.25 && t <= view[3]-h*.1 &&
      r-l <= Math.min(96,w*.16) && t-b <= Math.min(72,h*.1) && (r-l)/(t-b) >= .5 && (r-l)/(t-b) <= 2.5)) return unknown;

  const runs = [] as Array<{text:string; x:number; y:number; right:number; height:number}>;
  for (const item of items) {
    const text = item.str?.trim();
    if (!text) continue;
    const m = item.transform;
    if (!m || m.length !== 6 || !m.every(Number.isFinite) || !(m[0]>0 && m[3]>0 && m[1]===0 && m[2]===0 && Number.isFinite(item.width) && item.width!>0 && Number.isFinite(item.height) && item.height!>0)) return unknown;
    runs.push({text,x:m[4],y:m[5],right:m[4]+item.width!,height:item.height!});
  }
  // Only support a simple product table with an isolated code immediately below its header.
  // Allow one line of vertical offset around the code, not a match anywhere on the page.
  runs.sort((a,c)=>c.y-a.y || a.x-c.x);
  const headers = runs.filter(run=>/\b(?:product|item)\s+(?:code|number)|\bSKU\b/i.test(run.text) && /\bdescription\b/i.test(run.text));
  if (headers.length !== 1) return unknown;
  const header = headers[0];
  const code = runs.find(run=>run.y < header.y-2);
  if (!code || !/^(?=[\w./-]*\d)[A-Z0-9][\w./-]{1,79}$/i.test(code.text) || Math.abs(code.x-header.x)>12 || header.y-code.y>36 || code.right+4>l ||
      code.y+code.height < b-32 || code.y > t+36 || t > header.y+32) return unknown;
  const beside = runs.filter(run=>run.y < t && run.y+run.height > b);
  if (!beside.length || beside.some(run=>run.right+4>l || /\b(?:sub\s*total|total|tax|fee|shipping|freight|balance|payment|amount due)\b/i.test(run.text))) return unknown;
  return {kind:'item_adjacent_candidate',bounds,candidateText:[code.text]};
}

// Enumerate paints, not resources. Only simple positive, axis-aligned transforms can
// establish a candidate. Unsupported containers may hide nested paints of their own.
async function inspectRasterPage(page: any, items: TextRun[], ops: Record<string, number>): Promise<RasterRegion[]> {
  const {fnArray,argsArray} = await page.getOperatorList();
  const names = new Map(Object.entries(ops).map(([name,id])=>[id,name]));
  const regions: RasterRegion[] = [];
  type AxisMatrix = [number,number,number,number]; // scaleX, scaleY, translateX, translateY
  let ctm: AxisMatrix | null = [1,1,0,0];
  const stack: Array<AxisMatrix | null> = [];
  // Text, solid vector paths and their ordinary state do not paint raster data.
  const ordinary = new Set(('dependency setLineWidth setLineCap setLineJoin setMiterLimit setDash setRenderingIntent setFlatness moveTo lineTo curveTo curveTo2 curveTo3 closePath rectangle stroke closeStroke fill eoFill fillStroke eoFillStroke closeFillStroke closeEOFillStroke endPath constructPath beginText endText setCharSpacing setWordSpacing setHScale setLeading setTextRise moveText setLeadingMoveText setTextMatrix nextLine showText showSpacedText nextLineShowText nextLineSetSpacingShowText setStrokeColorSpace setFillColorSpace setStrokeColor setFillColor setStrokeGray setFillGray setStrokeRGBColor setFillRGBColor setStrokeCMYKColor setFillCMYKColor markPoint markPointProps').split(' '));
  for (let i=0; i<fnArray.length; i++) {
    const op=names.get(fnArray[i]), a=argsArray[i];
    if (op==='save') stack.push(ctm);
    else if (op==='restore') { if (!stack.length) return [{kind:'unknown'}]; ctm=stack.pop()!; }
    else if (op==='transform') {
      if (ctm && a?.length===6 && a.every(Number.isFinite) && a[1]===0 && a[2]===0 && a[0]>0 && a[3]>0) {
        ctm=[ctm[0]*a[0],ctm[1]*a[3],ctm[2]+ctm[0]*a[4],ctm[3]+ctm[1]*a[5]];
      } else ctm=null;
    } else if (op==='paintImageXObject' || op==='paintInlineImageXObject') {
      if (regions.length>=64) return [{kind:'unknown'}];
      const bounds: Bounds | null = ctm && [ctm[2],ctm[3],ctm[2]+ctm[0],ctm[3]+ctm[1]];
      regions.push(bounds && bounds.every(Number.isFinite) && page.rotate===0 && page.userUnit===1 && items.length<=2048 ? classifyBounds(bounds,page.view,items) : {kind:'unknown'});
    } else if (op==='setFont') {
      // Type3 glyph streams can themselves paint images outside this operator list.
      if (!page.commonObjs.has(a[0]) || page.commonObjs.get(a[0])?.isType3Font) return [{kind:'unknown'}];
    } else if (!op || !ordinary.has(op)) return [{kind:'unknown'}];
  }
  return stack.length ? [{kind:'unknown'}] : regions;
}

// Shared extraction preserves page geometry and AcroForm values. It never
// executes document actions or infers business fields from PDF content.
export async function extractMachineReadablePdfText(buffer: Buffer | Uint8Array, signal?: AbortSignal, limits: { maxPages: number; maxChars: number; strict: boolean; inspectRaster?: boolean; preserveTextRows?: boolean } = { maxPages: 20, maxChars: 50_000, strict: false }): Promise<PdfDocumentText> {
  try {
    const mod = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjs = (mod as any).default ?? mod;
    const data = buffer instanceof Buffer
      ? new Uint8Array(buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength))
      : buffer;
    const task = pdfjs.getDocument({ data, disableWorker: true, isEvalSupported: false, ...pdfDocumentResources(), ...(limits.inspectRaster && { maxImageSize: 16_000_000, stopAtErrors: true }) });
    const cancel = () => { void task.destroy().catch(() => undefined); };
    signal?.addEventListener('abort', cancel, {once:true});
    try {
    signal?.throwIfAborted();
    const document = await task.promise;
    if (document.numPages > limits.maxPages) throw new PdfDocumentLimitError(`The PDF has more than ${limits.maxPages} pages.`);
    const pages: string[] = [];
    const scannedPageNumbers: number[] = [];
    const rasterPageNumbers: number[] = [];
    const pdfRasterPages: PdfRasterPage[] = [];
    let textCharacters = 0;
    const formPageNumbers: number[] = [];
    for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
      signal?.throwIfAborted();
      const page = await document.getPage(pageNumber);
      const content = await page.getTextContent();
      const annotations = await page.getAnnotations();
      if (limits.inspectRaster) {
        const regions = await inspectRasterPage(page, content.items, pdfjs.OPS);
        if (regions.length) { rasterPageNumbers.push(pageNumber); pdfRasterPages.push({pageNumber,regions}); }
        page.cleanup();
      }
      const fields = annotations.filter((item: { subtype?: string; fieldType?: string; fieldValue?: unknown }) => item.subtype === 'Widget' && item.fieldType === 'Tx' && typeof item.fieldValue === 'string' && item.fieldValue.trim());
      if (fields.length) formPageNumbers.push(pageNumber);
      const pageText = [...content.items.map((item: { str?: string }) => item.str ?? ''), ...fields.map((item: { fieldValue: string }) => item.fieldValue)].join(' ').trim();
      textCharacters += pageText.length;
      if (pageText.length < 20) scannedPageNumbers.push(pageNumber);
      if (!fields.length && !limits.preserveTextRows) {
        pages.push(`[PDF page ${pageNumber}] ${pageText}`);
        continue;
      }
      // Preserve row relationships when PDF text arrives in column order.
      // Use the same geometry for field values instead of trusting AcroForm names.
      const runs: Array<{ text: string; x: number; y: number }> = content.items.filter((item: { str?: string }) => item.str?.trim()).map((item: { str: string; transform: number[] }) => ({ text: item.str, x: item.transform[4], y: item.transform[5] }));
      for (const field of fields) runs.push({ text: field.fieldValue, x: field.rect[0], y: field.rect[1] });
      runs.sort((a,b) => b.y - a.y || a.x - b.x);
      const lines: Array<{ y: number; runs: typeof runs }> = [];
      for (const run of runs) {
        const line = lines.find(candidate => Math.abs(candidate.y - run.y) <= 5);
        if (line) line.runs.push(run); else lines.push({ y: run.y, runs: [run] });
      }
      pages.push(`[PDF page ${pageNumber}]\n` + lines.map(line => line.runs.sort((a,b)=>a.x-b.x).map(run=>run.text).join(' | ')).join('\n'));
    }
    await document.destroy?.();
    return {
      text: normalizeWhitespace(pages.join("\n\n")).slice(0, limits.maxChars),
      scannedPageNumbers,
      ...(limits.inspectRaster && { rasterPageNumbers, pdfRasterPages }),
      hasExtractableText: textCharacters > 0,
      truncated: pages.join("\n\n").length > limits.maxChars,
      pageCount: document.numPages,
      formPageNumbers,
    };
    } finally { signal?.removeEventListener("abort",cancel); await task.destroy().catch(() => undefined); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof PdfDocumentLimitError || limits.strict) throw error;
    return extractPdfTextFromCompressedStreams(buffer);
  }
}

function extractPdfTextFromCompressedStreams(buffer: Buffer | Uint8Array): PdfDocumentText {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const binary = bytes.toString("latin1");
  const pageCount = Math.max(1, (binary.match(/\/Type\s*\/Page\b/g) ?? []).length);
  const texts: string[] = [];
  const streamPattern = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamPattern.exec(binary)) !== null) {
    const raw = Buffer.from(match[1], "latin1");
    let decoded: string | null = null;
    try {
      decoded = inflateSync(raw, { maxOutputLength: 1_000_000 }).toString("latin1");
    } catch {
      decoded = raw.toString("latin1");
    }
    for (const hex of Array.from(decoded.matchAll(/<([0-9A-Fa-f\s]+)>\s*Tj/g))) {
      const compact = hex[1].replace(/\s+/g, "");
      if (compact.length % 2 === 0) texts.push(Buffer.from(compact, "hex").toString("utf8"));
    }
    for (const literal of Array.from(decoded.matchAll(/\(([^()]*)\)\s*Tj/g))) {
      texts.push(literal[1].replace(/\\([()\\])/g, "$1"));
    }
  }
  return {
    text: normalizeWhitespace(texts.join("\n")).slice(0, MAX_ATTACHMENT_TEXT_CHARS),
    pageCount,
    scannedPageNumbers: texts.join("").trim().length < 20 ? Array.from({ length: Math.min(pageCount, 20) }, (_, index) => index + 1) : [],
    formPageNumbers: [],
    hasExtractableText: texts.join("").trim().length > 0,
    truncated: true,
  };
}

