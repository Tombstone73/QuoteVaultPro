import { z } from "zod";

const dimension = z.number().positive().max(12000);
const allowance = z.number().nonnegative().max(12000);
export const wrapAssumptionsSchema = z.object({
  physicalWidthIn: dimension.nullable().optional(),
  usableWidthIn: dimension.nullable().optional(),
  spacingIn: allowance.nullable().optional(),
  allowRotation: z.boolean().optional(),
  maxPanelLengthIn: dimension.nullable().optional(),
  leadIn: allowance.nullable().optional(),
  trailIn: allowance.nullable().optional(),
  billingIncrementIn: dimension.nullable().optional(),
  billingScope: z.enum(["run", "panel"]).nullable().optional(),
}).strict().superRefine((input, ctx) => {
  if (input.physicalWidthIn != null && input.usableWidthIn != null && input.usableWidthIn > input.physicalWidthIn) {
    ctx.addIssue({ code: "custom", path: ["usableWidthIn"], message: "Usable width cannot exceed physical width." });
  }
});
export type WrapAssumptions = z.infer<typeof wrapAssumptionsSchema>;
const MAX_TILES_PER_COPY = 200;
const MAX_PRINT_PIECES = 400;
const wrapTilePlanSchema = z.object({
  lineId: z.string().uuid(),
  overlapIn: allowance,
  rotated: z.boolean(),
  // The final tile takes the remainder of the finished graphic.
  finishedWidthsIn: z.array(dimension).min(1).max(MAX_TILES_PER_COPY - 1),
}).strict();
export type WrapTilePlan = z.infer<typeof wrapTilePlanSchema>;
const wrapRotationOverride = z.enum(["allow", "keep"]);
export type WrapRotationOverride = z.infer<typeof wrapRotationOverride>;
export const wrapPreviewPath = "/api/wrap-nesting/preview";
export const wrapPreviewInput = z.object({
  kind: z.enum(["quote", "order"]),
  recordId: z.string().uuid(),
  lineIds: z.array(z.string().uuid()).min(1).max(100).optional(),
  assumptions: wrapAssumptionsSchema.optional(),
  tilePlans: z.array(wrapTilePlanSchema).max(100).optional(),
  rotationOverrides: z.array(z.object({ lineId: z.string().uuid(), rotation: wrapRotationOverride }).strict()).max(100).optional(),
}).strict();
export type WrapPreviewInput = z.infer<typeof wrapPreviewInput>;

export type WrapLine = {
  id: string;
  label: string;
  number: number;
  widthIn: number;
  heightIn: number;
  quantity: number;
  film: { id: string; label: string } | null;
  laminate: { id: string; label: string } | "none" | null;
  rotationLocked: boolean;
  rotationLock?: "explicit" | "unverified";
  rotationOverride?: WrapRotationOverride;
};

type PlacementSize = { w: number; h: number; rotated: boolean };
type TilePiece = PlacementSize & { index: number; count: number };
type Piece = { line: WrapLine; copy: number; tile?: TilePiece };
type Rect = { x: number; y: number; w: number; h: number };
export type WrapPlacement = Rect & {
  lineId: string; number: number; copy: number; rotated: boolean; tile?: { index: number; count: number };
};
type Panel = { free: Rect[]; placements: WrapPlacement[]; occupiedIn: number };
const EPS = 1e-7;
export const MAX_WRAP_COPIES = 200;

export function wrapPieceLabel(piece: Pick<WrapPlacement, "number" | "copy" | "tile">) {
  return piece.number + "." + piece.copy + (piece.tile ? " T" + piece.tile.index + "/" + piece.tile.count : "");
}

export function wrapLineAllowsRotation(line: WrapLine, allowDefault = false) {
  if (line.rotationOverride != null) return line.rotationOverride === "allow";
  return allowDefault && !line.rotationLocked;
}

function lineOrientations(line: WrapLine, allow: boolean) {
  const { widthIn: w, heightIn: h } = line;
  const options = [{ w, h, rotated: false }];
  if (wrapLineAllowsRotation(line, allow) && w !== h) options.push({ w: h, h: w, rotated: true });
  return options;
}

