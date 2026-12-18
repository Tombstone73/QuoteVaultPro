import { rounded, type Page, type Line, type Cubic } from "../shared";
import { integrate } from "../measures";

export type Point = [number, number];
export type Edge = "front" | "right" | "back" | "left";
export type Face = {
  span: number;
  cut: (...points: Point[]) => void;
  fold: (a: Point, b: Point) => void;
  arc: (a: Point, b: Point, c: Point, d: Point) => void;
};

// Local u runs counterclockwise around a panel, v extends out of it.
// All outer cuts run in order. Interior punches wind the opposite way.
export function panel(length: number, width: number, tolerance: number) {
  const lines: Line[] = [],
    cubics: Cubic[] = [];
  function face(side: Edge): Face {
    const point = ([u, v]: Point): Point => {
      const [x, y] =
        side === "front"
          ? [u, -v]
          : side === "right"
            ? [length + v, u]
            : side === "back"
              ? [length - u, width + v]
              : [-v, width - u];
      return [rounded(x), rounded(y)];
    };
    function add(kind: Line[0], p: Point, q: Point) {
      const a = point(p),
        b = point(q);
      if (Math.hypot(a[0] - b[0], a[1] - b[1]) < tolerance - 1e-9)
        throw Error(
          "A cut or fold falls below machine tolerance. Check the board and relief.",
        );
      lines.push([kind, ...a, ...b]);
    }
    return {
      span: side === "front" || side === "back" ? length : width,
      cut: (...points) => {
        for (let i = 1; i < points.length; i++)
          add("Cut", points[i - 1], points[i]);
      },
      fold: (a, b) => add("Crease", a, b),
      arc: (a, b, c, d) =>
        cubics.push([
          "Cut",
          ...point(a),
          ...point(b),
          ...point(c),
          ...point(d),
        ]),
    };
  }
  function finish() {
    const points: Point[] = lines.flatMap(([, x, y, u, v]): Point[] => [
      [x, y],
      [u, v],
    ]);
    const xs = points.map((p) => p[0]),
      ys = points.map((p) => p[1]);
    const left = Math.min(...xs),
      bottom = Math.min(...ys);
    const move = (x: number, y: number): Point => [
      rounded(x - left),
      rounded(y - bottom),
    ];
    const page: Page = {
      width: rounded(Math.max(...xs) - left),
      height: rounded(Math.max(...ys) - bottom),
      lines: lines.map(([op, x, y, u, v]) => [
        op,
        ...move(x, y),
        ...move(u, v),
      ]),
    };
    if (cubics.length)
      page.cubics = cubics.map(([op, x, y, a, b, c, d, u, v]) => [
        op,
        ...move(x, y),
        ...move(a, b),
        ...move(c, d),
        ...move(u, v),
      ]);
    // Green's theorem before shared cuts are unioned.
    let area = 0;
    const balance = new Map<string, number>();
    function edge(x: number, y: number, u: number, v: number) {
      const a = x + "," + y,
        b = u + "," + v;
      if (balance.has(a))
        throw Error("Branched closure. Check the relief and flap depths.");
      balance.set(a, 1);
      return b;
    }
    const ends: string[] = [];
    for (const [op, x, y, u, v] of page.lines)
      if (op === "Cut") {
        ends.push(edge(x, y, u, v));
        area += ((x + u) * (v - y)) / 2;
      }
    for (const c of page.cubics ?? []) {
      ends.push(edge(c[1], c[2], c[7], c[8]));
      area += integrate(c, true);
    }
    for (const b of ends)
      if (!balance.delete(b)) throw Error("Open folder cut.");
    if (!(area > 0 && area <= page.width * page.height + 1e-7))
      throw Error("Invalid folder outline.");
    return { ...page, area: rounded(area) };
  }
  return { face, finish };
}

