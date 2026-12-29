import { optimizeWrapTileRoll } from "../wrapNesting";
import { DEFAULT_ROLL_TILE_OVERLAP_IN } from "../rollPricingConfiguration";

export type RollMediaOrientation = "normal" | "rotated";
export type RollMediaTiling = { allowed?: boolean; overlapIn?: number; direction?: "vertical" | "horizontal" };

export type RollMediaLayoutInput = {
  finishedWidthIn: number;
  finishedHeightIn: number;
  quantity: number;
  physicalRollWidthIn?: number | null;
  printableWidthIn?: number | null;
  edgeWasteInPerSide?: number | null;
  productionAllowanceXIn?: number | null;
  productionAllowanceYIn?: number | null;
  registrationWasteIn?: number | null;
  billingWidthIncrementIn: number;
  billingLengthIncrementIn: number;
  allowRotation?: boolean | string | number | null;
  tiling?: RollMediaTiling;
  materialId?: string | null;
  materialName?: string | null;
};

export type RollMediaLayoutResult = {
  orientation: RollMediaOrientation;
  finishedWidthIn: number;
  finishedHeightIn: number;
  productionWidthIn: number;
  productionLengthIn: number;
  physicalRollWidthIn: number | null;
  printableWidthIn: number;
  edgeWasteInPerSide: number | null;
  piecesAcross: number;
  rowsRequired: number;
  occupiedProductionWidthIn: number;
  unusedPrintableWidthIn: number;
  rawBillingLengthIn: number;
  billingPanelWidthIn: number;
  billingLengthIn: number;
  billableSqft: number;
  registrationWasteIn: number;
  actualConsumedLengthIn: number;
  actualConsumedLinearFeet: number;
  materialBilledLengthIn: number;
  allowRotation: boolean;
  materialId: string | null;
  materialName: string | null;
  tiling?: {
    panelsPerPiece: number;
    quantity: number;
    overlapIn: number;
    direction: NonNullable<RollMediaTiling["direction"]>;
    finishedPanelWidthsIn: number[];
    printedPanels: { widthIn: number; lengthIn: number }[];
  };
};

export type RollMediaLayoutFailureCode =
  | "INVALID_QUANTITY"
  | "INVALID_DIMENSIONS"
  | "PRINTABLE_WIDTH_MISSING"
  | "INVALID_BILLING_INCREMENT"
  | "NO_USABLE_PRINTABLE_WIDTH"
  | "ROLL_TILING_PROHIBITED"
  | "ROLL_TILING_INVALID"
  | "PRODUCTION_WIDTH_EXCEEDS_PRINTABLE_WIDTH";

export class RollMediaLayoutError extends Error {
  code: RollMediaLayoutFailureCode;

  constructor(code: RollMediaLayoutFailureCode, message: string) {
    super(message);
    this.name = "RollMediaLayoutError";
    this.code = code;
  }
}

const finitePositive = (value: unknown): number | null => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const finiteNonNegative = (value: unknown, fallback = 0): number => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const round6 = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 1_000_000) / 1_000_000 : value;

const billLength = (length: number, increment: number): number =>
  Math.ceil(length / increment - 1e-9) * increment;

const parseRollLayoutBoolean = (value: unknown): boolean | null => {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "n", "off"].includes(normalized)) return false;
  }
  return null;
};

export function deriveRollPrintableWidth(input: {
  physicalRollWidthIn?: number | string | null;
  edgeWasteInPerSide?: number | string | null;
  printableWidthIn?: number | string | null;
}): number | null {
  const explicitPrintable = finitePositive(input.printableWidthIn);
  if (explicitPrintable) return explicitPrintable;

  const physicalWidth = finitePositive(input.physicalRollWidthIn);
  if (!physicalWidth) return null;
  const edgeWaste = finiteNonNegative(input.edgeWasteInPerSide, 0);
  const printable = physicalWidth - edgeWaste * 2;
  return Number.isFinite(printable) && printable > 0 ? printable : null;
}

