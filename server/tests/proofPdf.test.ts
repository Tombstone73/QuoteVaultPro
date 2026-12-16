import { describe, expect, test } from "@jest/globals";

import { PDFDocument, degrees } from "pdf-lib";
import { buildProofPdfFacts, generateBasicProofPdfBytes, generateCombinedProofPdfBytes, resolveProofArtworkMediaBox } from "../lib/proofPdf";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wn6v0sAAAAASUVORK5CYII=",
  "base64",
);

describe("generateBasicProofPdfBytes", () => {
  test("renders embeddable artwork even when source metadata contains an unsupported glyph", async () => {
    const result = await generateBasicProofPdfBytes({
      orderNumber: "SO-123",
      lineItemLabel: "Test Line Item",
      displaySizeLabel: "24 x 36 in",
      quantity: 10,
      finishingSummary: ["Trim"],
      printSides: "Single-sided",
      useSameArtworkBothSides: false,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      artworkPreviews: [{
        label: "Artwork",
        sourceFileName: "artwork\uF020.png",
        preview: { bytes: ONE_PIXEL_PNG, mimeType: "image/png", fileName: "artwork.png" },
      }],
    });

    expect(result.renderStatus).toBe("ready");
    expect(result.bytes.byteLength).toBeGreaterThan(0);
    expect(Buffer.from(result.bytes).toString("latin1")).not.toContain("Preview unavailable in this runtime");
  });

  test("marks the rendered proof as metadata_only when no preview can be embedded", async () => {
    const result = await generateBasicProofPdfBytes({
      orderNumber: "SO-124",
      lineItemLabel: "Test Line Item",
      displaySizeLabel: "24 x 36 in",
      quantity: 10,
      finishingSummary: ["Trim"],
      printSides: "Single-sided",
      useSameArtworkBothSides: false,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      artworkPreviews: [{ label: "Artwork", sourceFileName: "artwork.ai", preview: null }],
    });

    expect(result.renderStatus).toBe("metadata_only");
    expect(result.bytes.byteLength).toBeGreaterThan(0);
  });

  test("renders every selected artwork file for a one-sided proof package", async () => {
    const preview = { bytes: ONE_PIXEL_PNG, mimeType: "image/png", fileName: "artwork.png" };
    const result = await generateBasicProofPdfBytes({
      orderNumber: "SO-125",
      lineItemLabel: "Coroplast signs",
      displaySizeLabel: "24 x 18 in",
      quantity: 2,
      finishingSummary: [],
      printSides: "Single-sided",
      useSameArtworkBothSides: false,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      artworkPreviews: [
        { label: "Artwork", sourceFileName: "sign-one.png", preview },
        { label: "Artwork", sourceFileName: "sign-two.png", preview },
      ],
    });

    const document = await PDFDocument.load(result.bytes);
    expect(result.renderStatus).toBe("ready");
    expect(document.getPageCount()).toBe(4);
  });
});

