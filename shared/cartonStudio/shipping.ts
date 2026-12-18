import { daily, titan, type Preferences, type Closure } from "./policy";
import { rounded, type Design, type Snapshot, type Style } from "./shared";
export type Dimensions = [number, number, number];
export type Load = {
  pieceWeight?: number;
  sheetWeight?: number;
  extraWeight?: number;
};
export type Shipping = ReturnType<typeof shipment>;
export type PackInfo = { load: Load; preferences: Preferences };
const tape: Closure[] = ["Tape", "Adhesive"],
  lock: Closure[] = ["Tuck lock"];
type Protection = { corners: boolean; enclosed: boolean; closures: Closure[] };
function shape(corners: boolean, enclosed = true, closures = tape): Protection {
  return { corners, enclosed, closures };
}
// Corner protection means reinforced corners, not a test of crush strength.
export const features: Record<Style, Protection> = {
  "0201": shape(false),
  "0202": shape(false),
  "0203": shape(true),
  "CJ-N": shape(false, false),
  "CJ-D": shape(true),
  "0300": shape(true, true, ["Telescoping lid"]),
  "0400": shape(false),
  "0401": shape(false),
  "0402": shape(false),
  "0403": shape(true),
  "0407": shape(false),
  "0409": shape(true),
  "0426": shape(true, true, lock),
  "0427": shape(true, true, lock),
};

// Envelope at the thickest folded sections. Score spans and layer estimates
// describe the same allowance, so take their maximum instead of adding twice.
export function exterior(d: Design): Dimensions {
  const { length: l, width: w, height: h, caliper: t, style: s, folder: f } = d;
  const pack = (x: number, y: number, z: number): Dimensions => [
    rounded(l + x),
    rounded(w + y),
    rounded(h + z),
  ];
  if (d.tray) {
    const {
      baseSpanExtra: a,
      lidSpanIncrease: b,
      lidWallExtra: c,
      baseWallExtra: e,
    } = d.tray.profile;
    const wall = Math.max(h + e, (d.tray.lidHeight ?? h) + c);
    return pack(
      Math.max(4 * t, a + b + t),
      Math.max(6 * t, a + b + 3 * t),
      Math.max(2 * t, wall - h + t),
    );
  }
  if (d.centerJoint) {
    const p = d.centerJoint;
    return pack(
      Math.max(2 * t, p.baseLengthExtra + t),
      Math.max(
        p.dust ? 4 * t : 2 * t,
        p.baseWidthExtra + 2 * p.shoulderRise + t,
      ),
      Math.max(3 * t, p.endWallExtra + 2 * t, p.coverWallExtra + t),
    );
  }
  if (f) {
    const bend = Math.max(2 * t, f.bend + t),
      wall = Math.max(2 * t, f.rise + t);
    switch (s) {
      case "0403":
        return pack(
          bend + 2 * (f.cell ?? Math.max(4 * t, h * 0.4)),
          bend,
          wall + t,
        );
      case "0409":
        return pack(bend + 8 * t, bend, wall + t);
      case "0426":
        return pack(
          bend + 4 * t + 2 * f.play,
          bend + 3 * t + 2 * f.play,
          wall + t,
        );
      case "0427":
        return pack(bend + 8 * t + 6 * f.play, bend + t + f.play, wall + t);
      case "0400":
      case "0407":
        return pack(bend, bend, wall + 2 * t);
      case "0401":
      case "0402":
        return pack(bend, bend, wall + t);
    }
  }
  const panel = Math.max(2 * t, (d.panel ?? 0) + t);
  const overlap = d.flap != null ? 2 * d.flap > w : s !== "0201";
  return pack(
    panel,
    panel + t,
    Math.max(overlap ? 6 * t : 4 * t, (d.body ?? 0) + (overlap ? 4 : 2) * t),
  );
}
export function boardArea(s: Snapshot) {
  if (s.components) return s.components.base.area + s.components.lid.area;
  const d = s.design;
  return s.metrics.yield > 0
    ? (s.metrics.utilization * 0.01 * d.sheetWidth * d.sheetHeight) /
        s.metrics.yield
    : null;
}
export function tareWeight(s: Snapshot, load: Load) {
  const b = s.design.material,
    area = boardArea(s),
    lbs = b.weight ?? load.sheetWeight;
  return lbs == null || area == null
    ? null
    : (lbs * area) / (b.sheetWidth * b.sheetHeight);
}
export function enclosed(d: Design) {
  return (
    features[d.style].enclosed &&
    !(d.flap != null && 2 * d.flap < d.width) &&
    !d.centerJoint?.jointGap
  );
}
export function parcel(
  outside: Dimensions,
  actual: number | null,
  encased = true,
  prefs = titan,
  rules = daily,
  known = 0,
) {
  const ups = prefs.mode === "UPS";
  if (actual != null) actual = rounded(actual);
  const lower = actual ?? rounded(known);
  const [long, second, short] = outside
    .map((v) => Math.max(rules.minSide, Math.ceil(v)))
    .sort((a, b) => b - a);
  const girth = long + 2 * (second + short),
    cube = long * second * short;
  const dim = ups ? Math.ceil(cube / prefs.divisor) : null;
  const pounds = actual == null ? null : Math.ceil(actual);
  const { maximum: m, large: b, handling: a } = rules;
  const reasons: string[] = [];
  const checks = (weight: number, length: number, combined: number) => {
    if (lower > weight) reasons.push("Weight > " + weight + " lb");
    if (girth > combined) reasons.push("Length + girth > " + combined + " in");
    if (long > length) reasons.push("Longest > " + length + " in");
  };
  let tier:
    | "Over maximum"
    | "Large Package"
    | "Additional Handling"
    | "Standard"
    | "Unverified"
    | "Off" = ups ? (actual == null ? "Unverified" : "Standard") : "Off";
  let minimum = 0;
  if (ups) {
    checks(m.weight, m.length, m.girth);
    if (reasons.length) tier = "Over maximum";
    else {
      checks(b.weight, b.length, b.girth);
      if (cube > b.cube) reasons.push("Volume > " + b.cube + " in³");
      if (reasons.length) {
        tier = "Large Package";
        minimum = b.minimum;
      } else {
        checks(a.weight, a.length, a.girth);
        if (second > a.second)
          reasons.push("Second side > " + a.second + " in");
        if (cube > a.cube) reasons.push("Volume > " + a.cube + " in³");
        if (reasons.length && lower <= a.weight) minimum = a.minimum;
        if (!encased)
          reasons.push("Open corners · confirm full corrugated enclosure");
        if (short <= rules.irregularHeight)
          reasons.push(
            "Irregular sort risk · height ≤ " + rules.irregularHeight + " in",
          );
        if (reasons.length) tier = "Additional Handling";
      }
    }
  }
  const billable =
    dim == null || pounds == null || tier === "Over maximum"
      ? null
      : Math.max(pounds, dim, minimum);
  const near =
    ups &&
    (long >= prefs.length ||
      second >= prefs.second ||
      girth >= a.girth - 1 ||
      cube >= a.cube * 0.98 ||
      (actual != null && actual >= prefs.weight));
  return {
    actual,
    lower,
    pounds,
    long,
    second,
    short,
    girth,
    cube,
    dim,
    billable,
    tier,
    reasons,
    near,
    minimum,
  };
}

