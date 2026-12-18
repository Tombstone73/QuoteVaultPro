import { rounded, type Cubic, type Page, type Line } from "../shared";
import { consolidate } from "../geometry";

export type Point = [number, number];
type Edge = [Point, Point];
export const epsilon = 1e-8;
const flatness = 0.00005;
const point = (x: number, y: number): Point => [rounded(x), rounded(y)];
const sub = (a: Point, b: Point) => [a[0] - b[0], a[1] - b[1]] as Point;
const cross = (a: Point, b: Point, c: Point) =>
  (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
function dist(p: Point, a: Point, b: Point) {
  const [x, y] = sub(b, a);
  const t = Math.max(
    0,
    Math.min(1, ((p[0] - a[0]) * x + (p[1] - a[1]) * y) / (x * x + y * y)),
  );
  return Math.hypot(p[0] - a[0] - t * x, p[1] - a[1] - t * y);
}
const mid = (a: Point, b: Point): Point => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
];
// The control hull bounds deviation. These chords never enter the output paths.
function flatten(
  a: Point,
  b: Point,
  c: Point,
  d: Point,
  edges: Edge[],
  depth = 0,
) {
  if (Math.max(dist(b, a, d), dist(c, a, d)) <= flatness) {
    edges.push([a, d]);
    return;
  }
  if (depth >= 12) throw Error("Relief too complex for contour search.");
  const u = mid(a, b),
    v = mid(b, c),
    w = mid(c, d),
    m = mid(u, v),
    n = mid(v, w),
    p = mid(m, n);
  flatten(a, u, m, p, edges, depth + 1);
  flatten(p, n, w, d, edges, depth + 1);
}
export function edges(p: Point[]): Edge[] {
  return p.map((a, i) => [a, p[(i + 1) % p.length]]);
}
function crosses(a: Point, b: Point, c: Point, d: Point) {
  return (
    cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0
  );
}
export function exterior(page: Page) {
  const straight: Edge[] = page.lines
    .filter((l) => l[0] === "Cut")
    .map(([, x, y, u, v]) => [
      [x, y],
      [u, v],
    ]);
  const ends = straight.flat();
  const paths = new Map<string, Edge>();
  function add(a: Point, b: Point) {
    const key = [a.join(), b.join()].sort().join("|");
    if (a.join() === b.join() || paths.has(key))
      throw Error("Duplicate or degenerate cut.");
    paths.set(key, [a, b]);
  }
  // Split T junctions before peeling internal slits (including consolidated runs).
  for (const [a, b] of straight) {
    const between = ends.filter(
      (p) =>
        dist(p, a, b) < 1e-10 && p.join() !== a.join() && p.join() !== b.join(),
    );
    const sorted = Array.from(
      new Map(between.map((p) => [p.join(), p])).values(),
    ).sort((p, q) => Math.hypot(...sub(p, a)) - Math.hypot(...sub(q, a)));
    let prev = a;
    for (const p of [...sorted, b]) {
      add(prev, p);
      prev = p;
    }
  }
  for (const [op, x, y, i, j, k, l, u, v] of page.cubics ?? []) {
    if (op !== "Cut") continue;
    const segments: Edge[] = [];
    flatten([x, y], [i, j], [k, l], [u, v], segments);
    for (const [a, b] of segments) add(a, b);
  }
  const graph = new Map<string, Point[]>();
  for (const [a, b] of Array.from(paths.values())) {
    for (const [p, q] of [
      [a, b],
      [b, a],
    ])
      graph.set(p.join(), [...(graph.get(p.join()) ?? []), q]);
  }
  const leaves = Array.from(graph.keys()).filter(
    (k) => graph.get(k)!.length === 1,
  );
  while (leaves.length) {
    const k = leaves.pop()!,
      near = graph.get(k)?.[0];
    graph.delete(k);
    if (!near) continue;
    const list = graph.get(near.join())!.filter((p) => p.join() !== k);
    graph.set(near.join(), list);
    if (list.length === 1) leaves.push(near.join());
  }
  // Start at a global extreme so a floor lock cannot become the outline.
  const start = Array.from(graph.values())
    .flat()
    .reduce<Point | undefined>(
      (min, p) => (!min || p[0] < min[0] ? p : min),
      undefined,
    );
  if (!start || graph.size > 900) throw Error("No bounded exterior.");
  const polygon: Point[] = [];
  let p: Point = start,
    prev = "";
  do {
    const list = graph.get(p.join());
    if (!list || list.length !== 2 || polygon.length >= graph.size)
      throw Error("Ambiguous outline.");
    polygon.push(p);
    const next = list[0].join() === prev ? list[1] : list[0];
    prev = p.join();
    p = next;
  } while (p.join() !== start.join());
  // Interior punch loops occupy no nestable space. Keep all their cuts,
  // but require them to close, lie strictly inside and avoid every crease.
  if (polygon.length !== graph.size) {
    const outer = new Set(polygon.map((p) => p.join()));
    for (const [key, list] of Array.from(graph.entries())) {
      if (outer.has(key)) continue;
      if (list.length !== 2) throw Error("Invalid internal cutout.");
      const a = list[0];
      const punch = list[1];
      for (const [op, x, y, u, v] of page.lines) {
        if (op !== "Crease") continue;
        const center = key.split(",").map(Number) as Point;
        if (
          crosses(center, punch, [x, y], [u, v]) ||
          dist(mid(center, punch), [x, y], [u, v]) < 1e-9 ||
          dist(mid([x, y], [u, v]), center, punch) < 1e-9
        )
          throw Error("Fold crosses an internal slot.");
      }
      if (intervals(polygon, a[1]).filter((x) => x > a[0]).length % 2 !== 1)
        throw Error("Disconnected outline.");
    }
  }
  const segments = edges(polygon);
  for (const [a, b] of segments)
    for (const [c, d] of segments)
      if (crosses(a, b, c, d)) throw Error("Self-intersecting outline.");
  if (
    Math.abs(segments.reduce((n, [a, b]) => n + cross([0, 0], a, b), 0)) <
    epsilon
  )
    throw Error("Empty outline.");
  // A peeled edge must really be an internal slit. A dangling external
  // cut or a score outside the stock cannot participate in an interlock.
  const inside = (p: Point) => {
    if (segments.some(([u, v]) => dist(p, u, v) < 1e-9)) return true;
    return intervals(polygon, p[1]).filter((x) => x > p[0]).length % 2 === 1;
  };
  for (const [op, x, y, u, v] of page.lines) {
    const a: Point = [x, y],
      b: Point = [u, v],
      m = mid(a, b);
    if (
      !inside(a) ||
      !inside(b) ||
      !inside(m) ||
      segments.some(
        ([p, q]) =>
          crosses(a, b, p, q) || (op === "Crease" && dist(m, p, q) < 1e-10),
      )
    )
      throw Error("Manufacturing path escapes or conflicts with the exterior.");
  }
  return polygon;
}
export type Shape = {
  part: number;
  angle: number;
  w: number;
  h: number;
  polygon: Point[];
  error: number;
  page: Page;
};
export type Placement = { shape: Shape; x: number; y: number };
export function orient(
  page: Page,
  part: number,
  angle: number,
  outline = exterior(page),
): Shape {
  const { width: w, height: h } = page;
  if (![0, 90, 180, 270].includes(angle)) throw Error("Invalid rotation.");
  const rotate = ([x, y]: Point) =>
    angle === 0
      ? point(x, y)
      : angle === 90
        ? point(h - y, x)
        : angle === 180
          ? point(w - x, h - y)
          : point(y, w - x);
  return {
    part,
    angle,
    w: angle % 180 ? h : w,
    h: angle % 180 ? w : h,
    polygon: outline.map(rotate),
    page,
    error: page.cubics?.length ? flatness : 0,
  };
}
function intervals(poly: Point[], y: number) {
  const xs: number[] = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length];
    if (a[1] > y !== b[1] > y)
      xs.push(a[0] + ((y - a[1]) * (b[0] - a[0])) / (b[1] - a[1]));
  }
  return xs.sort((a, b) => a - b);
}
// Independent narrow phase. Reject crossings, close edges and containment,
// including coincident polygons whose boundaries never cross.
export function conflict(a: Placement, b: Placement, gap: number) {
  const dx = rounded(b.x - a.x),
    dy = rounded(b.y - a.y);
  if (
    dx >= a.shape.w + gap - 1e-10 ||
    dy >= a.shape.h + gap - 1e-10 ||
    -dx >= b.shape.w + gap - 1e-10 ||
    -dy >= b.shape.h + gap - 1e-10
  )
    return false;
  const first = a.shape.polygon,
    second = b.shape.polygon.map(([x, y]) => point(x + dx, y + dy));
  const limit = gap + a.shape.error + b.shape.error;
  const es = edges(second);
  for (const [u, v] of edges(first))
    for (const [s, t] of es) {
      if (
        Math.min(u[0], v[0]) > Math.max(s[0], t[0]) + limit ||
        Math.min(s[0], t[0]) > Math.max(u[0], v[0]) + limit ||
        Math.min(u[1], v[1]) > Math.max(s[1], t[1]) + limit ||
        Math.min(s[1], t[1]) > Math.max(u[1], v[1]) + limit
      )
        continue;
      if (
        crosses(u, v, s, t) ||
        (limit > 0 &&
          Math.min(dist(s, u, v), dist(t, u, v), dist(u, s, t), dist(v, s, t)) <
            limit - 1e-10)
      )
        return true;
    }
  const ys = [...first, ...second].map((p) => p[1]).sort((a, b) => a - b);
  for (let i = 1; i < ys.length; i++) {
    if (ys[i] === ys[i - 1]) continue;
    const y = (ys[i] + ys[i - 1]) / 2;
    const l = intervals(first, y),
      r = intervals(second, y);
    for (let j = 0; j < l.length; j += 2)
      for (let k = 0; k < r.length; k += 2)
        if (Math.max(l[j], r[k]) + 1e-10 < Math.min(l[j + 1], r[k + 1]))
          return true;
  }
  return false;
}

