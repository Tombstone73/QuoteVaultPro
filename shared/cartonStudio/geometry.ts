import {
  designSchema,
  rounded,
  slottedStyles,
  isJoint,
  isFolder,
  type SlottedStructure,
  type JointStructure,
  type Design,
  type Line,
  type Page,
} from "./shared";
import { centerJoint } from "./centerJoint";
export const engineVersion = "1.0.0";
export type Blank = Page & { area: number };
export function validate(input: Design) {
  const parsed = designSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw Error("Check " + issue.path.join(".") + " – " + issue.message);
  }
  return parsed.data;
}
export function jointBlank(d: Design) {
  const p = d.centerJoint;
  if (!p || !isJoint(d.style)) throw Error("Select a Center Joint profile.");
  const { tolerance } = d.machine;
  const baseLength = rounded(d.length + p.baseLengthExtra),
    baseWidth = rounded(d.width + p.baseWidthExtra);
  const endWall = rounded(d.height + p.endWallExtra),
    coverWall = rounded(d.height + p.coverWallExtra);
  const closureDepth = rounded(
    (baseWidth + 2 * p.shoulderRise - p.jointGap) / 2,
  );
  if (p.endReturn * 2 > d.length)
    throw Error("End returns overlap. Reduce the return at each end.");
  if (
    closureDepth < tolerance ||
    baseWidth - 2 * p.endInset < tolerance ||
    Math.min(endWall, coverWall, p.endReturn) < tolerance
  )
    throw Error(
      "Impossible joint. Check the closure gap, tongue inset and wall heights.",
    );
  if (
    p.dust &&
    Math.min(
      p.dust.recess,
      p.endInset,
      p.shoulderRun,
      p.shoulderRise,
      endWall - p.dust.recess - p.shoulderRun,
      p.dust.reach - p.shoulderRise,
      p.shoulderRise + coverWall + closureDepth - p.dust.reach,
    ) <
      tolerance - 1e-10
  )
    throw Error(
      "Insufficient dust relief. Check the reach, recess, shoulder and minimum web.",
    );
  const structure: JointStructure = {
    baseLength,
    baseWidth,
    endWall,
    coverWall,
    closureDepth,
    endReturn: p.endReturn,
    dustReach: p.dust?.reach ?? 0,
  };
  const raw = centerJoint(d, p);
  return { raw, structure };
}
export function dimensions(d: Design): SlottedStructure {
  if (
    isFolder(d.style) ||
    d.style === "0300" ||
    isJoint(d.style) ||
    d.tab === undefined ||
    d.slot === undefined ||
    d.panel === undefined ||
    d.body === undefined
  )
    throw Error("Choose a slotted carton.");
  const long = rounded(d.length + d.panel),
    short = rounded(d.width + d.panel);
  const body = rounded(d.height + d.body),
    flap = rounded(d.flap ?? d.width * slottedStyles[d.style].ratio);
  const min = Math.min(long, short);
  if (body <= 0.5)
    throw Error("Body must exceed the two ¼-inch glue tab bevels.");
  if (min - d.slot < d.machine.tolerance - 1e-10)
    throw Error("Slot leaves too little panel for the configured tolerance.");
  if (d.tab >= min)
    throw Error("Glue tab must be narrower than the smallest panel.");
  if (flap > min)
    throw Error("Flap exceeds the opposing panel. Check width and depth.");
  if (Math.min(flap, d.tab, body - 0.5) < d.machine.tolerance)
    throw Error("Flap, tab or body is below the configured tolerance.");
  return { long, short, body, flap };
}
// Lower-left origin. Keep panel score runs separate from the slot shoulders.
export function slotted(d: Design, s: SlottedStructure): Blank {
  if (isJoint(d.style) || d.tab === undefined || d.slot === undefined)
    throw Error("Choose a slotted carton.");
  const tab = d.tab;
  const { long, short, body, flap } = s;
  const height = rounded(body + 2 * flap),
    half = d.slot / 2;
  const lines: Line[] = [];
  function add(op: Line[0], x: number, y: number, u: number, v: number) {
    lines.push([op, rounded(x), rounded(y), rounded(u), rounded(v)]);
  }
  let x = rounded(tab);
  for (const width of [long, short, long, short]) {
    const next = rounded(x + width),
      left = x + half,
      right = next - half;
    add("Crease", x, flap, x, flap + body);
    for (const [y, edge] of [
      [flap, 0],
      [flap + body, height],
    ]) {
      add("Crease", left, y, right, y);
      add("Cut", x, y, left, y);
      add("Cut", right, y, next, y);
      add("Cut", left, y, left, edge);
      add("Cut", right, y, right, edge);
      add("Cut", left, edge, right, edge);
    }
    x = next;
  }
  add("Cut", x, flap, x, flap + body);
  add("Cut", 0, flap + 0.25, 0, flap + body - 0.25);
  add("Cut", 0, flap + 0.25, d.tab, flap);
  add("Cut", 0, flap + body - 0.25, d.tab, flap + body);
  const area =
    2 * (long + short) * body +
    d.tab * (body - 0.25) +
    2 * flap * (2 * (long + short) - 4 * d.slot);
  return { width: x, height, lines, area };
}

// Union only axial cut intervals on the same coordinate. Preserve diagonals
// (including the beveled glue tab) and every score independently.
export function consolidate(lines: Line[]): Line[] {
  const groups = new Map<
    string,
    { vertical: boolean; c: number; ranges: [number, number][] }
  >();
  const out: Line[] = [],
    diagonals = new Set<string>();
  for (const line of lines) {
    const [op, x, y, u, v] = line;
    if (op !== "Cut") {
      out.push(line);
      continue;
    }
    if (x !== u && y !== v) {
      const key = (x < u ? [x, y, u, v] : [u, v, x, y]).join();
      if (!diagonals.has(key)) out.push(line);
      diagonals.add(key);
      continue;
    }
    const vertical = x === u,
      c = vertical ? x : y,
      key = String(vertical) + c;
    const [a, b] = vertical ? [y, v] : [x, u];
    if (!groups.has(key)) groups.set(key, { vertical, c, ranges: [] });
    groups.get(key)!.ranges.push([Math.min(a, b), Math.max(a, b)]);
  }
  for (const { vertical, c, ranges } of Array.from(groups.values())) {
    const merged: [number, number][] = [];
    for (const [a, b] of ranges.sort((a, b) => a[0] - b[0])) {
      const last = merged.at(-1);
      if (last && a <= last[1]) last[1] = Math.max(last[1], b);
      else merged.push([a, b]);
    }
    for (const [a, b] of merged)
      out.push(vertical ? ["Cut", c, a, c, b] : ["Cut", a, c, b, c]);
  }
  return out;
}