function calculateOrientation(input: RollMediaLayoutInput, orientation: RollMediaOrientation): RollMediaLayoutResult {
  const quantity = Math.ceil(Number(input.quantity));
  if (!Number.isFinite(quantity) || quantity <= 0) {
    throw new RollMediaLayoutError("INVALID_QUANTITY", "Roll nesting quantity must be greater than zero.");
  }

  const finishedWidth = finitePositive(input.finishedWidthIn);
  const finishedHeight = finitePositive(input.finishedHeightIn);
  if (!finishedWidth || !finishedHeight) {
    throw new RollMediaLayoutError("INVALID_DIMENSIONS", "Roll nesting requires positive finished width and height.");
  }

  const billingWidthIncrement = finitePositive(input.billingWidthIncrementIn);
  const billingLengthIncrement = finitePositive(input.billingLengthIncrementIn);
  if (!billingWidthIncrement || !billingLengthIncrement) {
    throw new RollMediaLayoutError("INVALID_BILLING_INCREMENT", "Roll nesting billing increments must be greater than zero.");
  }

  const physicalRollWidth = finitePositive(input.physicalRollWidthIn);
  const edgeWaste = input.edgeWasteInPerSide == null ? null : finiteNonNegative(input.edgeWasteInPerSide, 0);
  const printableWidth = deriveRollPrintableWidth({
    physicalRollWidthIn: physicalRollWidth,
    edgeWasteInPerSide: edgeWaste,
    printableWidthIn: input.printableWidthIn,
  });
  if (!printableWidth) {
    throw new RollMediaLayoutError("PRINTABLE_WIDTH_MISSING", "Roll nesting requires a positive printable width.");
  }

  const productionAllowanceX = finiteNonNegative(input.productionAllowanceXIn, 0);
  const productionAllowanceY = finiteNonNegative(input.productionAllowanceYIn, 0);
  const registrationWaste = finiteNonNegative(input.registrationWasteIn, 0);
  const widthForOrientation = orientation === "rotated" ? finishedHeight : finishedWidth;
  const lengthForOrientation = orientation === "rotated" ? finishedWidth : finishedHeight;
  const productionWidth = widthForOrientation + productionAllowanceX;
  const productionLength = lengthForOrientation + productionAllowanceY;
  if (productionWidth <= 0 || productionLength <= 0) {
    throw new RollMediaLayoutError("INVALID_DIMENSIONS", "Roll nesting production dimensions must be greater than zero.");
  }

  if (printableWidth <= 0) {
    throw new RollMediaLayoutError("NO_USABLE_PRINTABLE_WIDTH", "Roll material geometry leaves no usable printable width.");
  }
  if (productionWidth > printableWidth) {
    throw new RollMediaLayoutError(
      "PRODUCTION_WIDTH_EXCEEDS_PRINTABLE_WIDTH",
      `Roll nesting production width ${productionWidth} exceeds printable width ${printableWidth}.`,
    );
  }

  const piecesAcross = Math.floor(printableWidth / productionWidth);
  if (piecesAcross <= 0) {
    throw new RollMediaLayoutError("PRODUCTION_WIDTH_EXCEEDS_PRINTABLE_WIDTH", "Roll nesting produced zero pieces across.");
  }

  const rowsRequired = Math.ceil(quantity / piecesAcross);
  const piecesInFirstRow = Math.min(quantity, piecesAcross);
  const occupiedProductionWidthIn = piecesInFirstRow * productionWidth;
  const rawBillingLengthIn = rowsRequired * lengthForOrientation;
  const billingPanelWidthIn = Math.ceil(occupiedProductionWidthIn / billingWidthIncrement) * billingWidthIncrement;
  const billingLengthIn = Math.ceil(rawBillingLengthIn / billingLengthIncrement) * billingLengthIncrement;
  const actualConsumedLengthIn = rowsRequired * productionLength + registrationWaste;

  return {
    orientation,
    finishedWidthIn: finishedWidth,
    finishedHeightIn: finishedHeight,
    productionWidthIn: round6(productionWidth),
    productionLengthIn: round6(productionLength),
    physicalRollWidthIn: physicalRollWidth,
    printableWidthIn: round6(printableWidth),
    edgeWasteInPerSide: edgeWaste,
    piecesAcross,
    rowsRequired,
    occupiedProductionWidthIn: round6(occupiedProductionWidthIn),
    unusedPrintableWidthIn: round6(printableWidth - occupiedProductionWidthIn),
    rawBillingLengthIn: round6(rawBillingLengthIn),
    billingPanelWidthIn: round6(billingPanelWidthIn),
    billingLengthIn: round6(billingLengthIn),
    billableSqft: round6((billingPanelWidthIn * billingLengthIn) / 144),
    registrationWasteIn: round6(registrationWaste),
    actualConsumedLengthIn: round6(actualConsumedLengthIn),
    actualConsumedLinearFeet: round6(actualConsumedLengthIn / 12),
    materialBilledLengthIn: round6(Math.max(billingLengthIn, billLength(actualConsumedLengthIn, billingLengthIncrement))),
    allowRotation: parseRollLayoutBoolean(input.allowRotation) ?? false,
    materialId: typeof input.materialId === "string" && input.materialId.trim() ? input.materialId.trim() : null,
    materialName: typeof input.materialName === "string" && input.materialName.trim() ? input.materialName.trim() : null,
  };
}

