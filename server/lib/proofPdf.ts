import { PDFDocument, StandardFonts, degrees, rgb, type PDFPage, type PDFFont } from "pdf-lib";
import type { ProductionSides } from "@shared/productionHydration";

import type { IssuedProofArtwork } from "@shared/issuedProofArtwork";

type ProofPdfResult = { bytes: Uint8Array; renderStatus: BasicProofRenderStatus; artwork: IssuedProofArtwork[] };

type BasicProofPreview = {
  bytes: Buffer;
  mimeType: string | null;
  fileName: string;
};

export type BasicProofRenderStatus = "ready" | "metadata_only";

export type BasicProofPdfArgs = {
  orderNumber: string | null;
  lineItemLabel: string;
  displaySizeLabel: string | null;
  finishedWidth?: number | null;
  finishedHeight?: number | null;
  quantity: number | null;
  finishingSummary: string[];
  printSides: ProductionSides;
  printSidesApplicable?: boolean;
  pdfNotes?: string | null;
  useSameArtworkBothSides: boolean;
  preflightStatus: string;
  generatedAt: Date;
  artworkPreviews: ProofArtworkPreview[];
};

type BasicProofSinglePageArgs = Omit<BasicProofPdfArgs, "artworkPreviews"> & ProofArtworkPreview;

export type ProofArtworkMediaBox = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export function resolveProofArtworkMediaBox(args: {
  x: number;
  y: number;
  maxWidth: number;
  maxHeight: number;
  finishedWidth?: number | null;
  finishedHeight?: number | null;
}): ProofArtworkMediaBox {
  const finishedWidth = Number(args.finishedWidth);
  const finishedHeight = Number(args.finishedHeight);
  const hasFinishedAspectRatio = Number.isFinite(finishedWidth) && finishedWidth > 0
    && Number.isFinite(finishedHeight) && finishedHeight > 0;
  const aspectRatio = hasFinishedAspectRatio ? finishedWidth / finishedHeight : args.maxWidth / args.maxHeight;
  const width = Math.min(args.maxWidth, args.maxHeight * aspectRatio);
  const height = width / aspectRatio;
  return {
    x: args.x + (args.maxWidth - width) / 2,
    y: args.y + (args.maxHeight - height) / 2,
    width,
    height,
  };
}

export async function generateBasicProofPdfBytes(args: BasicProofPdfArgs): Promise<ProofPdfResult> {
  const panels = args.artworkPreviews.length > 0
    ? args.artworkPreviews
    : [{ label: "Artwork" as const, sourceFileName: null, preview: null, previewError: "Artwork not assigned." }];

  // A selected source must always have a place in the proof package.  In particular,
  // one-sided jobs can still legitimately have several artwork files (for example,
  // one Coroplast sign per file); rendering only panels[0] silently dropped the rest.
  if (args.useSameArtworkBothSides || panels.length === 1) {
    return generateSingleArtworkProofPdfBytes({ ...args, ...panels[0] });
  }

  const combined = await PDFDocument.create();
  const artwork: IssuedProofArtwork[] = [];
  let allReady = true;
  for (const panel of panels) {
    const rendered = await generateSingleArtworkProofPdfBytes({ ...args, ...panel });
    allReady = allReady && rendered.renderStatus === "ready";
    const source = await PDFDocument.load(rendered.bytes);
    const pageOffset = combined.getPageCount();
    artwork.push(...rendered.artwork.map(group => ({ ...group, firstPage: group.firstPage + pageOffset })));
    const pages = await combined.copyPages(source, source.getPageIndices());
    for (const page of pages) combined.addPage(page);
  }
  combined.setTitle(`Proof - ${args.lineItemLabel}`);
  combined.setSubject(`Double-sided proof with ${panels.length} artwork sides`);
  return {
    bytes: await combined.save({ useObjectStreams: false }),
    renderStatus: allReady ? "ready" : "metadata_only",
    artwork,
  };
}

export type ProofArtworkPreview = {
  label: "Artwork" | "Front" | "Back";
  sourceFileName: string | null;
  allocatedQuantity?: number | null;
  preview: BasicProofPreview | null;
  previewError?: string | null;
};