function orientations(piece: Piece, allow: boolean): PlacementSize[] {
  return piece.tile ? [{ w: piece.tile.w, h: piece.tile.h, rotated: piece.tile.rotated }] : lineOrientations(piece.line, allow);
}

function panelArtworkLimit(assumptions: WrapAssumptions) {
  return assumptions.maxPanelLengthIn == null ? Infinity
    : assumptions.maxPanelLengthIn - (assumptions.leadIn ?? 0) - (assumptions.trailIn ?? 0);
}

type SizedAssumptions = WrapAssumptions & { usableWidthIn: number };

export function wrapLineFit(line: WrapLine, assumptions: SizedAssumptions) {
  const limit = panelArtworkLimit(assumptions);
  const width = assumptions.usableWidthIn;
  const lengthFits = lineOrientations(line, assumptions.allowRotation ?? false).filter(size => size.h <= limit + EPS);
  if (lengthFits.some(size => size.w <= width + EPS)) return { kind: "intact" } as const;
  if (!lengthFits.length) return { kind: "length" } as const;
  return { kind: "tile", orientations: lengthFits } as const;
}

export function wrapTileGeometry(line: WrapLine, assumptions: SizedAssumptions, plan: WrapTilePlan) {
  const fit = wrapLineFit(line, assumptions);
  if (fit.kind === "length") return { error: "This graphic exceeds the maximum panel length after allowances in every allowed orientation." };
  if (fit.kind === "intact") return { error: "This graphic fits without tiling under the current assumptions." };

  const size = fit.orientations.find(option => option.rotated === plan.rotated);
  if (!size) return { error: "This tile orientation is unavailable under the current assumptions." };
  const { overlapIn, finishedWidthsIn } = plan;
  if (overlapIn >= assumptions.usableWidthIn - EPS) {
    return { error: "Seam overlap must be less than the usable width." };
  }
  const remainder = size.w - sum(finishedWidthsIn);
  if (finishedWidthsIn.some(width => width <= EPS) || remainder <= EPS) {
    return { error: "Each finished tile width must be positive, including the last tile." };
  }
  // The last tile has no extra image beyond the outer edge. The preceding
  // tile's overlap must fit inside the remaining artwork.
  if (remainder + EPS < overlapIn) return { error: "The last tile must be at least as wide as the seam overlap." };

  const widths = [...finishedWidthsIn, remainder];
  const tiles = widths.map((finishedWidthIn, i) => ({
    index: i + 1, count: widths.length, finishedWidthIn,
    w: finishedWidthIn + (i < widths.length - 1 ? overlapIn : 0),
    h: size.h, rotated: size.rotated,
  }));
  const oversized = tiles.find(tile => tile.w > assumptions.usableWidthIn + EPS);
  if (oversized) {
    return { error: "Tile " + oversized.index + " exceeds the usable width including overlap (" +
      Number(oversized.w.toFixed(9)) + " in printed; " + assumptions.usableWidthIn + " in usable)." };
  }
  return { tiles };
}

export function suggestWrapTilePlan(line: WrapLine, assumptions: SizedAssumptions, overlapIn: number): WrapTilePlan | undefined {
  const fit = wrapLineFit(line, assumptions);
  const step = assumptions.usableWidthIn - overlapIn;
  if (fit.kind !== "tile" || overlapIn < 0 || step <= EPS) return;
  const [choice] = fit.orientations.map(size => ({
    size, count: 1 + Math.ceil((size.w - assumptions.usableWidthIn - EPS) / step),
  })).sort((a, b) => a.count - b.count);
  if (choice.count > MAX_TILES_PER_COPY) return;

  // Equal printed widths are a starting point. Staff can move any seam.
  const width = (choice.size.w - overlapIn) / choice.count;
  const plan = { lineId: line.id, rotated: choice.size.rotated, overlapIn,
    finishedWidthsIn: Array<number>(choice.count - 1).fill(Number(width.toFixed(6))) };
  if (wrapTileGeometry(line, assumptions, plan).tiles) return plan;
  return { ...plan, finishedWidthsIn: plan.finishedWidthsIn.map(() => width) };
}

