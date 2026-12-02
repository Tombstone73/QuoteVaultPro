import { PDFDocument, StandardFonts, rgb, type PDFImage } from "pdf-lib";
import { tryDecodeDataUrl, wrapText } from "./commercialPdfDrawing";

type Party = { name: string; details: (string | null | undefined)[] };
type PurchaseOrderPresentation = {
  number: string;
  issueDate: string;
  revision: number | null;
  company: Party;
  vendor: Party | null;
  shipTo: Party;
  logoDataUrl?: string | null;
  details: { label: string; value: string }[];
  items: { description: string; sku: string | null; note?: string | null; quantity: string; unitCost: string; amount: string }[];
  totals: { label: string; amount: string }[];
  grandTotal: string;
  paymentInstructions: string | null;
  notes: string | null;
};

const WIDTH = 612;
const HEIGHT = 792;
const MARGIN = 44;
const TOP = HEIGHT - MARGIN;
const BOTTOM = 61;
const RIGHT = WIDTH - MARGIN;
const CONTENT_WIDTH = RIGHT - MARGIN;
const GAP = 26;
const HALF = (CONTENT_WIDTH - GAP) / 2;
const HEADER_HEIGHT = 24;
const ROW_PADDING = 7;
const RULE = rgb(0.78, 0.8, 0.82);
const INK = rgb(0.09, 0.11, 0.14);
const MUTED = rgb(0.27, 0.3, 0.34);
const BAND = rgb(0.91, 0.93, 0.95);
const STRIPE = rgb(0.965, 0.972, 0.98);

type LineStyle = { size?: number; bold?: boolean; muted?: boolean; height?: number };
type TextLine = { text: string; size: number; height: number; bold?: boolean; muted?: boolean };
type Column = { x: number; alignment?: "right"; lines: TextLine[] };
const columns = {
  item: MARGIN + 8,
  description: MARGIN + 45,
  descriptionWidth: 216,
  quantity: MARGIN + 342,
  unitCost: MARGIN + 425,
  amount: RIGHT - 8,
};

