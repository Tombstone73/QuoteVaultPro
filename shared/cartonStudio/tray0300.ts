// Physical inches, bottom-left origin. Provisional measurements from two pairs.
export type Point = [number, number];
export type Path = {
  op: "Cut" | "Crease";
  points: [Point, Point] | [Point, Point, Point, Point];
};
export const titanSample = {
  baseSpanExtra: 0.125,
  lidSpanIncrease: 0.3125,
  baseWallExtra: 0.0625,
  lidWallExtra: 0.1875,
  tabSetback: 0.125,
  tabTaper: 0.0625,
  cornerRadius: 0.0625,
};
export function tray0300(
  size: { length: number; width: number; height: number; lidHeight?: number },
  profile = titanSample,
) {
  const { length, width, height, lidHeight = height } = size;
  const {
    baseSpanExtra,
    lidSpanIncrease,
    baseWallExtra,
    lidWallExtra,
    tabSetback,
    tabTaper,
    cornerRadius: r,
  } = profile;
  if (
    ![length, width, height, lidHeight, r, lidSpanIncrease, tabSetback].every(
      (v) => Number.isFinite(v) && v > 0,
    ) ||
    ![baseSpanExtra, baseWallExtra, lidWallExtra, tabTaper].every(
      (v) => Number.isFinite(v) && v >= 0,
    )
  ) {
    throw Error("Invalid dimensions or allowances.");
  }
  function make(lid: boolean) {
    const extra = baseSpanExtra + (lid ? lidSpanIncrease : 0);
    const spanX = length + extra,
      spanY = width + extra;
    const wall = lid ? lidHeight + lidWallExtra : height + baseWallExtra;
    const w = spanX + 2 * wall,
      h = spanY + 2 * wall;
    // End tabs turn along the length of the long walls, not across the width.
    if (
      wall <= Math.max(r, tabSetback + tabTaper) ||
      spanX <= 2 * r ||
      spanX <= 2 * wall
    ) {
      throw Error(
        "Corner relief or opposing tabs require review for these dimensions.",
      );
    }
    const paths: Path[] = [];
    for (const sx of [-1, 1]) {
      const x = sx === 1 ? wall : w - wall;
      const outerX = sx === 1 ? 0 : w;
      paths.push(
        {
          op: "Cut",
          points: [
            [outerX, wall],
            [outerX, h - wall],
          ],
        },
        {
          op: "Crease",
          points: [
            [x, wall],
            [x, h - wall],
          ],
        },
      );
      for (const sy of [-1, 1]) {
        const y = sy === 1 ? wall : h - wall;
        // Local axes point into the floor. Preserve the half-panel splits in the reference.
        const p = (u: number, v: number): Point => [x + sx * u, y + sy * v];
        const line = (op: Path["op"], a: Point, b: Point) =>
          paths.push({ op, points: [a, b] });
        line("Crease", p(-wall, 0), p(-tabSetback, 0));
        line("Crease", p(r, 0), [w / 2, y]);
        line("Cut", p(-wall, 0), p(-wall, -wall));
        line("Cut", p(-wall, -wall), p(-tabSetback - tabTaper, -wall));
        line("Cut", p(-tabSetback - tabTaper, -wall), p(-tabSetback, 0));
        line("Cut", p(-tabSetback, 0), p(0, 0));
        // Mirrored cubic controls measured in the Esko PDFs, normalized by radius.
        const tangent = r * 0.55408,
          drift = r * 0.00176;
        paths.push({
          op: "Cut",
          points: [
            p(0, 0),
            p(tangent, -drift),
            p(r - drift, -r + tangent),
            p(r, -r),
          ],
        });
        line("Cut", p(r, -r), p(r, -wall));
        line("Cut", p(r, -wall), [w / 2, y - sy * wall]);
      }
    }
    return {
      part: lid ? "lid" : "base",
      width: w,
      height: h,
      spanX,
      spanY,
      wall,
      paths,
    };
  }
  return { base: make(false), lid: make(true) };
}