// Exact supporting-line keys in integer nanoinches keep near-parallel cuts apart.
export function commonCuts(lines: Line[]) {
  const groups = new Map<string, Edge[]>(),
    rest: Line[] = [];
  for (const l of lines) {
    const [op, x, y, u, v] = l;
    if (op !== "Cut" || x === u || y === v) {
      rest.push(l);
      continue;
    }
    const [a, b] =
      x < u
        ? [
            [x, y],
            [u, v],
          ]
        : [
            [u, v],
            [x, y],
          ];
    const [X, Y, U, V] = [...a, ...b].map((n) => BigInt(Math.round(n * 1e9)));
    const dx = U - X,
      dy = V - Y;
    let g = dx,
      r = dy < BigInt(0) ? -dy : dy;
    while (r) [g, r] = [r, g % r];
    const key = [dx / g, dy / g, (dx * Y - dy * X) / g].join();
    const list = groups.get(key) ?? [];
    list.push([a as Point, b as Point]);
    groups.set(key, list);
  }
  const out = consolidate(rest);
  for (const list of Array.from(groups.values())) {
    let last: Line | undefined;
    for (const [a, b] of list.sort((a, b) => a[0][0] - b[0][0])) {
      if (!last || a[0] > last[3]) {
        last = ["Cut", ...a, ...b];
        out.push(last);
      } else if (b[0] > last[3]) {
        last[3] = b[0];
        last[4] = b[1];
      }
    }
  }
  return out;
}
export type Stock = {
  width: number;
  height: number;
  margin: number;
  gap: number;
  orientation: "X" | "Y" | "Auto";
};
export function render(placed: Placement[], stock: Stock): Page {
  const { width, height, margin, gap, orientation } = stock;
  if (!placed.length || placed.length > 500 || gap < 0 || margin < 0)
    throw Error("Invalid sheet population.");
  const output: Page = { width, height, lines: [] };
  for (let i = 0; i < placed.length; i++) {
    const item = placed[i],
      { shape, x, y } = item;
    const { page, angle, w, h } = shape;
    if (
      orientation !== "Auto" &&
      Boolean(angle % 180) !== (orientation === "X")
    )
      throw Error("Flute direction violation.");
    if (!(
      x >= margin - 1e-10 &&
      y >= margin - 1e-10 &&
      x + w <= width - margin + 1e-10 &&
      y + h <= height - margin + 1e-10
    ))
      throw Error("Outside machine margins.");
    for (let j = 0; j < i; j++)
      if (conflict(item, placed[j], gap))
        throw Error("Overlapping material or inadequate clearance.");
    const place = (u: number, v: number): Point => {
      const p =
        angle === 0
          ? point(x + u, y + v)
          : angle === 90
            ? point(x + w - v, y + u)
            : angle === 180
              ? point(x + w - u, y + h - v)
              : point(x + v, y + h - u);
      if (!(
        p[0] >= x - epsilon &&
        p[0] <= x + w + epsilon &&
        p[1] >= y - epsilon &&
        p[1] <= y + h + epsilon
      ))
        throw Error("Invalid path bounds.");
      return p;
    };
    for (const [op, a, b, c, d] of page.lines)
      output.lines.push([op, ...place(a, b), ...place(c, d)]);
    for (const [op, a, b, c, d, e, f, g, h] of page.cubics ?? []) {
      const path: Cubic = [
        op,
        ...place(a, b),
        ...place(c, d),
        ...place(e, f),
        ...place(g, h),
      ];
      (output.cubics ??= []).push(path);
    }
  }
  if (!gap) output.lines = commonCuts(output.lines);
  return output;
}
