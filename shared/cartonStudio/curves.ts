import { rounded, type Cubic, type Page, type TrayPart } from "./shared";
import type { Point, tray0300 } from "./tray0300";

// Gauss-Legendre integrates x dy exactly for a cubic (degree five).
// Subdivide only for length measurement. No flattening in any manufacturing file.
function integrate(c: Cubic, area: boolean) {
  const [, x, y, a, b, u, v, h, k] = c;
  function at(t: number) {
    const s = 1 - t;
    const derivative = (p: number, q: number, r: number, z: number) =>
      3 * (s * s * (q - p) + 2 * s * t * (r - q) + t * t * (z - r));
    const dy = derivative(y, b, v, k);
    if (area)
      return (
        (s * s * s * x +
          3 * s * s * t * a +
          3 * s * t * t * u +
          t * t * t * h) *
        dy
      );
    return Math.hypot(derivative(x, a, u, h), dy);
  }
  const n = area ? 1 : 8;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const mid = (i + 0.5) / n,
      delta = Math.sqrt(0.6) / (2 * n);
    sum += (5 * (at(mid - delta) + at(mid + delta)) + 8 * at(mid)) / (18 * n);
  }
  return sum;
}
export const cubicLength = (c: Cubic) => integrate(c, false);

function cutArea(page: Page) {
  type Edge = { a: string; b: string; integral: number };
  const nodes = new Map<string, Edge[]>();
  const edges = new Set<Edge>();
  function add(a: Point, b: Point, integral: number) {
    const edge = { a: a.join(), b: b.join(), integral };
    edges.add(edge);
    for (const key of [edge.a, edge.b])
      nodes.set(key, [...(nodes.get(key) ?? []), edge]);
  }
  for (const [op, x, y, u, v] of page.lines)
    if (op === "Cut") add([x, y], [u, v], ((x + u) * (v - y)) / 2);
  for (const c of page.cubics ?? [])
    if (c[0] === "Cut") add([c[1], c[2]], [c[7], c[8]], integrate(c, true));
  const start = nodes.keys().next().value;
  if (!start || Array.from(nodes.values()).some((list) => list.length !== 2))
    throw Error("Open or branched tray cut.");
  let area = 0,
    key: string = start;
  do {
    const edge = nodes.get(key)?.find((e) => edges.has(e));
    if (!edge) throw Error("Broken tray outline.");
    edges.delete(edge);
    const forward = key === edge.a;
    area += forward ? edge.integral : -edge.integral;
    key = forward ? edge.b : edge.a;
  } while (key !== start);
  if (
    edges.size ||
    !(Math.abs(area) > 0 && Math.abs(area) < page.width * page.height)
  )
    throw Error("Invalid tray contour.");
  return rounded(Math.abs(area));
}

export function adaptTray(
  part: ReturnType<typeof tray0300>["base"],
  tolerance: number,
): TrayPart {
  const { width, height, wall, spanX, spanY } = part;
  const page: TrayPart = {
    width: rounded(width),
    height: rounded(height),
    wall: rounded(wall),
    spanX: rounded(spanX),
    spanY: rounded(spanY),
    lines: [],
    cubics: [],
    area: 0,
  };
  const seen = new Set<string>();
  for (const { op, points } of part.paths) {
    const p = points.map(([x, y]): Point => [rounded(x), rounded(y)]);
    const a = p[0],
      b = p[p.length - 1];
    const key = [p.flat().join(), p.slice().reverse().flat().join()].sort()[0];
    if (
      seen.has(key) ||
      Math.hypot(b[0] - a[0], b[1] - a[1]) < tolerance - 1e-9 ||
      p.some(
        ([x, y]) => !(x >= 0 && y >= 0 && x <= page.width && y <= page.height),
      )
    )
      throw Error(
        "Check tray dimensions and reliefs against machine tolerance.",
      );
    seen.add(key);
    if (p.length === 2) page.lines.push([op, ...a, ...b]);
    else page.cubics!.push([op, ...a, ...p[1], ...p[2], ...b]);
  }
  page.area = cutArea(page);
  return page;
}
export function placeTray(
  target: Page,
  blank: Page,
  left: number,
  bottom: number,
  rotated: boolean,
) {
  const place = (x: number, y: number): Point =>
    rotated
      ? [rounded(left + blank.height - y), rounded(bottom + x)]
      : [rounded(left + x), rounded(bottom + y)];
  for (const [op, x, y, u, v] of blank.lines)
    target.lines.push([op, ...place(x, y), ...place(u, v)]);
  for (const [op, x, y, a, b, c, d, u, v] of blank.cubics ?? [])
    (target.cubics ??= []).push([
      op,
      ...place(x, y),
      ...place(a, b),
      ...place(c, d),
      ...place(u, v),
    ]);
}
