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
export const wrapPreviewPath = "/api/wrap-nesting/preview";
export const wrapPreviewInput = z.object({
  kind: z.enum(["quote", "order"]),
  recordId: z.string().uuid(),
  lineIds: z.array(z.string().uuid()).min(1).max(100).optional(),
  assumptions: wrapAssumptionsSchema.optional(),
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
};

type Piece = { line: WrapLine; copy: number };
type Rect = { x: number; y: number; w: number; h: number };
export type WrapPlacement = Rect & { lineId: string; number: number; copy: number; rotated: boolean };
type Panel = { free: Rect[]; placements: WrapPlacement[]; occupiedIn: number };
const EPS = 1e-7;
export const MAX_WRAP_COPIES = 200;

function orientations(piece: Piece, allow: boolean) {
  const { widthIn: w, heightIn: h, rotationLocked } = piece.line;
  const options = [{ w, h, rotated: false }];
  if (allow && !rotationLocked && w !== h) options.push({ w: h, h: w, rotated: true });
  return options;
}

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
    for (const [index, panel] of [...panels, create].entries()) {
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
          best = { panel, score, placement: { ...size, x: free.x, y: free.y, lineId: piece.line.id, number: piece.line.number, copy: piece.copy } };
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
  const metrics = [
    (p: Piece) => p.line.widthIn * p.line.heightIn,
    (p: Piece) => Math.max(p.line.widthIn, p.line.heightIn),
    (p: Piece) => Math.min(p.line.widthIn, p.line.heightIn),
    (p: Piece) => p.line.heightIn,
    (p: Piece) => p.line.widthIn,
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
    const estimated = sum(pieces.map(({ line }) => line.widthIn * line.heightIn)) / (2 * width);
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
  for (const [index, order] of orders.entries()) for (let variant = 0; variant < 5; variant++) {
    tryOrder(order, index < metrics.length || variant < 2 ? maxLength : caps[(index * 3 + variant) % caps.length], variant);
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

export function calculateWrapNest(lines: WrapLine[], assumptions: WrapAssumptions & { usableWidthIn: number }) {
  const requestedCopies = sum(lines.map(line => line.quantity));
  if (requestedCopies > MAX_WRAP_COPIES) throw new Error("Select at most " + MAX_WRAP_COPIES + " copies per preview.");
  const gap = assumptions.spacingIn ?? 0;
  const allow = assumptions.allowRotation ?? false;
  const allowanceKnown = assumptions.leadIn != null && assumptions.trailIn != null;
  const allowanceIn = (assumptions.leadIn ?? 0) + (assumptions.trailIn ?? 0);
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
  const runs = [...groups.values()].map(runLines => {
    const pieces = runLines.flatMap(line => Array.from({ length: line.quantity }, (_, i) => ({ line, copy: i + 1 })));
    const width = assumptions.usableWidthIn;
    const unlimited = sum(pieces.map(({ line }) => Math.max(line.widthIn, line.heightIn) + gap));
    const cap = assumptions.maxPanelLengthIn == null ? unlimited : assumptions.maxPanelLengthIn - allowanceIn;
    const fits = (piece: Piece) => orientations(piece, allow).some(o => o.w <= width + EPS && o.h <= cap + EPS);
    const eligible = pieces.filter(fits);
    const unplaced = pieces.filter(piece => !fits(piece)).map(({ line, copy }) => ({ lineId: line.id, number: line.number, copy }));
    const panels = bestPack(eligible, width, cap, gap, allow, allowanceIn).map(({ occupiedIn, placements }) => ({
      occupiedIn, placements, knownAllowanceIn: allowanceIn, productionIn: allowanceKnown ? occupiedIn + allowanceIn : null,
    }));
    const occupiedIn = sum(panels.map(panel => panel.occupiedIn));
    const knownAllowanceIn = panels.length * allowanceIn;
    const productionIn = allowanceKnown ? occupiedIn + knownAllowanceIn : null;
    const increment = assumptions.billingIncrementIn;
    const rounded = (length: number) => Math.ceil(Math.max(0, length - EPS) / increment!) * increment!;
    const billableIn = productionIn == null || !increment || !assumptions.billingScope ? null
      : assumptions.billingScope === "run" ? rounded(productionIn)
      : sum(panels.map(panel => rounded(panel.productionIn!)));
    return { lineIds: runLines.map(line => line.id), film: runLines[0].film, laminate: runLines[0].laminate,
      panels, occupiedIn, unplaced, knownAllowanceIn, productionIn, billableIn };
  });
  const finishedAreaSqFt = sum(lines.map(line => line.quantity * line.widthIn * line.heightIn / 144));
  return { runs, requestedCopies, finishedAreaSqFt, placedCopies: requestedCopies - sum(runs.map(run => run.unplaced.length)),
    occupiedIn: sum(runs.map(run => run.occupiedIn)),
    knownAllowanceIn: sum(runs.map(run => run.knownAllowanceIn)),
    productionIn: allowanceKnown ? sum(runs.map(run => run.productionIn!)) : null,
    billableIn: runs.every(run => run.billableIn != null) ? sum(runs.map(run => run.billableIn!)) : null };
}

export type WrapPreview = {
  label: string;
  href: string;
  lines: WrapLine[];
  assumptions: WrapAssumptions;
  result: ReturnType<typeof calculateWrapNest> | null;
};
