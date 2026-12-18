import { newDesign, type Style, type Snapshot, type Design } from "../shared";
import { manufacture } from "../baseline";
import { optimize } from "../optimizer/plan";
import { estimate, timing } from "../optimizer/score";
import { codes, requestSchema, type Request } from "./inputs";

type Packing = {
  columns: number;
  rows: number;
  turned: boolean;
  pieces: number;
  perStack: number;
  height: number;
  length: number;
  width: number;
};
type Reason = { style: Style; reason: string };
export type Option = ReturnType<typeof quote>;
export type Result = {
  primary: { labels: string[]; option: Option }[];
  others: Option[];
  excluded: Reason[];
  checked: number;
  refined: number;
  missing: string[];
  measured: boolean;
};
const up = (inches: number) => Math.ceil(inches * 1e9 - 0.00005) / 1e9;
const layer = (v: Request, count: number) =>
  v.measured != null ? (v.measured * count) / v.sample! : v.thickness! * count;

function sizes(v: Request, stacks: number) {
  if (v.pack != null) return [v.pack];
  const layers = Math.floor(
    Math.min(v.maxHeight ?? 200, 200 - v.clearZ) / layer(v, 1) + 1e-10,
  );
  const capacity = Math.min(
    v.quantity,
    layers * stacks,
    v.maxWeight
      ? Math.floor((v.maxWeight - v.extraWeight!) / v.pieceWeight!)
      : v.quantity,
  );
  if (capacity < stacks) return [];
  const options = new Set([capacity, stacks]);
  // Near-full runs reduce leftovers. Include short stacks to catch shallow die cuts.
  for (const cartons of [1, 2, 3, 4, 6, 8, 10, 15, 20, 30, 50, 100]) {
    const pieces = Math.ceil(v.quantity / cartons);
    if (pieces >= stacks && pieces <= capacity) options.add(pieces);
  }
  for (const ratio of [0.95, 0.85, 0.75, 0.5, 0.25, 0.125])
    options.add(Math.floor(capacity * ratio));
  for (const h of [0.5, 1, 2, 4, 6, 8, 12])
    options.add(Math.floor(h / layer(v, 1)) * stacks);
  const sorted = Array.from(options)
    .filter((n) => n >= stacks && n <= capacity)
    .sort((a, b) => b - a);
  const limit = stacks === 1 ? 16 : 7;
  return sorted.length <= limit
    ? sorted
    : Array.from(
        { length: limit },
        (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (limit - 1))],
      );
}

function arrangements(v: Request) {
  const list: Packing[] = [];
  const seen = new Set<string>();
  for (const [columns, rows] of [
    [1, 1],
    [2, 1],
    [1, 2],
    [3, 1],
    [1, 3],
    [2, 2],
    [4, 1],
    [1, 4],
  ]) {
    const stacks = columns * rows;
    if (stacks > v.stacks) continue;
    for (const pieces of sizes(v, stacks)) {
      if (pieces < stacks) continue;
      const perStack = Math.ceil(pieces / stacks),
        height = up(layer(v, perStack));
      if (height > (v.maxHeight ?? 200) + 1e-9 || height + v.clearZ > 200)
        continue;
      for (const turned of [false, true]) {
        if (
          v.orientation !== "Either" &&
          turned !== (v.orientation === "Quarter turn")
        )
          continue;
        const length = up((turned ? v.width : v.length) * columns + v.clearX);
        const width = up((turned ? v.length : v.width) * rows + v.clearY);
        const key = [length, width, height, pieces].join();
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          columns,
          rows,
          turned,
          pieces,
          perStack,
          height,
          length,
          width,
        });
      }
    }
  }
  return list;
}

