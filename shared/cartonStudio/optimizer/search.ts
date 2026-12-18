import { rounded, type Page } from "../shared";
import {
  edges,
  exterior,
  orient,
  type Point,
  type Stock,
  type Shape,
  type Placement,
} from "./contours";
type Row = { shape: Shape; points: Point[]; width: number; height: number };
function row(shape: Shape, swap: boolean): Row {
  // Thin only the pitch proposal on long curved ears. Keep every straight
  // vertex. render() validates candidates with the complete collision mesh.
  let vertices = shape.polygon;
  if (
    vertices.length > 200 &&
    [2, 6].includes(shape.page.cubics?.length ?? 0)
  ) {
    const ends = new Set(
      shape.page.lines.flatMap(([, x, y, u, v]) =>
        [
          [x, y],
          [u, v],
        ].map(([a, b]) => {
          const { width: w, height: h } = shape.page;
          const pair =
            shape.angle === 0
              ? [a, b]
              : shape.angle === 90
                ? [h - b, a]
                : shape.angle === 180
                  ? [w - a, h - b]
                  : [b, w - a];
          return pair.map(rounded).join();
        }),
      ),
    );
    const stride = Math.ceil(vertices.length / 32);
    vertices = vertices.filter(
      (p, i) => i % stride === 0 || ends.has(p.join()),
    );
  }
  return swap
    ? {
        shape,
        points: vertices.map(([x, y]) => [y, x]),
        width: shape.h,
        height: shape.w,
      }
    : { shape, points: vertices, width: shape.w, height: shape.h };
}
// Upper boundary of the translational obstacle at a fixed horizontal offset.
// The maximum of two linear spans occurs at a vertex or strip boundary.
// The square gap envelope is conservative at diagonals.
export function pitch(a: Point[], b: Point[], offset: number, gap: number) {
  let value = 0;
  function sample(p: Point[], q: Point[], shift: number, sign: number) {
    const e = edges(q);
    for (const [x, y] of p)
      for (const [[u, v], [w, h]] of e) {
        const l = Math.max(x - shift - gap, Math.min(u, w)),
          r = Math.min(x - shift + gap, Math.max(u, w));
        if (l > r + 1e-10) continue;
        if (u === w) value = Math.max(value, sign * (y - v), sign * (y - h));
        else
          for (const t of [l, r])
            value = Math.max(
              value,
              sign * (y - v - ((t - u) * (h - v)) / (w - u)),
            );
      }
  }
  sample(a, b, offset, 1);
  sample(b, a, -offset, -1);
  return Math.ceil((value + gap - 1e-11) * 1e9) / 1e9;
}
function offsets(a: Row, b: Row, span: number, gap: number, deep: boolean) {
  const width = a.width + gap;
  const choices = new Set([0, rounded(width / 2), rounded(span - b.width)]);
  if (deep) {
    const xs = (r: Row) =>
      Array.from(new Set(r.points.map((p) => p[0])))
        .sort((x, y) => x - y)
        .slice(0, 18);
    for (const x of xs(a))
      for (const u of xs(b)) {
        for (const g of [-gap, gap])
          choices.add(rounded((x - u + g + 2 * width) % width));
      }
  }
  return Array.from(choices)
    .filter((n) => n >= 0 && n + b.width <= span + 1e-10)
    .slice(0, deep ? 18 : 3);
}
type Offer = (placements: Placement[]) => void;
// Generic repeated rows. Alternate shapes can be other parts or half-turns.
// Every prospective winner is rechecked independently by render().
export function patterns(
  pages: Page[],
  stock: Stock,
  deep: boolean,
  offer: Offer,
) {
  const { margin, gap, orientation } = stock;
  const angles =
    orientation === "Auto"
      ? [0, 90, 180, 270]
      : orientation === "X"
        ? [90, 270]
        : [0, 180];
  const variants = pages.map((p, i) => {
    const loop = exterior(p);
    return angles.map((angle) => orient(p, i, angle, loop));
  });
  let operations = 0;
  const seen = new Set<string>();
  function emit(arr: Placement[]) {
    if (!arr.length || arr.length > 500) return;
    const key = arr
      .map((p) => [p.shape.part, p.shape.angle, p.x, p.y].join())
      .join("|");
    if (seen.has(key)) return;
    seen.add(key);
    offer(arr);
  }
  for (const swap of [false, true]) {
    const w = (swap ? stock.height : stock.width) - 2 * margin,
      h = (swap ? stock.width : stock.height) - 2 * margin;
    const pos = (r: Row, x: number, y: number) => ({
      shape: r.shape,
      x: rounded(margin + (swap ? y : x)),
      y: rounded(margin + (swap ? x : y)),
    });
    const fit = (width: number, span: number) =>
      Math.min(501, Math.floor((span + gap + 1e-10) / (width + gap)));
    const fill = (r: Row, x: number, y: number, n: number) => {
      return Array.from({ length: n }, (_, i) =>
        pos(r, x + i * (r.width + gap), y),
      );
    };
    for (const shapes of variants)
      for (const first of shapes) {
        const a = row(first, swap);
        if (a.width > w || a.height > h) continue;
        for (const group of variants)
          for (const second of group) {
            const b = row(second, swap);
            if (
              b.width > w ||
              b.height > h ||
              (!deep && first.angle % 180 !== second.angle % 180)
            )
              continue;
            // A vertical or horizontal shelf split allows unequal part yields and
            // different permitted orientations on stock with no locked flute.
            const nx = fit(a.width, w),
              ny = fit(a.height, h),
              mx = fit(b.width, w);
            if (
              first !== second &&
              (first.part !== second.part ||
                first.angle % 180 !== second.angle % 180)
            ) {
              for (let n = 1; n <= Math.min(ny, deep ? 40 : 12); n++) {
                const m = fit(b.height, h - n * (a.height + gap));
                if (m <= 0 || nx * n + mx * m > 500) continue;
                const items: Placement[] = [];
                for (let j = 0; j < n; j++)
                  items.push(...fill(a, 0, j * (a.height + gap), nx));
                for (let j = 0; j < m; j++)
                  items.push(
                    ...fill(
                      b,
                      0,
                      n * (a.height + gap) + j * (b.height + gap),
                      mx,
                    ),
                  );
                emit(items);
              }
            }
            if (nx * ny > 500) continue;
            // Avoid repeated quadratic scans on finely subdivided radii. Positive
            // relief clearance and the contour validator still apply to these rows.
            const complexity = a.points.length * b.points.length;
            for (const shift of offsets(a, b, w, gap, deep)) {
              const nb = fit(b.width, w - shift);
              if (nb <= 0) continue;
              let ab = a.height + gap,
                ba = b.height + gap;
              if (
                complexity < (deep ? 50000 : 12000) &&
                operations + complexity * 4 < (deep ? 800000 : 180000)
              ) {
                operations += complexity * 4;
                const buffer = gap + a.shape.error + b.shape.error;
                const adjacent = shift - a.width - gap;
                ab = pitch(a.points, b.points, shift, buffer);
                ba = pitch(b.points, a.points, -shift, buffer);
                if (nx > 1 || shift > a.width + gap) {
                  ab = Math.max(
                    ab,
                    pitch(a.points, b.points, adjacent, buffer),
                  );
                  ba = Math.max(
                    ba,
                    pitch(b.points, a.points, -adjacent, buffer),
                  );
                }
              }
              const step = Math.max(ab + ba, a.height + gap, b.height + gap);
              const items: Placement[] = [];
              for (let j = 0; j < 500 && j * step + a.height <= h + 1e-9; j++) {
                items.push(...fill(a, 0, j * step, nx));
                if (j * step + ab + b.height > h + 1e-9 || items.length > 500)
                  break;
                items.push(...fill(b, shift, j * step + ab, nb));
              }
              emit(items);
            }
          }
      }
  }
}