export class WrapTilePlanError extends Error {}

// MaxRects split and containment pruning adapted from PrintersHero Prepress src/core/optimize.ts.
function splitFreeRects(free: Rect[], used: Rect) {
  const split: Rect[] = [];
  for (const r of free) {
    const right = used.x + used.w, bottom = used.y + used.h;
    if (right <= r.x + EPS || used.x >= r.x + r.w - EPS || bottom <= r.y + EPS || used.y >= r.y + r.h - EPS) {
      split.push(r);
      continue;
    }
    if (used.x > r.x + EPS) split.push({ ...r, w: used.x - r.x });
    if (used.y > r.y + EPS) split.push({ ...r, h: used.y - r.y });
    if (right < r.x + r.w - EPS) split.push({ ...r, x: right, w: r.x + r.w - right });
    if (bottom < r.y + r.h - EPS) split.push({ ...r, y: bottom, h: r.y + r.h - bottom });
  }
  return split.filter((r, i) => !split.some((other, j) => j !== i &&
    r.x >= other.x - EPS && r.y >= other.y - EPS && r.x + r.w <= other.x + other.w + EPS &&
    r.y + r.h <= other.y + other.h + EPS && (other.w * other.h > r.w * r.h + EPS || j < i)));
}

function lexLess(a: number[], b: number[]) {
  const index = a.findIndex((value, i) => Math.abs(value - b[i]) > EPS);
  return index !== -1 && a[index] < b[index];
}

function pack(pieces: Piece[], width: number, length: number, gap: number, allow: boolean, variant: number) {
  const panels: Panel[] = [];
  for (const piece of pieces) {
    const create = { free: [{ x: 0, y: 0, w: width + gap, h: length + gap }], placements: [], occupiedIn: 0 };
    let best: { panel: Panel; placement: WrapPlacement; score: number[] } | undefined;
    for (let index = 0; index <= panels.length; index++) {
      const panel = panels[index] ?? create;
      for (const free of panel.free) for (const size of orientations(piece, allow)) {
        if (size.w + gap > free.w + EPS || size.h + gap > free.h + EPS) continue;
        const end = free.y + size.h;
        const increase = Math.max(0, end - panel.occupiedIn);
        const xWaste = free.w - size.w - gap, yWaste = free.h - size.h - gap;
        const priority = [
          [index, end, free.x],
          [index, Math.min(xWaste, yWaste), Math.max(xWaste, yWaste)],
          [index, free.w * free.h - (size.w + gap) * (size.h + gap), end],
          [Number(panel === create), increase, end],
          [increase, Number(panel === create), end],
        ][variant];
        const score = [...priority, free.y, free.x, Number(size.rotated)];
        if (!best || lexLess(score, best.score)) {
          best = { panel, score, placement: { ...size, x: free.x, y: free.y, lineId: piece.line.id, number: piece.line.number, copy: piece.copy,
            ...(piece.tile ? { tile: { index: piece.tile.index, count: piece.tile.count } } : {}),
          } };
        }
      }
    }
    // The fit preflight below ensures an empty panel always has a legal orientation.
    if (!best) throw new Error("A preflighted piece did not fit an empty panel.");
    const { panel, placement } = best;
    if (panel === create) panels.push(panel);
    panel.placements.push(placement);
    panel.occupiedIn = Math.max(panel.occupiedIn, placement.y + placement.h);
    panel.free = splitFreeRects(panel.free, { ...placement, w: placement.w + gap, h: placement.h + gap });
  }
  return panels;
}

function sum(values: number[]) {
  return values.reduce((total, value) => total + value, 0);
}

