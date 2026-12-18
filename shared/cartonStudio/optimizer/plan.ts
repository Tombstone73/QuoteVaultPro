import { manufacture as grid } from "../baseline";
import {
  rounded,
  type Snapshot,
  type Design,
  type Optimization,
  type Page,
} from "../shared";
import { priceTrays } from "../trayPlan";
import { render, type Placement, type Stock } from "./contours";
import { patterns } from "./search";
import { better, estimate } from "./score";

export type Comparison = {
  baseline: Snapshot;
  best: Snapshot;
  checked: number;
  note: string;
};
export function optimize(input: Design, settings: Optimization): Comparison {
  const { optimization: _ignore, ...original } = input;
  const baseline = grid(original);
  const d = baseline.design,
    order = baseline.metrics.cartons;
  const stock: Stock = {
    width: d.sheetWidth,
    height: d.sheetHeight,
    margin: d.margin,
    orientation: d.orientation,
    gap:
      d.tray?.gap ?? (d.commonLine ? 0 : (d.clearance ?? d.slot ?? d.caliper)),
  };
  const { strategy, deep } = settings;
  const saveRemnant = d.preserveRemnant || strategy === "Preserve remnant";
  const design = { ...d, optimization: settings };
  let best = baseline,
    score = estimate(best),
    checked = 0,
    note = "";
  function consider(s: Snapshot) {
    if (!s.sheet) return;
    checked++;
    const value = estimate(s);
    if (better(value, score, strategy)) {
      best = s;
      score = value;
    }
  }
  if (deep) {
    const quick = optimize(input, { ...settings, deep: false });
    checked += quick.checked;
    if (quick.best.engineVersion !== baseline.engineVersion)
      consider(quick.best);
  }
  const trays = baseline.components;
  const planning = d.tray?.planning;
  const single = planning === "Base" || planning === "Lid";
  // Keep the operator's explicit planning scope. Auto compares integer job
  // costs as well as the original long-run density heuristic.
  if (d.tray && planning === "Auto")
    for (const type of ["Separate", "Mixed"] as const) {
      const trial = grid({
        ...d,
        preserveRemnant: !!saveRemnant,
        tray: { ...d.tray, planning: type },
      });
      consider({ ...trial, design: d });
    }
  if (saveRemnant && !d.preserveRemnant)
    consider({ ...grid({ ...d, preserveRemnant: true }), design: d });
  const pages = trays && !single ? [trays.base, trays.lid] : [baseline.blank];
  const area = baseline.metrics.yield
    ? ((baseline.metrics.utilization / 100) * stock.width * stock.height) /
      baseline.metrics.yield
    : 0;
  function build(items: Placement[]) {
    const first = items[0],
      rotated = !!(first.shape.angle % 180);
    const count = items.length;
    const mixedAxes = items.some((i) => !!(i.shape.angle % 180) !== rotated);
    if (!count) return;
    const partCount = items.filter((p) => p.shape.part === 0).length;
    const mixed = pages.length > 1;
    if (mixed && (!partCount || partCount === count || planning === "Separate"))
      return;
    if (!mixed && !trays && !area) return;
    if (strategy === "Balanced" && !mixed && count < baseline.metrics.yield)
      return;
    const yieldCount = mixed ? Math.min(partCount, count - partCount) : count;
    const sheets = Math.ceil(order / yieldCount);
    if (
      score.sheets &&
      ((strategy === "Maximum yield" && yieldCount < score.units) ||
        ((strategy === "Balanced" || strategy === "Preserve remnant") &&
          sheets > score.sheets))
    )
      return;
    // Center only when the operator isn't reserving an edge strip.
    if (!saveRemnant) {
      const right = Math.max(...items.map((p) => p.x + p.shape.w));
      const top = Math.max(...items.map((p) => p.y + p.shape.h));
      const dx = (stock.width - stock.margin - right) / 2,
        dy = (stock.height - stock.margin - top) / 2;
      items = items.map((p) => ({
        ...p,
        x: rounded(p.x + dx),
        y: rounded(p.y + dy),
      }));
    }
    let sheet: Page;
    try {
      sheet = render(items, stock);
    } catch {
      return;
    }
    const total = rounded(sheets * d.cost);
    const { lidSheet: _second, ...base } = baseline;
    const candidate: Snapshot = {
      ...base,
      sheet,
      metrics: {
        ...base.metrics,
        sheets,
        total,
        rotated,
        ...(mixedAxes ? { mixedAxes: true } : {}),
        yield: yieldCount,
        perCarton: total / order,
        utilization: (count * area * 100) / (stock.width * stock.height),
      },
    };
    if (candidate.plan) {
      const lid = items.find((i) => i.shape.part === 1);
      candidate.plan = {
        ...candidate.plan,
        type: mixed ? "Mixed" : candidate.plan.type,
        basesPerSheet: planning === "Lid" ? 0 : partCount,
        lidsPerSheet: planning === "Lid" ? count : count - partCount,
        lidRotated: lid
          ? !!(lid.shape.angle % 180)
          : planning === "Lid" && rotated,
      };
      candidate.warning =
        "Provisional 0300 allowances. Trial fold both parts and verify lid fit.";
      consider(priceTrays(candidate));
    } else consider(candidate);
  }
  let budget = deep ? 2200 : 700;
  function offer(items: Placement[]) {
    if (!items.length || items.length > budget) return;
    budget -= items.length;
    if (pages.length === 2) {
      const b = items.filter((i) => !i.shape.part),
        l = items.filter((i) => i.shape.part);
      const pairs = Math.min(b.length, l.length);
      if (!pairs) return;
      build([...b.slice(0, pairs), ...l.slice(0, pairs)]);
      const needed = Math.ceil(order / Math.ceil(order / pairs));
      if (needed < pairs && strategy !== "Maximum yield")
        build([...b.slice(0, needed), ...l.slice(0, needed)]);
    } else {
      build(items);
      const need = Math.ceil(order / Math.ceil(order / items.length));
      if (
        need < items.length &&
        (strategy === "Minimum cutting time" || strategy === "Preserve remnant")
      )
        build(items.slice(0, need));
    }
  }
  try {
    if (
      baseline.metrics.yield > 100 ||
      baseline.warning.includes("exceeds 500")
    )
      note = "Dense sheet. Retained the validated grid comparison.";
    else if (planning !== "Separate") patterns(pages, stock, deep, offer);
  } catch (e) {
    note =
      "Contour search stopped. " +
      (e instanceof Error ? e.message : "Check outline.");
  }
  if (best !== baseline)
    best = {
      ...best,
      engineVersion: baseline.engineVersion + "+contour/1",
      design,
    };
  else best = { ...baseline, design };
  return { baseline, best, checked, note };
}