export function score(f: Face, v: number, inset = 0) {
  f.fold([inset, v], [f.span - inset, v]);
}
export function mirror(f: Face, points: Point[]): Point[] {
  return points
    .slice()
    .reverse()
    .map(([x, y]) => [f.span - x, y]);
}
// Trace a symmetric panel with optional shoulders and an end bevel.
export function cap(
  f: Face,
  edge: Point[],
  tip: number,
  bevel: number,
  inset = 0,
) {
  const side: Point[] = [...edge, [inset, tip - bevel], [inset + bevel, tip]];
  f.cut(...side, ...mirror(f, side));
}
export function flap(f: Face, runs: number[], relief: number) {
  let tip = 0;
  for (const run of runs) {
    score(f, tip);
    tip += run;
  }
  cap(f, [[0, 0]], tip, relief);
}
export function slot(f: Face, center: number, span: number, depth: number) {
  const l = center - span / 2,
    r = center + span / 2;
  f.cut([l, 0], [l, -depth], [r, -depth], [r, 0], [l, 0]);
}
export function roll(
  f: Face,
  wall: number,
  bridge: number,
  inside: number,
  locks: number,
  tab: number,
  bite: number,
  play: number,
  relief: number,
) {
  const top = wall + bridge,
    tip = top + inside;
  score(f, wall, relief);
  score(f, top, relief);
  const side: Point[] = [
    [0, 0],
    [relief, relief],
    [relief, tip],
  ];
  f.cut(...side);
  let last = 0,
    x = relief;
  for (let i = 0; i < locks; i++) {
    const center = ((i + 0.5) * f.span) / locks,
      half = tab / 2;
    const l = center - half,
      r = center + half;
    f.fold([last, 0], [l - play, 0]);
    slot(f, center, tab + 2 * play, bridge + bite / 2 + play);
    last = r + play;
    f.cut(
      [x, tip],
      [l, tip],
      [l + play, tip + bite],
      [r - play, tip + bite],
      [r, tip],
    );
    x = r;
  }
  f.fold([last, 0], [f.span, 0]);
  f.cut([x, tip], ...mirror(f, side));
}
export function wing(
  f: Face,
  y: number,
  h: number,
  depth: number,
  relief: number,
  inset = 0,
): Point[] {
  const a = y + relief,
    b = y + h - relief;
  for (const u of [inset, f.span - inset]) f.fold([u, a], [u, b]);
  return [
    [inset, a],
    [inset - depth, a + relief],
    [inset - depth, b - relief],
    [inset, b],
  ];
}

// Round the leading edges of literature mailers to ease insertion.
// Construct one side, then reflect and reverse the winding of every path.
export function tuckLid(
  f: Face,
  shoulder: Point[],
  inset: number,
  wall: number,
  cover: number,
  dust: number,
  tuck: number,
  r: number,
) {
  const a = wall + r,
    b = wall + cover - r,
    v = wall + cover;
  const outer = inset - dust;
  const k = 0.55228474983;
  const arc = (p: Point, c: Point, d: Point, q: Point) => {
    f.arc(p, c, d, q);
    const [i, j, l, m] = mirror(f, [p, c, d, q]);
    f.arc(i, j, l, m);
  };
  const cut = (...points: Point[]) => {
    f.cut(...points);
    f.cut(...mirror(f, points));
  };
  score(f, v, inset);
  for (const u of [inset, f.span - inset]) f.fold([u, a], [u, b]);
  const radius = Math.min(dust / 3, (b - a) / 4, 3 * r);
  cut(...shoulder, [inset, a], [outer + radius, a]);
  arc(
    [outer + radius, a],
    [outer + (1 - k) * radius, a],
    [outer, a + (1 - k) * radius],
    [outer, a + radius],
  );
  cut([outer, a + radius], [outer, b - radius]);
  arc(
    [outer, b - radius],
    [outer, b - (1 - k) * radius],
    [outer + (1 - k) * radius, b],
    [outer + radius, b],
  );
  const tip = v + tuck,
    round = Math.min(3 * r, tuck / 3, (f.span - 2 * inset) / 4);
  cut([outer + radius, b], [inset, b], [inset, tip - round]);
  arc(
    [inset, tip - round],
    [inset, tip - (1 - k) * round],
    [inset + (1 - k) * round, tip],
    [inset + round, tip],
  );
  f.cut([inset + round, tip], [f.span - inset - round, tip]);
}
