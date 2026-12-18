import {
  panel,
  tuckLid,
  flap,
  roll,
  score,
  mirror,
  wing,
  type Point,
  type Face,
} from "./panels";
import {
  rounded,
  isFolder,
  type Design,
  type FolderStructure,
} from "../shared";

function check(ok: boolean, error: string) {
  if (!ok) throw Error(error);
}

export function folderBlank(d: Design) {
  const p = d.folder,
    code = d.style;
  if (!p || !isFolder(code)) throw Error("Select a folder profile.");
  const { length: L, width: W, height: H, caliper: t } = d;
  const { bend, rise, relief: r, play } = p;
  const eps = d.machine.tolerance;
  check(
    Math.min(t, r, play) >= eps &&
      r >= play &&
      play < t &&
      bend >= t / 2 &&
      rise >= t / 2,
    "Check board allowances. Relief must cover fit clearance and clearance must be less than caliper.",
  );
  check(
    Math.min(L, W) > 4 * r + 2 * t && H > r + eps,
    "Increase the inside size or reduce corner relief.",
  );
  const front = code === "0426",
    sides = code === "0427",
    mailer = front || sides;
  const five = code === "0409",
    book = code === "0400",
    overlap = code === "0407",
    air = code === "0403";
  const seam = p.seam ?? play;
  const cell = air ? (p.cell ?? Math.max(4 * t, H * 0.4)) : 0;
  const bridge = front ? 2 * t + play : sides ? 3 * t + 2 * play : 0;
  // Score spans enclose the usable cavity plus the inward faces. Extra layers
  // are counted per end, independently of the stock's single-bend adjustment.
  const floorX =
    L +
    bend +
    (air
      ? 2 * cell
      : five
        ? 8 * t
        : front
          ? 4 * t + 2 * play
          : sides
            ? 2 * (bridge + t + play)
            : 0);
  const floorY = W + bend + (front ? bridge + t + play : 0);
  const wall = H + rise;
  const outerWall = wall + (five || mailer ? 0 : t);
  const endReturn =
    book || code === "0401" || overlap
      ? (p.returnDepth ?? Math.min(L * 0.23, Math.max(4 * t, H * 0.75)))
      : code === "0402"
        ? (floorX - seam) / 2
        : 0;
  const cover = book
    ? floorY + t + play
    : overlap
      ? floorY - play
      : five
        ? floorY + t
        : mailer
          ? floorY + (sides ? t + play : -(bridge + t + play))
          : (floorY - seam) / 2;
  const locks = front ? 3 : sides ? 2 : 0;
  const lockSpan = front ? floorX : floorY;
  const lockWidth = mailer ? (p.lockWidth ?? lockSpan / (2 * locks)) : 0;
  const lockDepth = mailer ? t : 0;
  const dust = mailer ? wall - t - play : 0;
  const tuck = mailer ? (front ? wall - t - play : wall - play) : 0;
  const structure: FolderStructure = {
    floorX,
    floorY,
    wall,
    outerWall,
    cover,
    endReturn,
    cell,
    bridge,
    lockWidth,
    lockDepth,
    slotDepth: mailer ? bridge + t / 2 + play : 0,
    locks: front ? 3 : sides ? 4 : 0,
    dust,
    tuck,
    netArea: 0,
  };
  const raw = five
    ? fivePanel(floorX, floorY, wall, t, r, play, eps)
    : mailer
      ? lockingMailer(d, structure)
      : wraparound(d, structure);
  structure.netArea = raw.area;
  return {
    raw,
    structure: Object.fromEntries(
      Object.entries(structure).map(([key, value]) => [key, rounded(value)]),
    ) as FolderStructure,
  };
}

function wingSide(
  f: Face,
  reach: number,
  h: number,
  r: number,
  reverse: boolean,
) {
  const side: Point[] = [
    [0, 0],
    [0, r],
    [-reach, 2 * r],
    [-reach, h - r],
    [0, h],
    [f.span - r, h],
    [f.span, 0],
  ];
  const u = reverse ? f.span : 0;
  f.fold([u, r], [u, h]);
  return reverse ? mirror(f, side) : side;
}