export function calculateRollMediaLayout(input: RollMediaLayoutInput): RollMediaLayoutResult {
  let normal: RollMediaLayoutResult | null = null;
  let normalError: unknown = null;
  try {
    normal = calculateOrientation(input, "normal");
  } catch (error) {
    normalError = error;
  }
  if (!(parseRollLayoutBoolean(input.allowRotation) ?? false)) {
    if (normal) return normal;
    return calculateTiledRoll(input, normalError);
  }

  let rotated: RollMediaLayoutResult | null = null;
  try {
    rotated = calculateOrientation(input, "rotated");
  } catch {
    rotated = null;
  }

  if (!normal) {
    if (rotated) return rotated;
    return calculateTiledRoll(input, normalError);
  }
  if (!rotated) return normal;
  if (rotated.actualConsumedLengthIn < normal.actualConsumedLengthIn) return rotated;
  if (rotated.actualConsumedLengthIn > normal.actualConsumedLengthIn) return normal;
  if (rotated.billableSqft < normal.billableSqft) return rotated;
  return normal;
}

function calculateTiledRoll(input: RollMediaLayoutInput, intactError: unknown): RollMediaLayoutResult {
  if (!input.tiling || !(intactError instanceof RollMediaLayoutError)
    || intactError.code !== "PRODUCTION_WIDTH_EXCEEDS_PRINTABLE_WIDTH") throw intactError;

  const printableWidthIn = deriveRollPrintableWidth(input)!;
  if (input.tiling.allowed === false) {
    throw new RollMediaLayoutError("ROLL_TILING_PROHIBITED", `The finished size requires panels on this ${printableWidthIn}-inch printable roll. Tiling is disabled for this product.`);
  }
  const productionAllowanceXIn = finiteNonNegative(input.productionAllowanceXIn);
  const productionAllowanceYIn = finiteNonNegative(input.productionAllowanceYIn);
  const overlapIn = input.tiling.overlapIn ?? DEFAULT_ROLL_TILE_OVERLAP_IN;
  const direction = input.tiling.direction ?? "vertical";
  if (!Number.isFinite(overlapIn) || overlapIn < 0 || overlapIn >= printableWidthIn - productionAllowanceXIn) {
    throw new RollMediaLayoutError("ROLL_TILING_INVALID", "The seam overlap must be nonnegative and leave printable width after the width allowance.");
  }
  const quantity = Math.ceil(input.quantity);
  const allowRotation = parseRollLayoutBoolean(input.allowRotation) ?? false;
  const tiled = optimizeWrapTileRoll({
    id: "roll-pricing", label: "Roll artwork", number: 1, widthIn: input.finishedWidthIn, heightIn: input.finishedHeightIn,
    quantity, film: null, laminate: null, rotationLocked: false,
  }, { printableWidthIn, overlapIn, productionAllowanceXIn, productionAllowanceYIn, direction });
  if (!tiled) throw new RollMediaLayoutError("ROLL_TILING_INVALID", `The finished size cannot be tiled ${direction}ly on this ${printableWidthIn}-inch printable roll. Check the seam direction, width, allowances, and overlap.`);

  const registrationWasteIn = finiteNonNegative(input.registrationWasteIn);
  const actualConsumedLengthIn = tiled.occupiedLengthIn + registrationWasteIn;
  const increment = input.billingLengthIncrementIn;
  // Tiles sharing a printed row consume the same footage. Registration waste occurs once per run.
  const billingLengthIn = (tiled.rows - 1) * billLength(tiled.tileLengthIn, increment)
    + billLength(tiled.tileLengthIn + registrationWasteIn, increment);
  const billingPanelWidthIn = Math.ceil((tiled.occupiedWidthIn - 1e-7) / input.billingWidthIncrementIn) * input.billingWidthIncrementIn;
  return {
    orientation: tiled.rotated ? "rotated" : "normal",
    finishedWidthIn: input.finishedWidthIn,
    finishedHeightIn: input.finishedHeightIn,
    productionWidthIn: round6(tiled.maxTileWidthIn),
    productionLengthIn: round6(tiled.tileLengthIn),
    physicalRollWidthIn: finitePositive(input.physicalRollWidthIn),
    printableWidthIn: round6(printableWidthIn),
    edgeWasteInPerSide: input.edgeWasteInPerSide == null ? null : finiteNonNegative(input.edgeWasteInPerSide),
    piecesAcross: tiled.piecesAcross,
    rowsRequired: tiled.rows,
    occupiedProductionWidthIn: round6(tiled.occupiedWidthIn),
    unusedPrintableWidthIn: round6(printableWidthIn - tiled.occupiedWidthIn),
    rawBillingLengthIn: round6(actualConsumedLengthIn),
    billingPanelWidthIn: round6(billingPanelWidthIn),
    billingLengthIn: round6(billingLengthIn),
    billableSqft: round6(billingPanelWidthIn * billingLengthIn / 144),
    registrationWasteIn: round6(registrationWasteIn),
    actualConsumedLengthIn: round6(actualConsumedLengthIn),
    actualConsumedLinearFeet: round6(actualConsumedLengthIn / 12),
    materialBilledLengthIn: round6(billingLengthIn),
    allowRotation,
    materialId: input.materialId?.trim() || null,
    materialName: input.materialName?.trim() || null,
    tiling: {
      panelsPerPiece: tiled.tiles.length,
      quantity,
      overlapIn,
      direction,
      finishedPanelWidthsIn: tiled.tiles.map(tile => round6(tile.finishedWidthIn)),
      printedPanels: tiled.tiles.map(tile => ({ widthIn: round6(tile.w), lengthIn: round6(tile.h) })),
    },
  };
}

export function rollNestingBillableSqft(
  finishedWidthIn: number,
  finishedHeightIn: number,
  quantity: number,
  printableWidthIn: number,
  productionAllowanceXIn: number,
  productionAllowanceYIn: number,
  billingWidthIncrementIn: number,
  billingLengthIncrementIn: number,
  allowRotation?: boolean | string | number | null,
  tiling: RollMediaTiling = {},
  registrationWasteIn = 0,
): number {
  return calculateRollMediaLayout({
    finishedWidthIn,
    finishedHeightIn,
    quantity,
    printableWidthIn,
    productionAllowanceXIn,
    productionAllowanceYIn,
    registrationWasteIn,
    billingWidthIncrementIn,
    billingLengthIncrementIn,
    allowRotation,
    tiling,
  }).billableSqft;
}
