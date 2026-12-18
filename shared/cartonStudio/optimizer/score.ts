import { largestEdgeStrip, stats } from "../measures";
import { rounded, type Optimization, type Snapshot } from "../shared";
// Estimates, not machine instructions. Feed in inches/sec, seconds per tool lift and sheet change.
export const timing = { cut: 24, crease: 36, lift: 0.18, sheet: 12 };
export function estimate(s: Snapshot) {
  const { metrics: m, plan: p } = s;
  const mixed = p?.type === "Mixed",
    separate = p?.type === "Separate";
  const b = p?.basesPerSheet ?? 0,
    l = p?.lidsPerSheet ?? 0;
  const units = separate && b + l ? (b * l) / (b + l) : m.yield;
  const sets = p ? p.sets : m.yield * m.sheets;
  const parts = p
    ? b * (p.baseSheets + p.mixedSheets) + l * (p.lidSheets + p.mixedSheets)
    : sets;
  const surplus = Math.max(0, parts - m.cartons * (mixed || separate ? 2 : 1));
  let cut = 0,
    crease = 0,
    lifts = 0,
    remnant = 0;
  for (const page of [s.sheet, s.lidSheet]) {
    if (!page) continue;
    const n = separate
      ? page === s.sheet
        ? p.baseSheets
        : p.lidSheets
      : m.sheets;
    const c = stats(page, "Cut"),
      r = stats(page, "Crease");
    cut += c.inches * n;
    crease += r.inches * n;
    lifts += (c.count + r.count) * n;
    const strip = largestEdgeStrip(page);
    remnant += strip.width * strip.height * n;
  }
  const seconds =
    cut / timing.cut +
    crease / timing.crease +
    lifts * timing.lift +
    m.sheets * timing.sheet;
  return {
    units: rounded(units),
    sets,
    parts,
    surplus,
    sheets: m.sheets,
    utilization: m.utilization,
    cut: rounded(cut),
    crease: rounded(crease),
    lifts,
    seconds: rounded(seconds),
    remnant: rounded(remnant),
    total: m.total,
  };
}
export type Estimate = ReturnType<typeof estimate>;
export function rank(v: Estimate, strategy: Optimization["strategy"]) {
  if (!v.sheets) return [Infinity];
  const balance = [v.sheets, v.surplus, v.seconds, -v.units];
  switch (strategy) {
    case "Maximum yield":
      return [-v.units, ...balance];
    case "Preserve remnant":
      return [v.sheets, -v.remnant, ...balance];
    case "Minimum cutting time":
      return [v.seconds, ...balance];
    default:
      return balance;
  }
}
export function better(
  a: Estimate,
  b: Estimate,
  strategy: Optimization["strategy"],
) {
  const x = rank(a, strategy),
    y = rank(b, strategy);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
}
