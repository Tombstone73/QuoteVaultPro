import { describe, expect, test } from "@jest/globals";
import { formulaHelperScope } from "../formulaHelpers";
import {
  calculateRollMediaLayout,
  deriveRollPrintableWidth,
  rollNestingBillableSqft,
  RollMediaLayoutError,
} from "../rollMediaLayout";

const baseRoll = {
  physicalRollWidthIn: 54,
  printableWidthIn: 50,
  edgeWasteInPerSide: 2,
  productionAllowanceXIn: 0.25,
  productionAllowanceYIn: 0.25,
  registrationWasteIn: 4,
  billingWidthIncrementIn: 12,
  billingLengthIncrementIn: 12,
  allowRotation: false,
};

describe("roll media nesting layout", () => {
  test("derives printable width from physical roll width and per-side edge waste", () => {
    expect(deriveRollPrintableWidth({ physicalRollWidthIn: 54, edgeWasteInPerSide: 2 })).toBe(50);
  });

  test("calculates 100 4x4 pieces as 16 billable sqft and 3.875 consumed linear feet", () => {
    const layout = calculateRollMediaLayout({
      ...baseRoll,
      finishedWidthIn: 4,
      finishedHeightIn: 4,
      quantity: 100,
    });

    expect(layout).toEqual(expect.objectContaining({
      orientation: "normal",
      productionWidthIn: 4.25,
      productionLengthIn: 4.25,
      piecesAcross: 11,
      rowsRequired: 10,
      occupiedProductionWidthIn: 46.75,
      billingPanelWidthIn: 48,
      rawBillingLengthIn: 40,
      billingLengthIn: 48,
      billableSqft: 16,
      actualConsumedLengthIn: 46.5,
      actualConsumedLinearFeet: 3.875,
    }));

    expect(layout.billableSqft * 3).toBe(48);
  });

  test("calculates 6 32x32 pieces as 48 billable sqft and 16.458333 consumed linear feet", () => {
    const layout = calculateRollMediaLayout({
      ...baseRoll,
      finishedWidthIn: 32,
      finishedHeightIn: 32,
      quantity: 6,
    });

    expect(layout).toEqual(expect.objectContaining({
      piecesAcross: 1,
      rowsRequired: 6,
      occupiedProductionWidthIn: 32.25,
      unusedPrintableWidthIn: 17.75,
      billingPanelWidthIn: 36,
      rawBillingLengthIn: 192,
      billingLengthIn: 192,
      billableSqft: 48,
      actualConsumedLengthIn: 197.5,
      actualConsumedLinearFeet: 16.458333,
    }));

    expect(layout.billableSqft * 3).toBe(144);
  });

  test.each([
    { quantity: 2, rowsRequired: 1, billingPanelWidthIn: 12 },
    { quantity: 11, rowsRequired: 1, billingPanelWidthIn: 48 },
    { quantity: 12, rowsRequired: 2, billingPanelWidthIn: 48 },
  ])("handles row boundaries for quantity $quantity", ({ quantity, rowsRequired, billingPanelWidthIn }) => {
    const layout = calculateRollMediaLayout({
      ...baseRoll,
      finishedWidthIn: 4,
      finishedHeightIn: 4,
      quantity,
    });

    expect(layout.rowsRequired).toBe(rowsRequired);
    expect(layout.billingPanelWidthIn).toBe(billingPanelWidthIn);
  });

  test.each([
    { quantity: 1, piecesAcross: 5, rowsRequired: 1, billingLengthIn: 12, actualConsumedLengthIn: 10 },
    { quantity: 5, piecesAcross: 5, rowsRequired: 1, billingLengthIn: 12, actualConsumedLengthIn: 10 },
    { quantity: 6, piecesAcross: 5, rowsRequired: 2, billingLengthIn: 24, actualConsumedLengthIn: 20 },
  ])("uses canonical 54-inch roll rows and 12-inch billing increments for quantity $quantity", ({ quantity, piecesAcross, rowsRequired, billingLengthIn, actualConsumedLengthIn }) => {
    const layout = calculateRollMediaLayout({
      physicalRollWidthIn: 54,
      printableWidthIn: 54,
      finishedWidthIn: 10,
      finishedHeightIn: 10,
      quantity,
      billingWidthIncrementIn: 12,
      billingLengthIncrementIn: 12,
    });

    expect(layout.piecesAcross).toBe(piecesAcross);
    expect(layout.rowsRequired).toBe(rowsRequired);
    expect(layout.billingLengthIn).toBe(billingLengthIn);
    expect(layout.actualConsumedLengthIn).toBe(actualConsumedLengthIn);
    expect(layout.actualConsumedLinearFeet).toBeCloseTo(actualConsumedLengthIn / 12, 6);
  });

  test("fails closed when the production width exceeds printable roll width", () => {
    expect(() => calculateRollMediaLayout({
      ...baseRoll,
      finishedWidthIn: 51,
      finishedHeightIn: 4,
      quantity: 1,
    })).toThrow(RollMediaLayoutError);

    try {
      calculateRollMediaLayout({
        ...baseRoll,
        finishedWidthIn: 51,
        finishedHeightIn: 4,
        quantity: 1,
      });
    } catch (error: any) {
      expect(error.code).toBe("PRODUCTION_WIDTH_EXCEEDS_PRINTABLE_WIDTH");
    }
  });

  test("uses an allowed rotated orientation before declaring the roll width impossible", () => {
    const layout = calculateRollMediaLayout({
      ...baseRoll,
      finishedWidthIn: 51,
      finishedHeightIn: 24,
      quantity: 1,
      allowRotation: true,
    });

    expect(layout.orientation).toBe("rotated");
  });

  test("bills the nested roll footprint of a tiled item", () => {
    expect(rollNestingBillableSqft(60, 24, 1, 50, 0, 0, 12, 12)).toBe(20);
  });

  const wideArtwork = { ...baseRoll, printableWidthIn: 48, finishedWidthIn: 56, finishedHeightIn: 95.2,
      quantity: 1, allowRotation: true, tiling: {}, productionAllowanceXIn: 0, productionAllowanceYIn: 0,
      registrationWasteIn: 0, billingWidthIncrementIn: 48, billingLengthIncrementIn: 1 };

  test("defaults to vertical seams with a full-width first panel and bills each printed row", () => {
    const layout = calculateRollMediaLayout(wideArtwork);
    expect(layout).toMatchObject({ orientation: "normal", finishedWidthIn: 56, finishedHeightIn: 95.2,
      actualConsumedLengthIn: 190.4, billingLengthIn: 192, materialBilledLengthIn: 192,
      tiling: { direction: "vertical", panelsPerPiece: 2, quantity: 1, overlapIn: 0.5, finishedPanelWidthsIn: [48, 8],
        printedPanels: [{ widthIn: 48, lengthIn: 95.2 }, { widthIn: 8.5, lengthIn: 95.2 }] } });
  });

  test("honors horizontal seams even if ordinary nesting rotation is disabled", () => {
    const layout = calculateRollMediaLayout({ ...wideArtwork, allowRotation: false,
      tiling: { direction: "horizontal", overlapIn: 0 } });
    expect(layout).toMatchObject({ orientation: "rotated", allowRotation: false, billingLengthIn: 112,
      tiling: { direction: "horizontal", overlapIn: 0,
        printedPanels: [{ widthIn: 48, lengthIn: 56 }, { widthIn: 47.2, lengthIn: 56 }] } });
    const intact = calculateRollMediaLayout({ ...wideArtwork, finishedHeightIn: 40 });
    expect(intact).toMatchObject({ orientation: "rotated", billingLengthIn: 56 });
    expect(intact.tiling).toBeUndefined();
  });

  test("uses full-width panels before the remainder on three-panel jobs", () => {
    const layout = calculateRollMediaLayout({ ...wideArtwork, finishedWidthIn: 100 });
    expect(layout).toMatchObject({ rowsRequired: 3, billingLengthIn: 288, tiling: {
      finishedPanelWidthsIn: [48, 47.5, 4.5],
      printedPanels: [{ widthIn: 48, lengthIn: 95.2 }, { widthIn: 48, lengthIn: 95.2 }, { widthIn: 5, lengthIn: 95.2 }],
    } });
  });

  test("applies configured allowances, overlap, and registration waste without rotating locked work", () => {
    const layout = calculateRollMediaLayout({ ...baseRoll, printableWidthIn: 48, finishedWidthIn: 56, finishedHeightIn: 96,
      quantity: 2, tiling: { overlapIn: 1 }, productionAllowanceXIn: 1, productionAllowanceYIn: 2,
      billingWidthIncrementIn: 48, billingLengthIncrementIn: 12 });
    expect(layout).toMatchObject({ orientation: "normal", productionLengthIn: 98,
      rowsRequired: 3, actualConsumedLengthIn: 298, billingLengthIn: 324,
      tiling: { panelsPerPiece: 2, quantity: 2, overlapIn: 1,
        printedPanels: [{ widthIn: 47, lengthIn: 96 }, { widthIn: 10, lengthIn: 96 }] } });
    expect(layout.tiling!.finishedPanelWidthsIn.reduce((sum, width) => sum + width, 0)).toBeCloseTo(56, 5);
  });

  test("quotes quantities beyond the preview pack limit with the original copy count", () => {
    const layout = calculateRollMediaLayout({ ...baseRoll, printableWidthIn: 48, finishedWidthIn: 56, finishedHeightIn: 96,
      quantity: 550, allowRotation: true, tiling: {}, productionAllowanceXIn: 0, productionAllowanceYIn: 0,
      registrationWasteIn: 0, billingWidthIncrementIn: 48, billingLengthIncrementIn: 1 });
    expect(layout).toMatchObject({ piecesAcross: 5, rowsRequired: 660,
      actualConsumedLengthIn: 660 * 96, tiling: { panelsPerPiece: 2, quantity: 550 } });
  });

  test("reports an explicit tiling prohibition after both intact orientations fail", () => {
    expect(() => calculateRollMediaLayout({ ...baseRoll, printableWidthIn: 48, finishedWidthIn: 56, finishedHeightIn: 96,
      quantity: 1, allowRotation: true, tiling: { allowed: false } })).toThrow("Tiling is disabled for this product.");
  });

  test("formula helper uses the same calculator for billable square footage", () => {
    expect(rollNestingBillableSqft(4, 4, 100, 50, 0.25, 0.25, 12, 12)).toBe(16);
    expect(formulaHelperScope().roll_nesting_billable_sqft(4, 4, 100, 50, 0.25, 0.25, 12, 12)).toBe(16);
  });
});