function bestPack(pieces: Piece[], width: number, maxLength: number, gap: number, allow: boolean, allowanceIn: number) {
  const widthOf = (p: Piece) => p.tile?.w ?? p.line.widthIn;
  const heightOf = (p: Piece) => p.tile?.h ?? p.line.heightIn;
  const areaOf = (p: Piece) => widthOf(p) * heightOf(p);
  const metrics = [
    areaOf,
    (p: Piece) => Math.max(widthOf(p), heightOf(p)),
    (p: Piece) => Math.min(widthOf(p), heightOf(p)),
    heightOf,
    widthOf,
  ];
  const orders = metrics.map(metric => [...pieces].sort((a, b) => metric(b) - metric(a)));
  // Deterministic alternate orders reduce wasted length on mixed-size work.
  // Bound the work on large previews.
  let state = 0x423fd21;
  for (let i = 0; i < (pieces.length <= 35 ? 72 : pieces.length <= 80 ? 12 : 0); i++) {
    const order = [...orders[i % metrics.length]];
    for (let j = order.length - 1; j > 0; j--) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      const k = state % (j + 1);
      [order[j], order[k]] = [order[k], order[j]];
    }
    orders.push(order);
  }
  let best: { panels: Panel[]; score: number[]; order: Piece[]; cap: number; variant: number } | undefined;
  const longest = Math.max(0, ...pieces.map(piece => Math.min(...orientations(piece, allow).filter(o => o.w <= width + EPS && o.h <= maxLength + EPS).map(o => o.h))));
  const caps = [maxLength];
  if (pieces.length >= 7 && pieces.length <= 35) {
    const estimated = sum(pieces.map(areaOf)) / (2 * width);
    for (let cap = Math.ceil(Math.max(longest, estimated)); cap < Math.min(maxLength, estimated * 1.8); cap += 3) caps.push(cap);
  }
  function tryOrder(order: Piece[], cap: number, variant: number) {
    const panels = pack(order, width, cap, gap, allow, variant);
    const occupied = sum(panels.map(panel => panel.occupiedIn));
    const score = [occupied + allowanceIn * panels.length, panels.length, occupied];
    const candidate = { panels, score, order, cap, variant };
    if (!best || lexLess(score, best.score)) best = candidate;
    return candidate;
  }
  for (let index = 0; index < orders.length; index++) for (let variant = 0; variant < 5; variant++) {
    tryOrder(orders[index], index < metrics.length || variant < 2 ? maxLength : caps[(index * 3 + variant) % caps.length], variant);
  }
  if (pieces.length >= 7 && pieces.length <= 35) {
    const random = (limit: number) => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return Math.floor(state / 4294967296 * limit);
    };
    // Refine the best seed through bounded local changes to its placement order.
    let seed = best!;
    for (let i = 0; i < 720; i++) {
      if (i % 48 === 0) seed = best!;
      const order = [...seed.order];
      const a = random(order.length), b = random(order.length);
      if (a === b) continue;
      if (i % 2) [order[a], order[b]] = [order[b], order[a]];
      else order.splice(b, 0, order.splice(a, 1)[0]);
      const candidate = tryOrder(order, i % 5 === 0 ? caps[random(caps.length)] : seed.cap,
        i % 7 === 0 ? random(5) : seed.variant);
      if (candidate.score[0] <= seed.score[0] + (i % 48 < 18 ? 2 : EPS)) seed = candidate;
    }
  }
  return best!.panels;
}