function quote(v: Request, p: Packing, s: Snapshot) {
  const e = estimate(s),
    d = s.design,
    n = s.metrics.cartons,
    last = v.quantity - (n - 1) * p.pieces;
  const area = s.components
    ? s.components.base.area + s.components.lid.area
    : ((e.utilization / 100) * d.sheetWidth * d.sheetHeight) / s.metrics.yield;
  const weight = v.board.weight ?? v.sheetWeight;
  const tare =
    weight == null
      ? null
      : (weight * area) / (v.board.sheetWidth * v.board.sheetHeight);
  const product = v.pieceWeight;
  const packed = (count: number) =>
    tare == null || product == null || v.extraWeight == null
      ? null
      : tare + product * count + v.extraWeight;
  const heaviest = packed(Math.min(v.quantity, p.pieces));
  const assemblySeconds = n * v.seconds[d.style]!;
  const board = d.cost > 0 && !d.material.costWarning ? e.total : null;
  const machine = v.machine == null ? null : (v.machine * e.seconds) / 3600;
  const labor = v.labor == null ? null : (v.labor * assemblySeconds) / 3600;
  const supplies = v.supplies == null ? null : v.supplies * n;
  const total =
    board == null || machine == null || labor == null || supplies == null
      ? null
      : board + machine + labor + supplies;
  return {
    design: d,
    pack: p,
    cartons: n,
    last,
    area,
    tare,
    heaviest,
    lastWeight: packed(last),
    productLoad:
      product == null ? null : product * Math.min(v.quantity, p.pieces),
    sheets: e.sheets,
    stockArea: e.sheets * d.sheetWidth * d.sheetHeight,
    utilization: e.utilization,
    tooling: {
      cut: e.cut / timing.cut,
      crease: e.crease / timing.crease,
      machine: e.seconds,
      assembly: assemblySeconds,
    },
    cost: {
      board,
      machine,
      labor,
      supplies,
      total,
      perPiece: total == null ? null : total / v.quantity,
    },
    plan: s.plan,
    warning: s.warning,
    up: s.metrics.yield,
  };
}
function practical(o: Option) {
  const p = o.pack;
  const tall = Math.max(0, p.height / Math.min(p.length, p.width) - 1);
  const unused = 1 - o.design.quantity / (o.cartons * p.pieces);
  // Prefer simpler packing, stable stacks and less unused capacity.
  return (
    (o.cost.total ?? o.sheets) *
    (1 + 0.08 * (p.rows * p.columns - 1) + 0.25 * tall + 0.12 * unused)
  );
}
const economic = (a: Option, b: Option) =>
  (a.cost.total ?? a.sheets) - (b.cost.total ?? b.sheets) ||
  a.sheets - b.sheets ||
  a.cartons - b.cartons ||
  a.tooling.machine - b.tooling.machine;
const recommended = (a: Option, b: Option) =>
  practical(a) - practical(b) || economic(a, b);
const fewest = (a: Option, b: Option) =>
  a.cartons - b.cartons || recommended(a, b);
function leaders(list: Option[]) {
  const best = (compare: typeof economic) =>
    list.reduce((a, b) => (compare(a, b) <= 0 ? a : b));
  const top = new Map<Option, string[]>();
  const add = (o: Option, label: string) =>
    top.set(o, [...(top.get(o) ?? []), label]);
  if (list.length) {
    add(best(recommended), "Recommended");
    if (list.every((o) => o.cost.total != null))
      add(best(economic), "Lowest estimated cost");
    add(best(fewest), "Fewest cartons");
  }
  return top;
}