function fivePanel(
  L: number,
  W: number,
  h: number,
  t: number,
  r: number,
  play: number,
  eps: number,
) {
  // The outer seam covers the first narrow panel. Stagger end scores by
  // layer so the two full end flaps can close over the inner dust wings.
  check(
    W + play >= h && h > 2 * r + play && r >= 2 * eps,
    "Five-panel end flaps need sufficient width and slot clearance.",
  );
  const widths = [h, W, h, W + t, h + t];
  const span = widths.reduce((a, b) => a + b, 0);
  const { face, finish } = panel(span, L, eps);
  const stagger = [4 * t, t, 3 * t, 0, 2 * t];
  let x = 0;
  for (let i = 0; i < widths.length; i++) {
    if (i) {
      const stop = Math.max(stagger[i - 1], stagger[i]);
      face("front").fold([x, -stop], [x, -L + stop]);
    }
    x += widths[i];
  }
  for (const end of ["left", "right"] as const) {
    const uv = end === "left" ? stagger[0] : stagger[4];
    face(end).cut([uv, 0], [L - uv, 0]);
  }
  for (const side of ["front", "back"] as const) {
    const f = face(side);
    let u = 0;
    for (let j = 0; j < 5; j++) {
      const i = side === "front" ? j : 4 - j;
      const next = u + widths[i],
        left = u + r / 2,
        right = next - r / 2;
      const setback = stagger[i],
        reach = h - play;
      f.fold([left, -setback], [right, -setback]);
      if (j)
        f.cut([u, -stagger[side === "front" ? i - 1 : i + 1]], [u, -setback]);
      f.cut(
        [u, -setback],
        [left, -setback],
        [left, reach - setback],
        [right, reach - setback],
        [right, -setback],
        [next, -setback],
      );
      u = next;
    }
  }
  return finish();
}
function lockingMailer(d: Design, q: FolderStructure) {
  const {
    floorX,
    floorY,
    wall,
    cover,
    dust,
    lockWidth,
    lockDepth,
    bridge,
    tuck,
  } = q;
  const front = d.style === "0426",
    sides = !front,
    locks = front ? 3 : 2,
    lockSpan = front ? floorX : floorY;
  const { length: L, caliper: t } = d,
    { play, relief: r } = d.folder!,
    eps = d.machine.tolerance;

  const { face, finish } = panel(floorX, floorY, eps);
  const a = face("front"),
    b = face("back"),
    ends = [face("right"), face("left")];

  check(
    Math.min(
      wall - 4 * r,
      dust - 2 * r,
      tuck - 2 * r,
      cover - 4 * r,
      L - 2 * r,
    ) > eps,
    "Dust flaps or corner wings conflict. Check height, length and relief.",
  );
  check(
    lockWidth > 2 * play + 2 * eps &&
      lockSpan / locks - lockWidth > 2 * (play + r + eps),
    "Locks need wider shoulders or a different tab width.",
  );
  const rolled = (f: Face) =>
    roll(f, wall, bridge, wall - t, locks, lockWidth, lockDepth, play, r);
  if (front) {
    rolled(a);
    // Each single side has a forward wing captured inside the front roll.
    const reach = (floorX - 2 * t - 2 * play) * 0.4;
    for (const [i, e] of Array.from(ends.entries())) {
      score(e, 0);
      const wingPoints = wingSide(e, reach, wall, r, i === 1);
      e.cut(...wingPoints);
    }
  } else {
    for (const e of ends) rolled(e);
    const side: Point[] = [
      [0, 0],
      ...wing(a, 0, wall, floorY * 0.42, r),
      [0, wall],
    ];
    a.cut(...side, ...mirror(a, side));
    score(a, 0);
  }
  // Dust wings tuck inside the rolls. The outer apron of 0427 spans the
  // front and its two ears enter the pockets between the rolled walls.
  const inset = sides ? bridge + t + play : 2 * t + play;
  const v = wall + cover;
  const rear: Point[] = [
    [0, 0],
    ...wing(b, 0, wall, floorY * (front ? 0.32 : 0.42), r),
    [0, wall],
    [inset, wall],
  ];
  score(b, 0);
  score(b, wall, inset);
  if (front) {
    tuckLid(b, rear, inset, wall, cover, dust, tuck, r);
  } else {
    const earInset = t + play;
    const depth = Math.min(floorY * 0.4, tuck);
    check(depth > 2 * r, "Insufficient room for the two front ears.");
    score(b, v, inset);
    const paths: Point[] = [
      ...rear,
      ...wing(b, wall, cover, dust, r, inset),
      [inset, v],
      [earInset, v],
      [earInset, v + r],
      [earInset - depth, v + r],
    ];
    const top = v + tuck,
      k = 0.55228474983;
    b.cut(...paths);
    b.arc(
      [earInset - depth, v + r],
      [earInset - depth, v + r + k * (tuck - r)],
      [earInset - k * depth, top],
      [earInset, top],
    );
    const right = b.span - earInset;
    b.cut([earInset, top], [right, top]);
    b.arc(
      [right, top],
      [right + k * depth, top],
      [right + depth, v + r + k * (tuck - r)],
      [right + depth, v + r],
    );
    b.cut(...mirror(b, paths));
    for (const x of [earInset, right]) b.fold([x, v + r], [x, top]);
  }

  return finish();
}
function wraparound(d: Design, q: FolderStructure) {
  const { floorX, floorY, wall, outerWall, cover, endReturn, cell } = q;
  const { width: W, caliper: t, style } = d,
    { play, relief: r, seam = play } = d.folder!,
    eps = d.machine.tolerance;
  const book = style === "0400",
    overlap = style === "0407",
    air = style === "0403";

  const { face, finish } = panel(floorX, floorY, eps);
  const a = face("front"),
    b = face("back"),
    ends = [face("right"), face("left")];

  check(
    cover > r + eps && (book || overlap || seam < W / 2),
    "Cover seam is too wide.",
  );
  if (air) {
    check(
      cell > 2 * t + r && wall > t + 2 * r && cell > t + play + r,
      "Air cells need a wider buffer or taller wall.",
    );
    // Hollow rectangular end, with the final foot returned into the cell.
    for (const f of ends) flap(f, [wall, cell, wall - t, cell - t - play], r);
  } else {
    check(
      endReturn > r + eps && 2 * endReturn <= floorX + 1e-9,
      "End returns overlap or leave no bevel. Adjust the return depth.",
    );
    for (const f of ends) flap(f, [wall, endReturn], r);
  }
  if (book) {
    a.cut([0, 0], [a.span, 0]);
    flap(b, [outerWall, cover, outerWall + t, cover], r);
  } else {
    flap(a, [outerWall, cover], r);
    flap(b, [outerWall + (overlap ? t : 0), cover], r);
  }

  return finish();
}