export async function generateCombinedProofPdfBytes(
  items: BasicProofPdfArgs[],
): Promise<ProofPdfResult> {
  if (items.length === 0) {
    throw new Error("A combined proof requires at least one line item");
  }

  const combined = await PDFDocument.create();
  const artwork: IssuedProofArtwork[] = [];
  let allPreviewsReady = true;
  for (const item of items) {
    const rendered = await generateBasicProofPdfBytes(item);
    allPreviewsReady = allPreviewsReady && rendered.renderStatus === "ready";
    const source = await PDFDocument.load(rendered.bytes);
    const pageOffset = combined.getPageCount();
    artwork.push(...rendered.artwork.map(group => ({ ...group, firstPage: group.firstPage + pageOffset, lineLabel: item.lineItemLabel })));
    const pages = await combined.copyPages(source, source.getPageIndices());
    for (const page of pages) combined.addPage(page);
  }

  const orderNumber = items[0]?.orderNumber;
  combined.setTitle(`Combined Proof${orderNumber ? ` - Order ${orderNumber}` : ""}`);
  combined.setSubject(`Combined proof package covering ${items.length} line items`);
  combined.setCreator("QuoteVaultPro");
  combined.setProducer("QuoteVaultPro");
  return {
    bytes: await combined.save({ useObjectStreams: false }),
    renderStatus: allPreviewsReady ? "ready" : "metadata_only",
    artwork,
  };
}

function drawWrappedText(args: {
  page: PDFPage;
  text: string;
  x: number;
  y: number;
  maxWidth: number;
  lineHeight: number;
  font: PDFFont;
  size: number;
  color?: ReturnType<typeof rgb>;
}) {
  const { page, text, x, y, maxWidth, lineHeight, font, size, color = rgb(0.14, 0.17, 0.23) } = args;
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (font.widthOfTextAtSize(candidate, size) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    current = word;
  }

  if (current) lines.push(current);

  let cursorY = y;
  for (const line of lines) {
    page.drawText(line, { x, y: cursorY, font, size, color });
    cursorY -= lineHeight;
  }

  return cursorY;
}

export function buildProofPdfFacts(args: BasicProofSinglePageArgs): Array<{ label: string; value: string }> {
  return [
    { label: "Finished Size", value: args.displaySizeLabel || "Not specified" },
    { label: "Artwork Quantity", value: args.allocatedQuantity != null ? String(args.allocatedQuantity) : "Not specified" },
    { label: "Line-item Total", value: args.quantity != null ? String(args.quantity) : "Not specified" },
    ...(args.printSidesApplicable ?? args.printSides !== "Unknown"
      ? [{ label: "Print Sides", value: args.printSides === "Unknown" ? "Not selected" : args.printSides }]
      : []),
    ...(args.printSides === "Double-sided" && args.useSameArtworkBothSides
      ? [{ label: "Artwork Sides", value: "Same artwork used on front and back." }]
      : []),
    { label: "Preflight", value: args.preflightStatus.replace(/_/g, " ") },
    { label: "Source", value: args.sourceFileName || "Persisted artwork source" },
  ];
}

