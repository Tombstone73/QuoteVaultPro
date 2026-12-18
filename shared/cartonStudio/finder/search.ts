import { packedProduct, type PackingSnapshot } from "../packing";
import { daily, titan } from "../policy";
import { features, boardArea, shipment, exterior, enclosed } from "../shipping";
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
  warnings: string[];
};
const up = (inches: number) => Math.ceil(inches * 1e9 - 0.00005) / 1e9;
// The worker normalizes the finished piece exactly once before sampling.
const layer = (v: Request, count: number) =>
  v.thickness! * count + (v.configuration?.extraHeight ?? 0);

function sizes(v: Request, stacks: number) {
  if (v.pack != null) return [v.pack];
  const layers = Math.floor(
    (Math.min(
      v.maxHeight ?? 200,
      (v.maxCartonHeight ?? 200) - v.clearZ - 2 * v.board.caliper,
    ) -
      (v.configuration?.extraHeight ?? 0)) /
      v.thickness! +
      1e-10,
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
    options.add(
      Math.floor((h - (v.configuration?.extraHeight ?? 0)) / v.thickness!) *
        stacks,
    );
  const sorted = Array.from(options)
    .filter((n) => n >= stacks && n <= capacity)
    .sort((a, b) => b - a);
  const limit = stacks === 1 ? 16 : 7;
  const selected =
    sorted.length <= limit
      ? sorted
      : Array.from(
          { length: limit },
          (_, i) => sorted[Math.round((i * (sorted.length - 1)) / (limit - 1))],
        );
  if (
    v.preferredPack &&
    v.preferredPack <= capacity &&
    v.preferredPack >= stacks &&
    !selected.includes(v.preferredPack)
  )
    selected.push(v.preferredPack);
  // Preserve even splits when a weight ceiling changes the sampling range.
  for (const n of [2, 3, 4, 5, 6, 8, 10]) {
    const k = Math.ceil(v.quantity / n);
    if (k >= stacks && k <= capacity && !selected.includes(k)) selected.push(k);
  }
  return selected;
}
function preferences(v: Request) {
  const p = v.settings.shipping ?? titan;
  return {
    ...p,
    mode: v.mode ?? p.mode,
    preferred: v.preferredWeight ?? p.preferred,
  };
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
  const area = boardArea(s)!;
  const product = v.pieceWeight;
  const load = {
    pieceWeight: v.pieceWeight,
    extraWeight: v.extraWeight,
    sheetWeight: v.sheetWeight,
  };
  const shipping = shipment(s, load, preferences(v));
  const { tare } = shipping;
  const heaviest = shipping.full.actual;
  const assemblySeconds = n * v.seconds[d.style]!;
  const board = d.cost > 0 && !d.material.costWarning ? e.total : null;
  const machine = v.machine == null ? null : (v.machine * e.seconds) / 3600;
  const labor = v.labor == null ? null : (v.labor * assemblySeconds) / 3600;
  const supplies = v.supplies == null ? null : v.supplies * n;
  const prep = v.configuration
    ? v.prepCost == null
      ? null
      : v.prepCost * v.quantity
    : 0;
  const total =
    board == null ||
    machine == null ||
    labor == null ||
    supplies == null ||
    prep == null
      ? null
      : board + machine + labor + supplies + prep;
  return {
    design: d,
    pack: p,
    cartons: n,
    last,
    area,
    tare,
    heaviest,
    lastWeight: shipping.last.actual,
    shipping,
    load,
    preferredPack: v.preferredPack,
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
      prep,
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
  const packPenalty = o.preferredPack
    ? Math.abs(p.pieces - o.preferredPack) / o.preferredPack
    : 0;
  const weightPenalty = Math.max(
    0,
    o.shipping.full.lower / o.shipping.preferred - 1,
  );
  // Dimensionless handling penalties. No dollar estimate for unrated shipping.
  return (
    (o.cost.total ?? o.sheets) *
    (1 +
      0.08 * (p.rows * p.columns - 1) +
      0.25 * tall +
      0.12 * unused +
      0.5 * packPenalty +
      2 * weightPenalty)
  );
}
const economic = (a: Option, b: Option) =>
  (a.cost.total ?? a.sheets) - (b.cost.total ?? b.sheets) ||
  a.sheets - b.sheets ||
  a.cartons - b.cartons ||
  a.tooling.machine - b.tooling.machine;
function recommended(a: Option, b: Option) {
  const x = a.shipping,
    y = b.shipping;
  // Compare counts across the shipment, with one charge category per parcel.
  // A soft weight target is not a parcel rejection.
  const limits =
    Number(!!x.over) - Number(!!y.over) ||
    x.over - y.over ||
    x.large - y.large ||
    x.handling - y.handling;
  if (limits) return limits;
  const cost = practical(a),
    other = practical(b);
  if (x.billable != null && y.billable != null) {
    const sum = x.billable + y.billable;
    // A symmetric trade-off between packaging and billed pounds.
    return (
      cost * Math.sqrt(x.billable / sum) -
        other * Math.sqrt(y.billable / sum) || economic(a, b)
    );
  }
  return cost - other || economic(a, b);
}
const fewest = (a: Option, b: Option) =>
  a.cartons - b.cartons || recommended(a, b);
function leaders(options: Option[]) {
  const list = options.filter((o) => !o.shipping.over);
  const best = (compare: typeof economic) =>
    list.reduce((a, b) => (compare(a, b) <= 0 ? a : b));
  const top = new Map<Option, string[]>();
  const add = (o: Option, label: string) =>
    top.set(o, [...(top.get(o) ?? []), label]);
  if (!list.length && options.length) {
    add(
      options.reduce((a, b) => (recommended(a, b) <= 0 ? a : b)),
      "Repack or use freight",
    );
  } else if (list.length) {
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
  const original = requestSchema.parse(input);
  const { length, width, thickness } = packedProduct(original);
  const v: Request = { ...original, length, width, thickness };
  const packs = arrangements(v);
  const prefs = preferences(v),
    warnings: string[] = [];
  if (
    !v.pieceWeight ||
    !(v.board.weight ?? v.sheetWeight) ||
    v.extraWeight == null
  )
    warnings.push(
      "Packed weight and the " +
        prefs.preferred +
        " lb preference cannot be verified. Supply product, sheet and supplies weights.",
    );
  if (v.pack && v.pieceWeight) {
    const payload = Math.min(v.pack, v.quantity) * v.pieceWeight;
    const limit = v.maxWeight ?? prefs.preferred;
    if (payload > limit)
      warnings.push(
        "Fixed pack · " +
          payload.toFixed(2) +
          " lb of product alone exceeds the " +
          limit +
          " lb " +
          (v.maxWeight ? "limit" : "preference") +
          " before board and supplies.",
      );
    if (prefs.mode === "UPS" && payload > daily.handling.weight)
      warnings.push(
        "Product weight alone exceeds the UPS " +
          daily.handling.weight +
          " lb handling threshold.",
      );
  }
  if (prefs.mode === "UPS") {
    const [a, b] = [v.length, v.width].sort((x, y) => y - x);
    if (
      a >= daily.handling.length ||
      b >= daily.handling.second ||
      a + 2 * b >= daily.handling.girth
    )
      warnings.push(
        "UPS size exposure is unavoidable for this packed footprint. Splitting cannot remove the dimensional trigger.",
      );
  }
  if (v.pack && v.preferredPack && v.pack !== v.preferredPack)
    warnings.push("Fixed capacity overrides preferred pieces.");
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
    ...(v.configuration && v.prepCost == null
      ? ["score / prep cost per piece"]
      : []),
  ];
  for (const style of codes) {
    if (!v.allowed.includes(style)) {
      excluded.push({ style, reason: "Outside selected styles." });
      continue;
    }
    const f = features[style];
    const conflict =
      v.corners && !f.corners
        ? "Reinforced corners required."
        : v.enclosed && !f.enclosed
          ? "Fully enclosed sides required."
          : v.closures && !f.closures.some((k) => v.closures!.includes(k))
            ? "Closure not permitted."
            : "";
    if (conflict) {
      excluded.push({ style, reason: conflict });
      continue;
    }
    const base = newDesign(style, v.board, v.settings);
    if (v.enclosed && !enclosed(base)) {
      excluded.push({
        style,
        reason: "Open seam conflicts with required enclosure.",
      });
      continue;
    }
    const feasible: Option[] = [];
    let reason = !packs.length
      ? "Check stack height, exterior height and payload limits."
      : "Product footprint exceeds the available sheet.";
    let weightFailed = false,
      stockFailed = false;
    const trials = [...packs],
      seen = new Set(packs.map((p) => [p.length, p.width, p.pieces].join()));
    for (const p of trials) {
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
      const [x, y, z] = exterior(d);
      if (
        x > (v.maxLength ?? Infinity) ||
        y > (v.maxWidth ?? Infinity) ||
        z > (v.maxCartonHeight ?? Infinity)
      ) {
        reason = "Estimated outside dimensions exceed your limit.";
        continue;
      }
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
      // Refine near attainable loaded-weight boundaries with net board tare.
      if (
        !v.pack &&
        option.tare != null &&
        v.pieceWeight &&
        v.extraWeight != null
      ) {
        for (const limit of [
          v.maxWeight,
          prefs.preferred,
          ...(prefs.mode === "UPS" ? [daily.handling.weight] : []),
        ]) {
          if (limit == null || trials.length >= packs.length + 12) continue;
          const pieces = Math.floor(
            (limit - option.tare - v.extraWeight) / v.pieceWeight,
          );
          const stacks = p.columns * p.rows,
            key = [p.length, p.width, pieces].join();
          if (pieces < stacks || pieces > v.quantity || seen.has(key)) continue;
          const perStack = Math.ceil(pieces / stacks),
            height = up(layer(v, perStack));
          if (height > (v.maxHeight ?? 200) + 1e-9 || height + v.clearZ > 200)
            continue;
          seen.add(key);
          trials.push({ ...p, pieces, perStack, height });
        }
      }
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
  // Attach input provenance only to retained layouts, never to search trials.
  for (const o of results) {
    const { columns, rows, turned } = o.pack;
    const {
      length,
      width,
      thickness,
      measured,
      sample,
      pieceWeight,
      configuration,
    } = original;
    const packing: PackingSnapshot = {
      length,
      width,
      columns,
      rows,
      turned,
      ...(thickness != null && { thickness }),
      ...(measured != null && { measured, sample }),
      ...(pieceWeight != null && { pieceWeight }),
      ...(configuration && { configuration }),
    };
    o.design = { ...o.design, packing };
  }
  const primary = leaders(results);
  return {
    primary: Array.from(primary, ([option, labels]) => ({ option, labels })),
    others: results.filter((o) => !primary.has(o)),
    excluded,
    checked,
    refined,
    missing,
    measured: v.measured != null,
    warnings,
  };
}