/** Compare bounded seam layouts using the same packer as the staff Wrap Nesting preview. */
export function optimizeWrapTileRoll(line: WrapLine, input: {
  printableWidthIn: number;
  overlapIn: number;
  productionAllowanceXIn: number;
  productionAllowanceYIn: number;
  allowRotation: boolean;
}) {
  const usableWidthIn = input.printableWidthIn - input.productionAllowanceXIn;
  const assumptions = { usableWidthIn, allowRotation: input.allowRotation };
  const fit = wrapLineFit(line, assumptions);
  const step = usableWidthIn - input.overlapIn;
  if (fit.kind !== "tile" || step <= EPS) return null;

  type Candidate = {
    plan: WrapTilePlan;
    tileCount: number;
    tileLengthIn: number;
    maxTileWidthIn: number;
    rows: number;
    piecesAcross: number;
    occupiedWidthIn: number;
    occupiedLengthIn: number;
  };
  let best: Candidate | null = null;
  for (const size of fit.orientations) {
    const minimum = 1 + Math.ceil((size.w - usableWidthIn - EPS) / step);
    for (const count of [minimum, minimum + 1]) {
      if (count > MAX_TILES_PER_COPY) continue;
      // A second seam arrangement can let more tiles share each row for multi-copy jobs.
      const width = (size.w - input.overlapIn) / count;
      const plan = { lineId: line.id, rotated: size.rotated, overlapIn: input.overlapIn,
        finishedWidthsIn: Array<number>(count - 1).fill(width) };
      const { tiles } = wrapTileGeometry(line, assumptions, plan);
      if (!tiles) continue;
      const productionTiles = tiles.map(tile => ({ ...tile,
        w: tile.w + input.productionAllowanceXIn, h: tile.h + input.productionAllowanceYIn }));
      const tileLengthIn = productionTiles[0].h;
      // Reuse one packing run for repeated batches above the interactive preview limits.
      const batchSize = Math.min(line.quantity, MAX_WRAP_COPIES, Math.floor(MAX_PRINT_PIECES / count));
      const packCopies = (copies: number) => bestPack(
        Array.from({ length: copies }, (_, copy) => productionTiles.map(tile => ({ line, copy: copy + 1, tile }))).flat(),
        input.printableWidthIn, copies * count * tileLengthIn, 0, false, 0,
      );
      const batches = Math.floor(line.quantity / batchSize);
      const remainder = line.quantity % batchSize;
      const fullPanels = packCopies(batchSize);
      const partialPanels = remainder ? packCopies(remainder) : [];
      const occupiedLengthIn = sum(fullPanels.map(panel => panel.occupiedIn)) * batches
        + sum(partialPanels.map(panel => panel.occupiedIn));
      const rowCounts = [...fullPanels, ...partialPanels].flatMap(panel => {
        const rows = new Map<number, number>();
        for (const tile of panel.placements) {
          const row = Math.round(tile.y / tileLengthIn);
          rows.set(row, (rows.get(row) ?? 0) + 1);
        }
        return Array.from(rows.values());
      });
      const candidate: Candidate = {
        plan, tileCount: count, tileLengthIn, occupiedLengthIn,
        rows: Math.round(occupiedLengthIn / tileLengthIn),
        piecesAcross: Math.max(...rowCounts),
        maxTileWidthIn: Math.max(...productionTiles.map(tile => tile.w)),
        occupiedWidthIn: Math.max(...[...fullPanels, ...partialPanels].flatMap(panel => panel.placements.map(tile => tile.x + tile.w))),
      };
      if (!best || lexLess([candidate.occupiedLengthIn, count], [best.occupiedLengthIn, best.tileCount])) best = candidate;
    }
  }
  return best;
}