describe("generateCombinedProofPdfBytes", () => {
  test("creates a facts page and a labeled artwork page for each selected line item", async () => {
    const base = {
      orderNumber: "SO-200",
      displaySizeLabel: "24 x 36 in",
      quantity: 2,
      finishingSummary: ["Trim"],
      printSides: "Single-sided" as const,
      useSameArtworkBothSides: false,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      artworkPreviews: [{
        label: "Artwork" as const,
        sourceFileName: "artwork\uF020.png",
        preview: { bytes: ONE_PIXEL_PNG, mimeType: "image/png", fileName: "artwork.png" },
      }],
    };
    const result = await generateCombinedProofPdfBytes([
      { ...base, lineItemLabel: "Banner" },
      { ...base, lineItemLabel: "Yard Sign" },
    ]);
    const document = await PDFDocument.load(result.bytes);
    expect(result.renderStatus).toBe("ready");
    expect(document.getPageCount()).toBe(4);
  });

  test("renders mixed single- and double-sided line items with both double-sided previews", async () => {
    const base = {
      orderNumber: "SO-201",
      displaySizeLabel: "24 x 36 in",
      quantity: 2,
      finishingSummary: ["Trim"],
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
    };
    const preview = { bytes: ONE_PIXEL_PNG, mimeType: "image/png", fileName: "artwork.png" };
    const result = await generateCombinedProofPdfBytes([
      {
        ...base,
        lineItemLabel: "Banner",
        printSides: "Single-sided",
        useSameArtworkBothSides: false,
        artworkPreviews: [{ label: "Artwork", sourceFileName: "banner.png", preview }],
      },
      {
        ...base,
        lineItemLabel: "Yard Sign",
        printSides: "Double-sided",
        useSameArtworkBothSides: false,
        artworkPreviews: [
          { label: "Front", sourceFileName: "front.png", preview },
          { label: "Back", sourceFileName: "back.png", preview },
        ],
      },
    ]);
    const document = await PDFDocument.load(result.bytes);
    expect(result.renderStatus).toBe("ready");
    expect(document.getPageCount()).toBe(6);
    expect(result.artwork.map(group => [group.side, group.firstPage])).toEqual([["Artwork", 2], ["Front", 4], ["Back", 6]]);
  });
});

describe("proof PDF facts", () => {
  test("identifies print sides and shared Front/Back artwork explicitly", () => {
    const facts = buildProofPdfFacts({
      orderNumber: "SO-300",
      lineItemLabel: "Coroplast",
      displaySizeLabel: "24 x 18 in",
      quantity: 10,
      finishingSummary: [],
      printSides: "Double-sided",
      useSameArtworkBothSides: true,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      label: "Artwork",
      sourceFileName: "customer-art.pdf",
      preview: null,
    });
    expect(facts).toContainEqual({ label: "Print Sides", value: "Double-sided" });
    expect(facts).toContainEqual({ label: "Artwork Sides", value: "Same artwork used on front and back." });
  });

  test("keeps an artwork allocation distinct from the line-item total", () => {
    const facts = buildProofPdfFacts({
      orderNumber: "SO-301",
      lineItemLabel: "Coroplast",
      displaySizeLabel: "24 x 18 in",
      quantity: 2,
      allocatedQuantity: 1,
      finishingSummary: [],
      printSides: "Single-sided",
      useSameArtworkBothSides: false,
      preflightStatus: "ready",
      generatedAt: new Date("2025-01-01T00:00:00.000Z"),
      label: "Artwork",
      sourceFileName: "design-a.pdf",
      preview: null,
    });
    expect(facts).toContainEqual({ label: "Artwork Quantity", value: "1" });
    expect(facts).toContainEqual({ label: "Line-item Total", value: "2" });
  });
});

describe("proof artwork media boundary", () => {
  const previewPanel = { x: 54, y: 258, maxWidth: 276, maxHeight: 366 };

  test("uses the finished-size aspect ratio for a wide 96 by 48 panel", () => {
    const box = resolveProofArtworkMediaBox({ ...previewPanel, finishedWidth: 96, finishedHeight: 48 });
    expect(box.width / box.height).toBeCloseTo(2, 6);
    expect(box.width).toBeCloseTo(previewPanel.maxWidth, 6);
  });

  test("renders square and tall finished media without distortion", () => {
    const square = resolveProofArtworkMediaBox({ ...previewPanel, finishedWidth: 24, finishedHeight: 24 });
    const tall = resolveProofArtworkMediaBox({ ...previewPanel, finishedWidth: 24, finishedHeight: 48 });
    expect(square.width / square.height).toBeCloseTo(1, 6);
    expect(tall.width / tall.height).toBeCloseTo(0.5, 6);
    expect(square.width).toBeLessThanOrEqual(previewPanel.maxWidth);
    expect(tall.height).toBeLessThanOrEqual(previewPanel.maxHeight);
  });

  test("falls back to the preview panel when finished dimensions are unavailable", () => {
    const box = resolveProofArtworkMediaBox({ ...previewPanel, finishedWidth: null, finishedHeight: null });
    expect(box).toEqual({ x: previewPanel.x, y: previewPanel.y, width: previewPanel.maxWidth, height: previewPanel.maxHeight });
  });
});