export function shipment(
  s: Snapshot,
  load: Load,
  prefs: Preferences = titan,
  measured?: { outside: Dimensions; full: number; last?: number },
) {
  const d = s.design,
    n = s.metrics.cartons,
    lastCount = d.quantity - (n - 1) * d.pieces;
  const tare = tareWeight(s, load);
  const weight = (count: number) =>
    tare == null || load.pieceWeight == null || load.extraWeight == null
      ? null
      : tare + load.pieceWeight * count + load.extraWeight;
  const outside = measured?.outside ?? exterior(d);
  const encased = enclosed(d);
  const known = (n: number) =>
    (tare ?? 0) + (load.pieceWeight ?? 0) * n + (load.extraWeight ?? 0);
  const full = parcel(
    outside,
    measured?.full ?? weight(Math.min(d.quantity, d.pieces)),
    encased,
    prefs,
    daily,
    known(Math.min(d.quantity, d.pieces)),
  );
  const last =
    n === 1 || d.pieces === lastCount
      ? full
      : parcel(
          outside,
          measured?.last ?? weight(lastCount),
          encased,
          prefs,
          daily,
          known(lastCount),
        );
  const count = (tier: typeof full.tier) =>
    (full.tier === tier ? n - 1 : 0) + Number(last.tier === tier);
  const over = count("Over maximum"),
    large = count("Large Package"),
    handling = count("Additional Handling");
  const billable =
    full.billable == null || last.billable == null
      ? null
      : full.billable * (n - 1) + last.billable;
  const overweight =
    (full.lower > prefs.preferred ? n - 1 : 0) +
    Number(last.lower > prefs.preferred);
  return {
    outside,
    tare,
    full,
    last,
    over,
    large,
    handling,
    billable,
    overweight,
    cartons: n,
    lastCount,
    mode: prefs.mode,
    divisor: prefs.divisor,
    preferred: prefs.preferred,
    measured: !!measured,
  };
}