export function findBoxes(
  input: Request,
  progress?: (status: string) => void,
): Result {
  const v = requestSchema.parse(input);
  const packs = arrangements(v);
  const excluded: Reason[] = [],
    shortlist: Option[] = [];
  let checked = 0,
    refined = 0;
  const standard =
    Math.abs(v.sheetWidth - v.board.sheetWidth) < 1e-8 &&
    Math.abs(v.sheetHeight - v.board.sheetHeight) < 1e-8;
  const cost =
    v.sheetPrice ?? (standard || v.board.inventoryId ? v.board.cost : 0);
  const missing = [
    ...(!cost || v.board.costWarning ? ["sheet price"] : []),
    ...(v.machine == null ? ["machine rate"] : []),
    ...(v.labor == null ? ["labor rate"] : []),
    ...(v.supplies == null ? ["supplies cost"] : []),
  ];
  for (const style of codes) {
    if (!v.allowed.includes(style)) {
      excluded.push({ style, reason: "Outside selected styles." });
      continue;
    }
    const base = newDesign(style, v.board, v.settings);
    const feasible: Option[] = [];
    let reason = !packs.length
      ? "Pack size exceeds the stack or payload limit."
      : "Product footprint exceeds the available sheet.";
    let weightFailed = false,
      stockFailed = false;
    for (const p of packs) {
      const margin = 2 * base.margin;
      if (
        Math.max(p.length, p.width) >
          Math.max(v.sheetWidth, v.sheetHeight) - margin ||
        Math.min(p.length, p.width) >
          Math.min(v.sheetWidth, v.sheetHeight) - margin
      )
        continue;
      const d: Design = {
        ...base,
        length: p.length,
        width: p.width,
        height: up(p.height + v.clearZ),
        sheetWidth: v.sheetWidth,
        sheetHeight: v.sheetHeight,
        cost,
        quantity: v.quantity,
        pieces: p.pieces,
      };
      checked++;
      let s: Snapshot;
      try {
        s = manufacture(d);
      } catch (err) {
        reason = err instanceof Error ? err.message : "Invalid fold geometry.";
        continue;
      }
      if (
        !s.sheet ||
        !s.metrics.sheets ||
        (s.plan && s.plan.sets < s.metrics.cartons)
      ) {
        stockFailed = true;
        continue;
      }
      const option = quote(v, p, s);
      if (
        v.maxWeight != null &&
        (option.heaviest == null || option.heaviest > v.maxWeight + 1e-9)
      ) {
        weightFailed = true;
        continue;
      }
      feasible.push(option);
    }
    if (!feasible.length) {
      excluded.push({
        style,
        reason: weightFailed
          ? "Packed weight including board exceeds the limit."
          : stockFailed
            ? style === "0300"
              ? "A complete base and lid cannot fit the stock."
              : "Blank cannot fit the sheet, margins and flute direction."
            : reason,
      });
      continue;
    }
    shortlist.push(...Array.from(leaders(feasible).keys()));
  }
  // One practical finalist per style plus distinct overall cost and quantity finalists.
  const finalists = new Set(leaders(shortlist).keys());
  for (const style of codes) {
    const winner = shortlist
      .filter((o) => o.design.style === style)
      .sort(recommended)[0];
    if (winner) finalists.add(winner);
  }
  const improve = (o: Option, deep: boolean) => {
    progress?.((deep ? "Refining " : "Checking ") + o.design.style);
    const { best } = optimize(o.design, { strategy: "Balanced", deep });
    refined++;
    const next = quote(v, o.pack, best);
    if (
      v.maxWeight != null &&
      (next.heaviest == null || next.heaviest > v.maxWeight + 1e-9)
    )
      throw Error("Weight changed during nesting. Check the board profile.");
    // Balanced nesting minimizes sheets first. The machine charge can outweigh
    // the board saving, so retain the actual lower-priced layout and recipe.
    return recommended(next, o) <= 0 ? next : o;
  };
  const quick = Array.from(finalists, (o) => improve(o, false));
  const focus = leaders(quick);
  const results = quick
    .map((o) => {
      if (!focus.has(o)) return o;
      return improve(o, true);
    })
    .sort(recommended);
  const primary = leaders(results);
  return {
    primary: Array.from(primary, ([option, labels]) => ({ option, labels })),
    others: results.filter((o) => !primary.has(o)),
    excluded,
    checked,
    refined,
    missing,
    measured: v.measured != null,
  };
}
