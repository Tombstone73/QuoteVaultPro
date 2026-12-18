import { rounded, type Page } from "./shared";

export type Easel = {
  height: number;
  glue: number;
  angle: number;
  wing: number;
  double?: { backer: number; right: number };
};

// Inches, y up. Fold wings 90° away from the display. In the side view
// the floor is y cos(angle) - x sin(angle) = 0 relative to each hinge.
export function easelBlank({
  height: h,
  glue,
  angle,
  wing,
  double,
}: Easel): Page {
  const back = double ? double.backer : glue;
  const left = double ? wing : 0;
  const right = double ? double.right : wing;
  for (const n of [h, glue, back, wing, right]) {
    if (!Number.isFinite(n) || n < 0.125 || n > 200)
      throw Error(
        "Enter lengths from ⅛ to 200 inches or their metric equivalent.",
      );
  }
  if (!Number.isFinite(angle) || angle < 0 || angle > 45)
    throw Error("Enter a lean between 0° and 45° from vertical.");
  const opening = rounded(back - 2 * glue);
  if (double && opening < 0) throw Error("Backer must fit both glue tabs.");
  if (double && opening > 0 && opening < 0.125)
    throw Error("Allow at least ⅛ inch between tabs or use a solid backer.");
  const slope = Math.tan((angle * Math.PI) / 180);
  const toe = h / 8;
  if (toe < 0.125 || Math.max(left, right) * slope + toe >= h)
    throw Error(
      "Increase height or reduce wing width or lean to keep the foot below the top.",
    );
  const hinge = left + back;
  const width = hinge + right;
  const lines: Page["lines"] = [];
  function loop(points: [number, number][]) {
    points.forEach(([x, y], i) => {
      const [u, v] = points[(i + 1) % points.length];
      lines.push(["Cut", rounded(x), rounded(y), rounded(u), rounded(v)]);
    });
  }
  // The frame leaves full-height glue lands and two bridges. Cutting the
  // window first keeps the stock supported. Equal half-widths give solid stock.
  if (double && opening > 0)
    loop([
      [left + glue, toe],
      [left + glue, h - toe],
      [hinge - glue, h - toe],
      [hinge - glue, toe],
    ]);
  const outline: [number, number][] = [
    [left, 0],
    [hinge, 0],
    [width, right * slope],
    [width, right * slope + toe],
    [hinge, h],
    [left, h],
  ];
  if (double) outline.push([0, left * slope + toe], [0, left * slope]);
  loop(outline);
  if (double)
    lines.push(["Crease", rounded(left), 0, rounded(left), rounded(h)]);
  lines.push(["Crease", rounded(hinge), 0, rounded(hinge), rounded(h)]);
  return { width: rounded(width), height: rounded(h), lines };
}
