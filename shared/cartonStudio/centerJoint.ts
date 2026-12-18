// Inch coordinates, bottom-left origin. Assembly is independent of board name.
// These presets reproduce two flat samples. Verify folded clearances on real stock.
export type CenterJointSettings = {
  baseLengthExtra: number;
  baseWidthExtra: number;
  endWallExtra: number;
  coverWallExtra: number;
  endReturn: number;
  endInset: number;
  shoulderRise: number;
  shoulderRun: number;
  jointGap: number;
  dust: null | { reach: number; recess: number };
};

export const referenceWithoutDust: CenterJointSettings = {
  baseLengthExtra: 0.125,
  baseWidthExtra: 0.125,
  endWallExtra: 0.125,
  coverWallExtra: 0.25,
  endReturn: 2,
  endInset: 0.0625,
  shoulderRise: 0,
  shoulderRun: 0,
  jointGap: 0,
  dust: null,
};

export const referenceWithDust: CenterJointSettings = {
  ...referenceWithoutDust,
  shoulderRise: 0.125,
  shoulderRun: 0.0625,
  dust: { reach: 5, recess: 0.0625 },
};

type Point = [number, number];
import type { Line as Segment } from "./shared";
import type { Blank } from "./geometry";

export function centerJoint(
  inside: { length: number; width: number; height: number },
  profile: CenterJointSettings,
): Blank {
  const { length, width, height } = inside;
  const { dust, shoulderRise, shoulderRun, endInset, endReturn, jointGap } =
    profile;
  const settings = [
    profile.baseLengthExtra,
    profile.baseWidthExtra,
    profile.endWallExtra,
    profile.coverWallExtra,
    endReturn,
    endInset,
    shoulderRise,
    shoulderRun,
    jointGap,
    ...(dust ? [dust.reach, dust.recess] : []),
  ];
  if (
    ![length, width, height].every((n) => Number.isFinite(n) && n > 0) ||
    !settings.every((n) => Number.isFinite(n) && n >= 0)
  ) {
    throw Error(
      "Enter positive inside dimensions and finite nonnegative allowances.",
    );
  }
  // Half dimensions measured from the center. Opposing covers meet on the
  // wider, outer score span. No additional generic caliper is applied here.
  const x = (length + profile.baseLengthExtra) / 2;
  const y = (width + profile.baseWidthExtra) / 2;
  const endFold = x + height + profile.endWallExtra;
  const frontFold = y + shoulderRise;
  const coverFold = frontFold + height + profile.coverWallExtra;
  const coverDepth = frontFold - jointGap / 2;
  const sideY = y - endInset;
  const shoulder = x + shoulderRun;
  const edgeX = endFold + endReturn;
  const edgeY = coverFold + coverDepth;
  const wingX = endFold - (dust?.recess ?? 0);
  if (
    coverDepth <= 0 ||
    sideY <= 0 ||
    endReturn <= 0 ||
    endReturn * 2 > length ||
    (!dust && (shoulderRun || shoulderRise)) ||
    (dust &&
      (dust.reach <= shoulderRise ||
        dust.reach >= edgeY - y ||
        wingX <= shoulder ||
        endInset <= 0 ||
        shoulderRise <= 0))
  ) {
    throw Error(
      "Check return length, corner relief, dust reach and closure gap.",
    );
  }
  const lines: Segment[] = [];
  const round = (n: number) => Number(n.toFixed(9));
  function add(op: Segment[0], a: Point, b: Point) {
    const ax = round(edgeX + a[0]),
      ay = round(edgeY + a[1]);
    const bx = round(edgeX + b[0]),
      by = round(edgeY + b[1]);
    if (ax === bx && ay === by) throw Error("Zero length segment.");
    lines.push([op, ax, ay, bx, by]);
  }
  // The exterior excludes the internal separation slits from its area.
  const outline: Point[] = [
    [edgeX, 0],
    [edgeX, sideY],
  ];
  if (dust) {
    outline.push([wingX, sideY]);
    outline.push([wingX, y + dust.reach], [shoulder, y + dust.reach]);
  } else {
    outline.push([x, sideY]);
  }
  outline.push([shoulder, edgeY], [0, edgeY]);
  let twiceQuarterArea = 0;
  for (let i = 1; i < outline.length; i++) {
    const [a, b] = outline[i - 1],
      [c, d] = outline[i];
    twiceQuarterArea += a * d - b * c;
  }
  for (const sign of [-1, 1]) {
    add("Cut", [sign * edgeX, -sideY], [sign * edgeX, sideY]);
    add("Cut", [-shoulder, sign * edgeY], [shoulder, sign * edgeY]);
    add(
      "Crease",
      [sign * x, -y + (dust ? 0 : endInset)],
      [sign * x, y - (dust ? 0 : endInset)],
    );
    add("Crease", [sign * endFold, -sideY], [sign * endFold, sideY]);
    for (const fold of [frontFold, coverFold]) {
      add("Crease", [-shoulder, sign * fold], [shoulder, sign * fold]);
    }
    for (const other of [-1, 1]) {
      const point = (u: number, v: number): Point => [sign * u, other * v];
      for (let i = 2; i < outline.length - 1; i++) {
        add("Cut", point(...outline[i - 1]), point(...outline[i]));
      }
      if (dust) {
        add("Crease", point(x, y), point(wingX, y));
        add("Cut", point(x, y), point(shoulder, frontFold));
        add("Cut", point(shoulder, frontFold), point(shoulder, y + dust.reach));
      }
    }
  }
  return {
    width: round(2 * edgeX),
    height: round(2 * edgeY),
    area: round(2 * twiceQuarterArea),
    lines,
  };
}
