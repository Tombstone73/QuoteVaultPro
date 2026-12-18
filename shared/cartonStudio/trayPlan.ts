import { tray0300 } from "./tray0300";
import { adaptTray, placeTray } from "./curves";
import {
  rounded,
  type Design,
  type Page,
  type Snapshot,
  type TrayPart,
  type TrayPlan,
} from "./shared";

type Group = {
  part: TrayPart;
  nx: number;
  ny: number;
  rotated: boolean;
  w: number;
  h: number;
};
const count = (g: Group) => g.nx * g.ny;
const up = (g?: Group) => (g ? count(g) : 0);
type Mixed = { base: Group; lid: Group; columns: boolean; sets: number };

function layouts(d: Design, base: TrayPart, lid: TrayPart, gap: number) {
  const x = d.sheetWidth - 2 * d.margin,
    y = d.sheetHeight - 2 * d.margin;
  const fit = (available: number, size: number) =>
    Math.max(0, Math.floor((available + gap + 1e-10) / (size + gap)));
  const choices =
    d.orientation === "Auto" ? [false, true] : [d.orientation === "X"];
  const grid = (part: TrayPart, rotated: boolean): Group => {
    const w = rotated ? part.height : part.width,
      h = rotated ? part.width : part.height;
    return { part, nx: fit(x, w), ny: fit(y, h), rotated, w, h };
  };
  function singles(part: TrayPart) {
    return choices
      .map((r) => grid(part, r))
      .filter((g) => count(g) > 0 && count(g) <= 500)
      .sort((a, b) => count(b) - count(a))[0] as Group | undefined;
  }
  // Try full rows and full columns, keeping each sheet on one flute axis.
  function mixed() {
    let best: Mixed | undefined;
    for (const rotated of choices) {
      const b = grid(base, rotated),
        l = grid(lid, rotated);
      if (!count(b) || !count(l)) continue;
      for (const columns of [false, true]) {
        const axis = columns ? "nx" : "ny",
          span = columns ? "w" : "h";
        for (let i = 1; i <= Math.min(499, b[axis]); i++) {
          const j = fit((columns ? x : y) - i * (b[span] + gap), l[span]);
          if (!j) break;
          const bg = { ...b, [axis]: i },
            lg = { ...l, [axis]: j };
          const sets = Math.min(count(bg), count(lg));
          if (count(bg) + count(lg) > 500) continue;
          if (
            !best ||
            sets > best.sets ||
            (sets === best.sets &&
              count(bg) + count(lg) < count(best.base) + count(best.lid))
          )
            best = { base: bg, lid: lg, columns, sets };
        }
      }
    }
    return best;
  }
  return { base: singles(base), lid: singles(lid), mix: mixed() };
}
function sheet(d: Design, gap: number, groups: Group[], columns = false): Page {
  const page: Page = { width: d.sheetWidth, height: d.sheetHeight, lines: [] };
  function extent(axis: "nx" | "ny") {
    const spans = groups.map(
      (g) => g[axis] * (g[axis === "nx" ? "w" : "h"] + gap) - gap,
    );
    return (axis === "nx") === columns
      ? spans.reduce((a, b) => a + gap + b)
      : Math.max(...spans);
  }
  let left = d.preserveRemnant ? d.margin : (page.width - extent("nx")) / 2;
  let bottom = d.preserveRemnant ? d.margin : (page.height - extent("ny")) / 2;
  for (const { part, nx, ny, w, h, rotated } of groups) {
    for (let i = 0; i < nx; i++)
      for (let j = 0; j < ny; j++)
        placeTray(
          page,
          part,
          left + i * (w + gap),
          bottom + j * (h + gap),
          rotated,
        );
    if (columns) left += nx * (w + gap);
    else bottom += ny * (h + gap);
  }
  return page;
}
export function priceTrays(s: Snapshot): Snapshot {
  const { design: d, components, plan } = s;
  if (!plan || !components) throw Error("Missing tray components.");
  const cartons = Math.ceil(d.quantity / d.pieces);
  const { basesPerSheet: b, lidsPerSheet: l, type } = plan;
  const runs = (yieldCount: number) =>
    yieldCount ? Math.ceil(cartons / yieldCount) : 0;
  const mixedSheets = type === "Mixed" ? runs(Math.min(b, l)) : 0;
  const baseSheets = type === "Mixed" ? 0 : runs(b),
    lidSheets = type === "Mixed" ? 0 : runs(l);
  const sheets = baseSheets + lidSheets + mixedSheets;
  const bases = b * (baseSheets + mixedSheets),
    lids = l * (lidSheets + mixedSheets);
  const netArea = rounded(
    bases * components.base.area + lids * components.lid.area,
  );
  const stockArea = rounded(sheets * d.sheetWidth * d.sheetHeight);
  const total = rounded(sheets * d.cost);
  return {
    ...s,
    plan: {
      ...plan,
      sets: Math.min(bases, lids),
      mixedSheets,
      baseSheets,
      lidSheets,
      stockArea,
      netArea,
    },
    metrics: {
      ...s.metrics,
      cartons,
      sheets,
      total,
      perCarton: total / cartons,
      utilization: stockArea ? (100 * netArea) / stockArea : 0,
    },
  };
}
export function planTrays(d: Design): Snapshot {
  if (!d.tray) throw Error("Select a tray profile.");
  const { profile, lidHeight, planning, gap } = d.tray;
  const tol = d.machine.tolerance;
  if (Math.min(gap, profile.cornerRadius, profile.tabSetback) < tol)
    throw Error("Gap, relief and tab setback must meet machine tolerance.");
  const pair = tray0300(
    {
      length: d.length,
      width: d.width,
      height: d.height,
      lidHeight: lidHeight ?? d.height,
    },
    profile,
  );
  const base = adaptTray(pair.base, tol),
    lid = adaptTray(pair.lid, tol);
  const options = layouts(d, base, lid, gap);
  const { mix } = options;
  let b = options.base,
    l = options.lid;
  // Auto compares long-run sets per sheet so changing order size preserves saved layouts.
  const separateRate = b && l ? 1 / (1 / count(b) + 1 / count(l)) : 0;
  const type: TrayPlan["type"] =
    planning === "Auto"
      ? mix && mix.sets >= separateRate
        ? "Mixed"
        : "Separate"
      : planning;
  let first: Page | null = null,
    second: Page | undefined;
  if (type === "Mixed") {
    b = mix?.base;
    l = mix?.lid;
    if (mix) first = sheet(d, gap, [mix.base, mix.lid], mix.columns);
  } else if (type === "Separate") {
    if (b && l) {
      first = sheet(d, gap, [b]);
      second = sheet(d, gap, [l]);
    } else {
      b = undefined;
      l = undefined;
    }
  } else if (type === "Base") {
    l = undefined;
    if (b) first = sheet(d, gap, [b]);
  } else {
    b = undefined;
    if (l) first = sheet(d, gap, [l]);
  }
  const warning =
    (first
      ? ""
      : "No fit within margins and flute direction or more than 500 parts per sheet. Check sheet settings. ") +
    "Provisional 0300 allowances. Trial fold both parts and verify lid fit.";
  return priceTrays({
    schemaVersion: 1,
    engineVersion: "tray-0300/1.0.0",
    category: "Trays",
    fefco: "0300",
    units: "in",
    design: d,
    components: { base, lid },
    blank: type === "Lid" ? lid : base,
    sheet: first,
    ...(second ? { lidSheet: second } : {}),
    plan: {
      type,
      basesPerSheet: up(b),
      lidsPerSheet: up(l),
      lidRotated: !!l?.rotated,
      sets: 0,
      stockArea: 0,
      netArea: 0,
      mixedSheets: 0,
      baseSheets: 0,
      lidSheets: 0,
    },
    structure: { baseWall: base.wall, lidWall: lid.wall },
    warning,
    metrics: {
      yield:
        type === "Base"
          ? up(b)
          : type === "Lid"
            ? up(l)
            : Math.min(up(b), up(l)),
      rotated: !!(b ?? l)?.rotated,
      utilization: 0,
      cartons: 0,
      sheets: 0,
      total: 0,
      perCarton: 0,
    },
  });
}