async function generateSingleArtworkProofPdfBytes(args: BasicProofSinglePageArgs): Promise<ProofPdfResult> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([612, 792]);
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const supported = new Set(font.getCharacterSet());
  const printableMetadata = (value: string) => Array.from(value.normalize("NFC"), character =>
    supported.has(character.codePointAt(0)!) ? character : /\s/.test(character) ? " " : "?"
  ).join("");
  const pageWidth = page.getWidth();
  const pageHeight = page.getHeight();
  const margin = 42;
  const previewWidth = 300;
  const previewHeight = 390;
  const panelX = margin + previewWidth + 18;
  const panelWidth = pageWidth - panelX - margin;

  pdfDoc.setTitle(`Proof - ${args.lineItemLabel}`);
  pdfDoc.setSubject("QuoteVaultPro basic proof");
  pdfDoc.setCreator("QuoteVaultPro");
  pdfDoc.setProducer("QuoteVaultPro");
  pdfDoc.setCreationDate(args.generatedAt);
  pdfDoc.setModificationDate(args.generatedAt);

  page.drawRectangle({ x: 0, y: pageHeight - 110, width: pageWidth, height: 110, color: rgb(0.96, 0.97, 0.99) });
  page.drawText("Basic Proof", { x: margin, y: pageHeight - 56, font: fontBold, size: 24, color: rgb(0.07, 0.18, 0.66) });
  const artworkLabel = args.useSameArtworkBothSides && args.printSides === "Double-sided"
    ? "Front & Back Artwork"
    : args.label === "Artwork"
      ? "Artwork"
      : `${args.label} Artwork`;
  page.drawText(printableMetadata(`${args.lineItemLabel || "Line Item"} - ${artworkLabel}`), { x: margin, y: pageHeight - 84, font: font, size: 12, color: rgb(0.18, 0.21, 0.29) });

  const orderLabel = args.orderNumber ? printableMetadata(`Order #${args.orderNumber}`) : "Order";
  page.drawText(orderLabel, { x: pageWidth - margin - fontBold.widthOfTextAtSize(orderLabel, 11), y: pageHeight - 56, font: fontBold, size: 11, color: rgb(0.18, 0.21, 0.29) });
  page.drawText(`Generated ${args.generatedAt.toISOString().replace("T", " ").slice(0, 16)} UTC`, {
    x: pageWidth - margin - font.widthOfTextAtSize(`Generated ${args.generatedAt.toISOString().replace("T", " ").slice(0, 16)} UTC`, 9),
    y: pageHeight - 74,
    font,
    size: 9,
    color: rgb(0.39, 0.44, 0.55),
  });

  const previewX = margin;
  const previewY = pageHeight - 132 - previewHeight;
  page.drawRectangle({ x: previewX, y: previewY, width: previewWidth, height: previewHeight, borderColor: rgb(0.78, 0.82, 0.9), borderWidth: 1, color: rgb(1, 1, 1) });
  const mediaBox = resolveProofArtworkMediaBox({
    x: previewX + 12,
    y: previewY + 12,
    maxWidth: previewWidth - 24,
    maxHeight: previewHeight - 24,
    finishedWidth: args.finishedWidth,
    finishedHeight: args.finishedHeight,
  });
  const mediaInset = 6;
  const artworkMaxWidth = Math.max(1, mediaBox.width - mediaInset * 2);
  const artworkMaxHeight = Math.max(1, mediaBox.height - mediaInset * 2);

  const artwork: IssuedProofArtwork[] = [];
  let previewRendered = false;
  if (args.preview?.bytes?.length) {
    try {
      const mime = String(args.preview.mimeType || "").toLowerCase();
      if (mime.includes("application/pdf")) {
        const source = await PDFDocument.load(args.preview.bytes);
        const pages = await Promise.all(source.getPages().map(async sourcePage => {
          const { x, y, width, height } = sourcePage.getMediaBox();
          const content = sourcePage.node.Contents()
            ? await pdfDoc.embedPage(sourcePage, { left: x, bottom: y, right: x + width, top: y + height })
            : null;
          return { content, width, height, rotation: sourcePage.getRotation() };
        }));
        for (const { content, width, height, rotation } of pages) {
          // Copy drawing content without copying annotations, links or PDF actions.
          // Use the full media box so visible marks outside the trim survive.
          const detail = pdfDoc.addPage([width, height]);
          detail.setRotation(rotation);
          if (content) detail.drawPage(content);
        }
        const first = pages.find(candidate => candidate.content);
        if (first?.content) {
          const angle = ((first.rotation.angle % 360) + 360) % 360;
          const sideways = angle === 90 || angle === 270;
          const width = sideways ? first.content.height : first.content.width;
          const height = sideways ? first.content.width : first.content.height;
          const scale = Math.min(artworkMaxWidth / width, artworkMaxHeight / height);
          const x = mediaBox.x + (mediaBox.width - width * scale) / 2;
          const y = mediaBox.y + (mediaBox.height - height * scale) / 2;
          // PDF /Rotate is clockwise; drawPage rotates counterclockwise.
          page.drawPage(first.content, {
            x: x + (angle === 180 || angle === 270 ? width * scale : 0),
            y: y + (angle === 90 || angle === 180 ? height * scale : 0),
            rotate: degrees(-angle), xScale: scale, yScale: scale,
          });
          artwork.push({ side: args.useSameArtworkBothSides ? "Both" : args.label, firstPage: 2, pageCount: pages.length });
          previewRendered = true;
        }
      } else {
        const image = mime.includes("png")
          ? await pdfDoc.embedPng(args.preview.bytes)
          : mime.includes("jpeg") || mime.includes("jpg")
            ? await pdfDoc.embedJpg(args.preview.bytes)
            : null;

        if (image) {
          const dims = image.scale(1);
          const scale = Math.min(artworkMaxWidth / dims.width, artworkMaxHeight / dims.height);
          const drawWidth = dims.width * scale;
          const drawHeight = dims.height * scale;
          const drawX = mediaBox.x + (mediaBox.width - drawWidth) / 2;
          const drawY = mediaBox.y + (mediaBox.height - drawHeight) / 2;
          page.drawImage(image, { x: drawX, y: drawY, width: drawWidth, height: drawHeight });
          const pointsPerPixel = Math.min(1, 720 / Math.max(dims.width, dims.height));
          const width = dims.width * pointsPerPixel;
          const height = dims.height * pointsPerPixel;
          pdfDoc.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
          artwork.push({ side: args.useSameArtworkBothSides ? "Both" : args.label, firstPage: 2, pageCount: 1 });
          previewRendered = true;
        }
      }
    } catch {
      previewRendered = false;
    }
  }

  if (!previewRendered) {
    page.drawRectangle({ x: mediaBox.x + mediaInset, y: mediaBox.y + mediaInset, width: artworkMaxWidth, height: artworkMaxHeight, color: rgb(1, 0.97, 0.93) });
    page.drawText("Incomplete Draft Proof", { x: margin + 32, y: pageHeight - 188, font: fontBold, size: 16, color: rgb(0.66, 0.21, 0.07) });
    drawWrappedText({
      page,
      text: args.previewError
        ? `Artwork preview could not be embedded. ${args.previewError} Do not send this draft to the customer.`
        : args.sourceFileName
          ? `Artwork preview could not be embedded for ${args.sourceFileName}. Do not send this draft to the customer.`
          : "Artwork preview could not be embedded from the persisted source. Do not send this draft to the customer.",
      x: margin + 32,
      y: pageHeight - 218,
      maxWidth: previewWidth - 64,
      lineHeight: 16,
      font,
      size: 11,
      color: rgb(0.48, 0.24, 0.12),
    });
  }

  page.drawRectangle({
    ...mediaBox,
    borderColor: rgb(0.31, 0.45, 0.74),
    borderWidth: 1.25,
    borderOpacity: 0.9,
  });

  page.drawText("Proof Basis", { x: panelX, y: pageHeight - 154, font: fontBold, size: 15, color: rgb(0.14, 0.17, 0.23) });

  const facts = buildProofPdfFacts(args);

  let cursorY = pageHeight - 182;
  for (const fact of facts) {
    page.drawText(fact.label.toUpperCase(), { x: panelX, y: cursorY, font: fontBold, size: 8, color: rgb(0.43, 0.48, 0.58) });
    cursorY = drawWrappedText({
      page,
      text: printableMetadata(fact.value),
      x: panelX,
      y: cursorY - 16,
      maxWidth: panelWidth,
      lineHeight: 14,
      font,
      size: 11,
    }) - 10;
  }

  page.drawText("Finishing Facts", { x: panelX, y: cursorY - 8, font: fontBold, size: 13, color: rgb(0.14, 0.17, 0.23) });
  cursorY -= 30;

  const finishing = args.finishingSummary.length > 0 ? args.finishingSummary : ["No finishing details were captured in persisted line-item data."];
  for (const item of finishing.slice(0, 8)) {
    page.drawCircle({ x: panelX + 4, y: cursorY + 4, size: 2.5, color: rgb(0.07, 0.18, 0.66) });
    cursorY = drawWrappedText({
      page,
      text: printableMetadata(item),
      x: panelX + 12,
      y: cursorY,
      maxWidth: panelWidth - 12,
      lineHeight: 14,
      font,
      size: 10.5,
    }) - 8;
  }

  page.drawLine({ start: { x: margin, y: 72 }, end: { x: pageWidth - margin, y: 72 }, thickness: 1, color: rgb(0.86, 0.89, 0.94) });
  drawWrappedText({
    page,
    text: "This proof is generated from saved line-item data and saved artwork sources only. It is an approval artifact, not a production-ready preflight result.",
    x: margin,
    y: 56,
    maxWidth: pageWidth - margin * 2,
    lineHeight: 12,
    font,
    size: 9,
    color: rgb(0.43, 0.48, 0.58),
  });

  // Notes get their own page so long instructions cannot overlap artwork or specifications.
  // Keep the original artwork pages unchanged when annotating a manual proof as well.
  if (args.pdfNotes?.trim()) await appendProofNotesPages(pdfDoc, args.pdfNotes);

  return {
    bytes: await pdfDoc.save({ useObjectStreams: false }),
    renderStatus: previewRendered ? "ready" : "metadata_only",
    artwork,
  };
}

export async function appendProofNotesPages(document: PDFDocument, notes: string): Promise<void> {
  const font = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  let page = document.addPage([612, 792]);
  let y = 720;
  const heading = () => page.drawText("Customer Proof Notes", { x: 42, y: 750, font: bold, size: 16 });
  heading();
  const text = notes.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, " ");
  try { font.encodeText(text.replace(/[\r\n]/g, " ")); }
  catch { throw Object.assign(new Error("Printed proof notes contain a character unsupported by the existing PDF font. Replace that character and retry; the original proof is preserved."), { statusCode: 400 }); }
  const drawLine = (line: string) => {
    if (y < 54) { page = document.addPage([612, 792]); y = 720; heading(); }
    page.drawText(line, { x: 42, y, font, size: 11 }); y -= 16;
  };
  for (const paragraph of text.split(/\r?\n/)) {
    let line = "";
    for (const character of paragraph) {
      if (font.widthOfTextAtSize(line + character, 11) > 528) { drawLine(line); line = ""; }
      line += character;
    }
    drawLine(line); y -= 6;
  }
}
