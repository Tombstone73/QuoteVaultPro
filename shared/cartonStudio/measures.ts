import { rounded, type Page, type Operation, type Cubic } from "./shared";
// Gauss-Legendre integrates x dy exactly for a cubic (degree five).
// Subdivide only for length measurement. No flattening in any manufacturing file.
export function integrate(c: Cubic, area: boolean) {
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

// Measure the clear stock beyond the actual paths, including saved layouts.
// Top and right strips overlap at the corner, so report only the larger one.
export function largestEdgeStrip(sheet: Page) {
  let maxX = 0;
  let maxY = 0;
  for (const [, x, y, u, v] of sheet.lines) {
    maxX = Math.max(maxX, x, u);
    maxY = Math.max(maxY, y, v);
  }
  for (const [, x, y, a, b, c, d, u, v] of sheet.cubics ?? []) {
    maxX = Math.max(maxX, x, a, c, u);
    maxY = Math.max(maxY, y, b, d, v);
  }
  const top = rounded(sheet.height - maxY);
  const right = rounded(sheet.width - maxX);
  return top * sheet.width >= right * sheet.height
    ? { edge: "Top", width: sheet.width, height: top }
    : { edge: "Right", width: right, height: sheet.height };
}

export function stats(page: Page, op: Operation) {
  const curves = (page.cubics ?? []).filter((c) => c[0] === op);
  const paths = page.lines.filter((line) => line[0] === op);
  return {
    count: paths.length + curves.length,
    inches:
      curves.reduce((n, c) => n + cubicLength(c), 0) +
      paths.reduce((sum, [, x, y, u, v]) => sum + Math.hypot(u - x, v - y), 0),
  };
}