test.each([false, true])("Print Sides only appears when applicable=%s, never as Unknown", applicable => {
  const facts = buildProofPdfFacts({ orderNumber: "QA", lineItemLabel: "Synthetic vinyl", displaySizeLabel: "2 x 2 in", quantity: 1,
    finishingSummary: [], printSides: "Unknown", printSidesApplicable: applicable, useSameArtworkBothSides: false,
    preflightStatus: "not_run", generatedAt: new Date(), label: "Artwork", sourceFileName: "test.png", preview: null });
  expect(facts.filter(fact => fact.label === "Print Sides")).toEqual(applicable ? [{ label: "Print Sides", value: "Not selected" }] : []);
  expect(facts.some(fact => fact.value === "Unknown")).toBe(false);
});

test("customer PDF notes paginate without clipping or changing source artwork geometry", async () => {
  const result = await generateBasicProofPdfBytes({ orderNumber: "QA", lineItemLabel: "Synthetic vinyl", displaySizeLabel: "2 x 2 in", quantity: 1,
    finishingSummary: [], printSides: "Unknown", printSidesApplicable: false, pdfNotes: "Review contour and placement.\n".repeat(180), useSameArtworkBothSides: false,
    preflightStatus: "not_run", generatedAt: new Date(), artworkPreviews: [{ label: "Artwork", sourceFileName: "test.png", preview: { bytes: ONE_PIXEL_PNG, mimeType: "image/png", fileName: "test.png" } }] });
  const pdf = await PDFDocument.load(result.bytes);
  expect(pdf.getPageCount()).toBeGreaterThan(4); expect(result.renderStatus).toBe("ready");
  expect(result.artwork).toMatchObject([{ side: "Artwork", firstPage: 2, pageCount: 1 }]);
  expect(pdf.getPage(1).getSize()).toEqual({ width: 1, height: 1 });
  expect(pdf.getPages().filter((_, index) => index !== 1).every(page => page.getWidth() === 612 && page.getHeight() === 792)).toBe(true);
});


test("keeps a source PDF's full media box, rotated blank page, and shared side page range", async () => {
  const original = await PDFDocument.create();
  const sign = original.addPage([2592, 576]);
  sign.setCropBox(12, 12, 2568, 552);
  sign.drawText("Outside the crop box", { x: 2, y: 4, size: 6 });
  original.addPage([576, 2592]).setRotation(degrees(90));
  const result = await generateBasicProofPdfBytes({
    orderNumber: "21288", lineItemLabel: "Synthetic sign", displaySizeLabel: "36 x 8 in",
    quantity: 9100, finishingSummary: [], printSides: "Double-sided", useSameArtworkBothSides: true,
    preflightStatus: "ready", generatedAt: new Date(),
    artworkPreviews: [{ label: "Artwork", sourceFileName: "sign.pdf",
      preview: { bytes: Buffer.from(await original.save()), mimeType: "application/pdf", fileName: "sign.pdf" } }],
  });
  const proof = await PDFDocument.load(result.bytes);
  expect(result.renderStatus).toBe("ready");
  expect(result.artwork).toEqual([{ side: "Both", firstPage: 2, pageCount: 2 }]);
  expect(proof.getPages().map(page => [page.getWidth(), page.getHeight(), page.getRotation().angle])).toEqual([
    [612, 792, 0], [2592, 576, 0], [576, 2592, 90],
  ]);
  expect(proof.getPage(1).getCropBox()).toEqual({ x: 0, y: 0, width: 2592, height: 576 });
});