export async function renderPurchaseOrderTemplate(input: PurchaseOrderPresentation, at: Date): Promise<Buffer> {
  const document = await PDFDocument.create();
  const revision = input.revision === null ? "DRAFT" : "Revision " + input.revision;
  const date = (input.revision === null ? "Draft date" : "Issue date") + "  " + input.issueDate;
  document.setTitle(input.number + " " + revision);
  document.setCreationDate(at);
  document.setModificationDate(at);

  const regular = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(regular.getCharacterSet());
  const printable = (value: string) => Array.from(value.normalize("NFC"), char =>
    char === "\n" || supported.has(char.codePointAt(0)!) ? char : /\s/.test(char) ? " " : "?").join("");
  const font = (emphasized?: boolean) => emphasized ? bold : regular;
  const textLines = (value: string | null | undefined, maxWidth: number, style: LineStyle = {}): TextLine[] => {
    if (!value?.trim()) return [];
    const size = style.size ?? 10;
    return wrapText({ text: printable(value.replace(/\r\n?/g, "\n")), maxWidth, font: font(style.bold), fontSize: size })
      .map(text => ({ ...style, text, size, height: style.height ?? size + 4 }));
  };
  const heightOf = (lines: readonly TextLine[]) => lines.reduce((total, line) => total + line.height, 0);
  const label = (value: string, width = HALF) => textLines(value, width, { bold: true, size: 9, height: 17, muted: true });

  let page = document.addPage([WIDTH, HEIGHT]);
  let y = TOP;
  const continuationTitle = textLines(input.number, CONTENT_WIDTH, { bold: true, size: 13 });
  const continuationTop = TOP - 32 - heightOf(continuationTitle);
  function text(value: string, x: number, baseline: number, style: LineStyle = {}, right = false) {
    if (!value) return;
    const face = font(style.bold);
    const size = style.size ?? 10;
    const safe = printable(value);
    page.drawText(safe, {
      x: right ? x - face.widthOfTextAtSize(safe, size) : x,
      y: baseline, size, font: face, color: style.muted ? MUTED : INK,
    });
  }
  function rule(x = MARGIN, end = RIGHT, atY = y) {
    page.drawLine({ start: { x, y: atY }, end: { x: end, y: atY }, thickness: 0.6, color: RULE });
  }
  function band(x: number, right: number, top: number, height: number, color = BAND) {
    page.drawRectangle({ x, y: top - height, width: right - x, height, color });
  }
  function newPage() {
    page = document.addPage([WIDTH, HEIGHT]);
    y = TOP;
    text("PURCHASE ORDER", MARGIN, y - 9, { bold: true, size: 9 });
    text(revision, RIGHT, y - 9, { bold: true, size: 9 }, true);
    y -= 16;
    for (const line of continuationTitle) {
      text(line.text, MARGIN, y - line.size, line);
      y -= line.height;
    }
    rule(MARGIN, RIGHT, y - 3);
    y -= 16;
  }
  function ensure(height: number) {
    if (y - height < BOTTOM) newPage();
  }
  function flowColumns(group: Column[]) {
    const offsets = group.map(() => 0);
    ensure(Math.max(0, ...group.map(column => heightOf(column.lines.slice(0, 2)))));
    while (group.some((column, index) => offsets[index] < column.lines.length)) {
      let deepest = y;
      for (const [index, column] of group.entries()) {
        let top = y;
        while (offsets[index] < column.lines.length) {
          const line = column.lines[offsets[index]];
          if (top - line.height < BOTTOM) break;
          text(line.text, column.x, top - line.size, line, column.alignment === "right");
          top -= line.height;
          offsets[index] += 1;
        }
        deepest = Math.min(deepest, top);
      }
      y = deepest;
      if (group.some((column, index) => offsets[index] < column.lines.length)) newPage();
    }
  }

  let logo: PDFImage | undefined;
  const decoded = input.logoDataUrl && tryDecodeDataUrl(input.logoDataUrl);
  if (decoded) {
    try {
      logo = await (decoded.mime === "png" ? document.embedPng(decoded.bytes) : document.embedJpg(decoded.bytes));
    } catch {
      // Optional branding does not prevent an otherwise printable document.
    }
  }
  const logoScale = logo ? Math.min(56 / logo.width, 36 / logo.height) : 0;
  const logoWidth = logo ? logo.width * logoScale : 0;
  if (logo) {
    page.drawImage(logo, { x: MARGIN, y: y - logo.height * logoScale, width: logoWidth, height: logo.height * logoScale });
  }
  const companyX = MARGIN + (logoWidth ? logoWidth + 12 : 0);
  const companyWidth = 304 - (companyX - MARGIN);
  flowColumns([
    { x: companyX, lines: [
      ...textLines(input.company.name, companyWidth, { size: 17, bold: true, height: 23 }),
      ...input.company.details.flatMap(detail => textLines(detail, companyWidth, { size: 9.5, muted: true })),
    ] },
    { x: RIGHT, alignment: "right", lines: [
      ...textLines("PURCHASE ORDER", 194, { size: 10, bold: true, muted: true, height: 16 }),
      ...textLines(input.number, 194, { size: 23, bold: true, height: 28 }),
      ...textLines(date, 194, { size: 9.5 }),
      ...textLines(revision, 194, { size: 10, bold: true }),
    ] },
  ]);
  rule(MARGIN, RIGHT, y - 6);
  y -= 24;

  const party = (heading: string, value: Party | null) => {
    if (!value) return [];
    const lines = [
      ...textLines(value.name, HALF, { size: 11, bold: true }),
      ...value.details.flatMap(detail => textLines(detail, HALF, { size: 9.5 })),
    ];
    return lines.length ? [...label(heading), ...lines] : [];
  };
  const vendor = party("VENDOR", input.vendor);
  const shipTo = party("SHIP TO", input.shipTo);
  if (vendor.length || shipTo.length) {
    flowColumns([{ x: MARGIN, lines: vendor }, { x: MARGIN + HALF + GAP, lines: shipTo }]);
    y -= 18;
  }

  if (input.details.length) {
    rule();
    y -= 9;
    const details = input.details.map(({ label: key, value }) => textLines(key + "  " + value, HALF, { size: 9.5 }));
    flowColumns([
      { x: MARGIN, lines: details.filter((_, index) => index % 2 === 0).flat() },
      { x: MARGIN + HALF + GAP, lines: details.filter((_, index) => index % 2 === 1).flat() },
    ]);
    y -= 17;
  }
  function tableHeading() {
    band(MARGIN, RIGHT, y, HEADER_HEIGHT);
    const baseline = y - 15.5;
    const style = { bold: true, size: 9 };
    text("Item", columns.item, baseline, style);
    text("Description / SKU", columns.description, baseline, style);
    text("Quantity", columns.quantity, baseline, style, true);
    text("Unit Cost", columns.unitCost, baseline, style, true);
    text("Amount", columns.amount, baseline, style, true);
    y -= HEADER_HEIGHT;
  }
  function tablePage() {
    newPage();
    tableHeading();
  }
  const itemRows = input.items.map(item => ({
    item, lines: [
      ...textLines(item.description, columns.descriptionWidth),
      ...textLines(item.sku && "Vendor SKU  " + item.sku, columns.descriptionWidth, { size: 9, muted: true }),
      ...textLines(item.note && "Line notes  " + item.note, columns.descriptionWidth, { size: 9, muted: true }),
    ],
  }));
  const freshTableCapacity = continuationTop - HEADER_HEIGHT - BOTTOM;
  const rowHeight = (lines: TextLine[]) => Math.max(14, heightOf(lines)) + ROW_PADDING * 2;
  if (itemRows.length) {
    const firstHeight = rowHeight(itemRows[0].lines);
    const needs = firstHeight <= freshTableCapacity ? firstHeight : 40;
    ensure(HEADER_HEIGHT + needs);
    tableHeading();
  }
  for (const [index, { item, lines }] of itemRows.entries()) {
    const fullHeight = rowHeight(lines);
    if (y - fullHeight < BOTTOM && fullHeight <= freshTableCapacity) tablePage();
    let offset = 0;
    do {
      if (y - 2 * ROW_PADDING - Math.max(14, lines[offset]?.height ?? 14) < BOTTOM) tablePage();
      let rowTop = y - ROW_PADDING;
      const from = offset;
      while (offset < lines.length && rowTop - lines[offset].height - ROW_PADDING >= BOTTOM) {
        rowTop -= lines[offset].height;
        offset += 1;
      }
      const bottom = Math.min(rowTop, y - ROW_PADDING - 14) - ROW_PADDING;
      if (index % 2 === 1) band(MARGIN, RIGHT, y, y - bottom, STRIPE);
      rule(MARGIN, RIGHT, bottom);
      const baseline = y - ROW_PADDING - 10;
      text(String(index + 1), columns.item, baseline, { size: 9, bold: true, muted: from > 0 });
      if (from === 0) {
        text(item.quantity, columns.quantity, baseline, { size: 9.5 }, true);
        text(item.unitCost, columns.unitCost, baseline, { size: 9.5 }, true);
        text(item.amount, columns.amount, baseline, { size: 9.5, bold: true }, true);
      } else {
        text("cont.", columns.item, baseline - 9, { size: 7, muted: true });
      }
      let top = y - ROW_PADDING;
      for (const line of lines.slice(from, offset)) {
        text(line.text, columns.description, top - line.size, line);
        top -= line.height;
      }
      y = bottom;
      if (offset < lines.length) tablePage();
    } while (offset < lines.length);
  }

  const totalsLeft = RIGHT - 239;
  const totals = input.totals.map(entry => ({
    amount: entry.amount, lines: textLines(entry.label, 147, { size: 9.5 }),
  }));
  const totalsHeight = totals.reduce((total, row) => total + heightOf(row.lines) + 5, 0) + 53;
  y -= 24;
  if (totalsHeight <= continuationTop - BOTTOM) ensure(totalsHeight);
  ensure((totals[0] ? heightOf(totals[0].lines) : 14) + 22);
  text("TOTALS", totalsLeft, y - 9, { size: 9, bold: true, muted: true });
  y -= 20;
  for (const [index, total] of totals.entries()) {
    const height = heightOf(total.lines) + 5;
    const needed = height + (index === totals.length - 1 ? 32 : 0);
    if (y - needed < BOTTOM) {
      newPage();
      text("TOTALS (CONTINUED)", totalsLeft, y - 9, { size: 9, bold: true, muted: true });
      y -= 20;
    }
    text(total.amount, columns.amount, y - 9.5, { size: 9.5 }, true);
    for (const line of total.lines) {
      text(line.text, totalsLeft, y - line.size, line);
      y -= line.height;
    }
    y -= 5;
  }
  ensure(32);
  band(totalsLeft - 9, RIGHT, y, 30);
  text("Grand Total", totalsLeft, y - 18.5, { size: 11, bold: true });
  text(input.grandTotal, columns.amount, y - 19, { size: 12, bold: true }, true);
  y -= 49;

  for (const [heading, value] of [["Payment instructions", input.paymentInstructions], ["Notes", input.notes]] as const) {
    if (!value?.trim()) continue;
    flowColumns([{ x: MARGIN, lines: [...label(heading.toUpperCase(), CONTENT_WIDTH), ...textLines(value, CONTENT_WIDTH)] }]);
    y -= 15;
  }

  const pages = document.getPages();
  if (pages.length > 1) {
    pages.forEach((current, index) => {
      page = current;
      rule(MARGIN, RIGHT, 47);
      text(input.number, MARGIN, 33, { size: 8, muted: true });
      text("Page " + (index + 1) + " of " + pages.length, RIGHT, 33, { size: 8, muted: true }, true);
    });
  }
  return Buffer.from(await document.save());
}