export function calculateWrapNest(lines: WrapLine[], assumptions: SizedAssumptions, tilePlans: WrapTilePlan[] = []) {
  const requestedCopies = sum(lines.map(line => line.quantity));
  if (requestedCopies > MAX_WRAP_COPIES) throw new Error("Select at most " + MAX_WRAP_COPIES + " copies per preview.");
  const gap = assumptions.spacingIn ?? 0;
  const allow = assumptions.allowRotation ?? false;
  const allowanceKnown = assumptions.leadIn != null && assumptions.trailIn != null;
  const allowanceIn = (assumptions.leadIn ?? 0) + (assumptions.trailIn ?? 0);
  const tilesByLine = new Map<string, TilePiece[]>();
  for (const plan of tilePlans) {
    const line = lines.find(candidate => candidate.id === plan.lineId);
    if (!line || tilesByLine.has(plan.lineId)) throw new WrapTilePlanError("Supply one tile plan per selected line.");
    const geometry = wrapTileGeometry(line, assumptions, plan);
    if (!geometry.tiles) throw new WrapTilePlanError("Line " + line.number + ". " + geometry.error);
    tilesByLine.set(line.id, geometry.tiles);
  }
  if (sum(lines.map(line => line.quantity * (tilesByLine.get(line.id)?.length ?? 1))) > MAX_PRINT_PIECES) {
    throw new WrapTilePlanError("Select fewer lines or tiles. A preview supports at most " + MAX_PRINT_PIECES + " printed pieces.");
  }
  const groups = new Map<string, WrapLine[]>();
  for (const line of lines) {
    // Only a verified material combination permits sharing an otherwise separate roll.
    const key = line.film && line.laminate
      ? JSON.stringify([line.film.id, line.laminate === "none" ? null : line.laminate.id])
      : line.id;
    const group = groups.get(key) ?? [];
    group.push(line);
    groups.set(key, group);
  }
  const runs = Array.from(groups.values(), runLines => {
    const unplaced: { lineId: string; number: number; copy: number; reason: "width" | "length" }[] = [];
    const eligible: Piece[] = [];
    for (const line of runLines) {
      const fit = wrapLineFit(line, assumptions);
      const tiles = tilesByLine.get(line.id);
      for (let copy = 1; copy <= line.quantity; copy++) {
        if (tiles) {
          // The entire plan passed preflight. Every tile fits an empty panel.
          for (const tile of tiles) eligible.push({ line, copy, tile });
        } else if (fit.kind === "intact") {
          eligible.push({ line, copy });
        } else {
          unplaced.push({ lineId: line.id, number: line.number, copy, reason: fit.kind === "length" ? "length" : "width" });
        }
      }
    }
    const width = assumptions.usableWidthIn;
    const cap = assumptions.maxPanelLengthIn == null
      ? sum(eligible.map(piece => Math.max(...orientations(piece, allow).map(size => Math.max(size.w, size.h))) + gap))
      : panelArtworkLimit(assumptions);
    const panels = bestPack(eligible, width, cap, gap, allow, allowanceIn).map(({ occupiedIn, placements }) => ({
      occupiedIn, placements, knownAllowanceIn: allowanceIn, productionIn: allowanceKnown ? occupiedIn + allowanceIn : null,
    }));
    const occupiedIn = sum(panels.map(panel => panel.occupiedIn));
    const knownAllowanceIn = panels.length * allowanceIn;
    const productionIn = allowanceKnown && !unplaced.length ? occupiedIn + knownAllowanceIn : null;
    const increment = assumptions.billingIncrementIn;
    const rounded = (length: number) => Math.ceil(Math.max(0, length - EPS) / increment!) * increment!;
    const billableIn = productionIn == null || !increment || !assumptions.billingScope ? null
      : assumptions.billingScope === "run" ? rounded(productionIn)
      : sum(panels.map(panel => rounded(panel.productionIn!)));
    return { lineIds: runLines.map(line => line.id), film: runLines[0].film, laminate: runLines[0].laminate,
      panels, occupiedIn, unplaced, knownAllowanceIn, productionIn, billableIn };
  });
  const finishedAreaSqFt = sum(lines.map(line => line.quantity * line.widthIn * line.heightIn / 144));
  const placedCopies = requestedCopies - sum(runs.map(run => run.unplaced.length));
  const placedTiles = sum(runs.flatMap(run => run.panels.map(panel => panel.placements.filter(piece => piece.tile).length)));
  return { runs, requestedCopies, finishedAreaSqFt, placedCopies, placedTiles,
    occupiedIn: sum(runs.map(run => run.occupiedIn)),
    knownAllowanceIn: sum(runs.map(run => run.knownAllowanceIn)),
    productionIn: allowanceKnown && placedCopies === requestedCopies ? sum(runs.map(run => run.productionIn!)) : null,
    billableIn: runs.every(run => run.billableIn != null) ? sum(runs.map(run => run.billableIn!)) : null };
}

export type WrapPreview = {
  label: string;
  href: string;
  lines: WrapLine[];
  assumptions: WrapAssumptions;
  supportsLineRotationOverrides?: true;
  result: ReturnType<typeof calculateWrapNest> | null;
};
