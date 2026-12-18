import {
  consolidate,
  dimensions,
  slotted,
  jointBlank,
  engineVersion,
  validate,
  type Blank,
} from "./geometry";
import {
  rounded,
  isFolder,
  folderStyles,
  type Cubic,
  isJoint,
  type Design,
  type Snapshot,
  type Page,
  type Line,
} from "./shared";

import { folderBlank } from "./folders/generate";
import { planTrays, priceTrays } from "./trayPlan";
export interface Layout {
  sheet: Page | null;
  count: number;
  rotated: boolean;
  warning: string;
}
export type Nester = (blank: Blank, d: Design) => Layout;
export const grid: Nester = (blank, d) => {
  const { sheetWidth: X, sheetHeight: Y, margin } = d;
  // Unshared Center Joint blanks have a one-caliper gap, with no slot geometry.
  const gap = d.commonLine ? 0 : (d.clearance ?? d.slot ?? d.caliper);
  function candidate(rotated: boolean) {
    const w = rotated ? blank.height : blank.width,
      h = rotated ? blank.width : blank.height;
    const fit = (size: number, span: number) =>
      Math.max(0, Math.floor((size - 2 * margin + gap + 1e-10) / (span + gap)));
    const nx = fit(X, w),
      ny = fit(Y, h);
    return { rotated, w, h, nx, ny, count: nx * ny };
  }
  const allowed =
    d.orientation === "Auto" ? [false, true] : [d.orientation === "X"];
  const { rotated, w, h, nx, ny, count } = allowed
    .map(candidate)
    .sort((a, b) => b.count - a.count)[0];
  if (!count || count > 500)
    return {
      sheet: null,
      count: 0,
      rotated,
      warning: count
        ? "Layout exceeds 500 cartons per sheet."
        : "No fit. Check sheet dimensions, margins and flute direction or switch to Blank.",
    };
  const left = d.preserveRemnant ? margin : (X - nx * w - (nx - 1) * gap) / 2;
  const bottom = d.preserveRemnant ? margin : (Y - ny * h - (ny - 1) * gap) / 2;
  const lines: Line[] = [],
    cubics: Cubic[] = [];
  for (let i = 0; i < nx; i++)
    for (let j = 0; j < ny; j++) {
      const ox = left + i * (w + gap),
        oy = bottom + j * (h + gap);
      const place = (x: number, y: number): [number, number] =>
        rotated
          ? [rounded(ox + blank.height - y), rounded(oy + x)]
          : [rounded(ox + x), rounded(oy + y)];
      for (const [op, x, y, u, v] of blank.lines)
        lines.push([op, ...place(x, y), ...place(u, v)]);
      for (const [op, x, y, a, b, c, e, u, v] of blank.cubics ?? [])
        cubics.push([
          op,
          ...place(x, y),
          ...place(a, b),
          ...place(c, e),
          ...place(u, v),
        ]);
    }
  return {
    count,
    rotated,
    sheet: {
      width: X,
      height: Y,
      lines: consolidate(lines),
      ...(cubics.length ? { cubics } : {}),
    },
    warning: "",
  };
};
export function manufacture(input: Design, nest: Nester = grid): Snapshot {
  const design = validate(input);
  if (design.style === "0300") return planTrays(design);
  const { raw, structure } = isFolder(design.style)
    ? folderBlank(design)
    : isJoint(design.style)
      ? jointBlank(design)
      : (() => {
          const structure = dimensions(design);
          return { raw: slotted(design, structure), structure };
        })();
  const { sheet, count, rotated, warning } = nest(raw, design);
  const cartons = Math.ceil(design.quantity / design.pieces),
    sheets = count ? Math.ceil(cartons / count) : 0,
    total = rounded(sheets * design.cost);
  return {
    schemaVersion: 1,
    ...(isFolder(design.style)
      ? { category: folderStyles[design.style].family, fefco: design.style }
      : isJoint(design.style)
        ? { category: "Center Joint" as const }
        : { category: "Standard Boxes" as const, fefco: design.style }),
    units: "in",
    engineVersion: isFolder(design.style)
      ? "folders/1.0.0"
      : isJoint(design.style)
        ? "center-joint/1.0.0"
        : engineVersion,
    design,
    structure,
    blank: {
      width: raw.width,
      height: raw.height,
      lines: consolidate(raw.lines),
      ...(raw.cubics?.length ? { cubics: raw.cubics } : {}),
    },
    sheet,
    warning: [
      warning,
      design.folder
        ? "Provisional 04-series fit. Trial fold this board and check the usable inside size and closure."
        : "",
      design.centerJoint?.calibration === "Provisional"
        ? "Provisional folded allowances. Check the tightest corners, height under returns and center seam on this board."
        : "",
    ]
      .filter(Boolean)
      .join(" "),
    metrics: {
      yield: count,
      utilization:
        (100 * count * raw.area) / (design.sheetWidth * design.sheetHeight),
      rotated,
      cartons,
      sheets,
      total,
      perCarton: total / cartons,
    },
  };
}
import { sameStructure } from "./shared";
export function reprice(snapshot: Snapshot, input: Design): Snapshot {
  const design = validate(input);
  if (!sameStructure(snapshot.design, design))
    throw Error("Structural change requires a new calculation.");
  if (snapshot.plan) return priceTrays({ ...snapshot, design });
  const cartons = Math.ceil(design.quantity / design.pieces),
    count = snapshot.metrics.yield,
    sheets = count ? Math.ceil(cartons / count) : 0,
    total = rounded(sheets * design.cost);
  return {
    ...snapshot,
    design,
    metrics: {
      ...snapshot.metrics,
      cartons,
      sheets,
      total,
      perCarton: total / cartons,
    },
  };
}
