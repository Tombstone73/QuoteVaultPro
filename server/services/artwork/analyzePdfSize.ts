import { PDFDocument, PDFName, PDFNumber, type PDFPage } from "pdf-lib";
import type { InboundPdfPageSize, InboundPdfSizeAnalysis } from "@shared/inboundPdfSizeAnalysis";

const MAX_PDF_PAGES = 100;
const POINTS_PER_INCH = 72;
const PRECISION = 4;
const PDF_ANALYSIS_TIMEOUT_MS = 15_000;

export async function withAnalysisTimeout<T>(work: Promise<T>): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<T>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("PDF analysis timed out")), PDF_ANALYSIS_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function round(value: number) {
  return Math.round(value * (10 ** PRECISION)) / (10 ** PRECISION);
}

export function unavailablePdfAnalysis(errorCode: InboundPdfSizeAnalysis["errorCode"], fileIdentity: string | null): InboundPdfSizeAnalysis {
  return { status: errorCode === "UNAVAILABLE" ? "unavailable" : "failed", analyzedAt: new Date().toISOString(), fileIdentity, pageCount: null, pages: [], uniformPageSize: false, effectiveWidthInches: null, effectiveHeightInches: null, units: "in", errorCode };
}

function pageGeometry(page: PDFPage, pageNumber: number): InboundPdfPageSize | null {
  const rotation = ((page.getRotation().angle % 360) + 360) % 360;
  const unit = page.node.lookupMaybe(PDFName.of("UserUnit"), PDFNumber)?.asNumber() ?? 1;
  const boxes: NonNullable<InboundPdfPageSize["boxes"]> = {};
  for (const name of ["MediaBox", "CropBox", "BleedBox", "TrimBox"] as const) {
    let rectangle;
    try { rectangle = page.node[name]()?.asRectangle(); }
    catch { continue; } // A malformed optional box does not invalidate other boundaries.
    if (!rectangle) continue;
    const rotate = rotation === 90 || rotation === 270;
    const widthInches = round((rotate ? rectangle.height : rectangle.width) * unit / POINTS_PER_INCH);
    const heightInches = round((rotate ? rectangle.width : rectangle.height) * unit / POINTS_PER_INCH);
    if (Number.isFinite(widthInches) && widthInches > 0 && Number.isFinite(heightInches) && heightInches > 0)
      boxes[name] = {widthInches, heightInches};
  }
  for (const sourceBox of ["TrimBox", "CropBox", "MediaBox"] as const) {
    const size = boxes[sourceBox];
    if (size) return {pageNumber, rotation, sourceBox, ...size, boxes};
  }
  return null;
}

export async function analyzePdfBytes(bytes: Uint8Array, fileIdentity: string | null): Promise<InboundPdfSizeAnalysis> {
  try {
    const document = await withAnalysisTimeout(PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false }));
    const pages = document.getPages();
    if (pages.length === 0) return unavailablePdfAnalysis("INVALID_GEOMETRY", fileIdentity);
    if (pages.length > MAX_PDF_PAGES) return unavailablePdfAnalysis("PAGE_LIMIT", fileIdentity);
    const dimensions: InboundPdfPageSize[] = [];
    for (let index = 0; index < pages.length; index += 1) {
      const size = pageGeometry(pages[index], index + 1);
      if (!size) return unavailablePdfAnalysis("INVALID_GEOMETRY", fileIdentity);
      dimensions.push(size);
    }
    const first = dimensions[0];
    const uniformPageSize = dimensions.every((page) => page.widthInches === first.widthInches && page.heightInches === first.heightInches);
    return { status: "succeeded", analyzedAt: new Date().toISOString(), fileIdentity, pageCount: dimensions.length, pages: dimensions, uniformPageSize, effectiveWidthInches: uniformPageSize ? first.widthInches : null, effectiveHeightInches: uniformPageSize ? first.heightInches : null, units: "in", errorCode: null };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    return unavailablePdfAnalysis(message.includes("encrypted") || message.includes("password") ? "ENCRYPTED_PDF" : "INVALID_PDF", fileIdentity);
  }
}
