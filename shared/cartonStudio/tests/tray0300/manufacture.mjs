import assert from "node:assert/strict";
import {
  manufacture,
  stats,
  reprice,
  largestEdgeStrip,
} from "../../nesting.ts";
import {
  initialMaterials,
  defaults,
  newDesign,
  applyMaterial,
  display,
  inches,
  sameStructure,
} from "../../shared.ts";
import { serialize } from "../../exporters.ts";
import { decode, compare, verify } from "./verify.mjs";
import "./check.mjs";
const [board, other] = initialMaterials();
const d = {
  ...newDesign("0300", board, defaults),
  quantity: 3,
  preserveRemnant: true,
};
const deep = { ...d, length: 12, width: 9, height: 5, quantity: 4 };
function make(design, planning, fields = {}) {
  return manufacture({
    ...design,
    tray: { ...design.tray, planning, ...fields },
  });
}
// Reconstruct each contour from exported primitives independently, flattening only for QA.
function checkArea(paths, expected) {
  const cuts = paths.filter((p) => p.op === "Cut").map((p) => p.points);
  const eq = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-7;
  const poly = [cuts[0][0]];
  while (cuts.length) {
    const tail = poly.at(-1);
    const i = cuts.findIndex((p) => eq(p[0], tail) || eq(p.at(-1), tail));
    assert.notEqual(i, -1);
    const p = cuts.splice(i, 1)[0];
    if (!eq(p[0], tail)) p.reverse();
    if (p.length === 4) {
      for (let j = 1; j < 128; j++) {
        const t = j / 128,
          s = 1 - t;
        poly.push(
          [0, 1].map(
            (k) =>
              s ** 3 * p[0][k] +
              3 * t * s * s * p[1][k] +
              3 * s * t * t * p[2][k] +
              t ** 3 * p[3][k],
          ),
        );
      }
    }
    poly.push(p.at(-1));
    assert.equal(eq(poly[0], poly.at(-1)), !cuts.length);
  }
  const cross = (a, b, c) =>
    (b[0] - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (b[1] - a[1]);
  let sum = 0;
  for (let i = 1; i < poly.length; i++) {
    const a = poly[i - 1],
      b = poly[i];
    sum += cross([0, 0], a, b);
    for (let j = i + 2; j < poly.length; j++) {
      const u = poly[j - 1],
        v = poly[j];
      if (i === 1 && j === poly.length - 1) continue;
      if (
        cross(a, b, u) * cross(a, b, v) < 0 &&
        cross(u, v, a) * cross(u, v, b) < 0
      )
        assert.fail("intersecting cuts");
    }
  }
  assert.ok(Math.abs(Math.abs(sum) / 2 - expected) < 0.00001);
}
for (const [preset, prefix] of [
  [d, ""],
  [deep, "deep-"],
]) {
  const snapshot = manufacture(preset);
  for (const key of ["base", "lid"]) {
    const part = snapshot.components[key];
    assert.equal(stats(part, "Cut").count, 30);
    assert.equal(stats(part, "Crease").count, 10);
    assert.ok(
      part.area > part.spanX * part.spanY &&
        part.area < part.width * part.height,
    );
    for (const format of ["pdf", "svg", "dxf"]) {
      const raw = serialize(snapshot, key, format);
      verify(prefix + key, format, raw);
      checkArea(decode(format, raw).paths, part.area);
    }
  }
}
const s = manufacture(d);
assert.equal(s.plan.type, "Separate");
assert.equal(s.plan.sets, 3);
assert.equal(s.plan.basesPerSheet, 3);
assert.equal(s.plan.lidsPerSheet, 3);
assert.equal(s.metrics.sheets, 2);
assert.equal(s.metrics.total, 10);
assert.equal(s.plan.stockArea, 9216);
assert.equal(largestEdgeStrip(s.sheet).height, 23.625);
assert.equal(largestEdgeStrip(s.lidSheet).height, 23.0625);
const repriced = reprice(s, { ...d, quantity: 7, cost: 6 });
assert.equal(repriced.components, s.components);
assert.equal(repriced.metrics.total, 36);
assert.equal(repriced.plan.sets, 9);
const short = make(d, "Separate", { lidHeight: 1 });
assert.deepEqual(short.components.base, s.components.base);
assert.equal(short.components.lid.wall, 1.1875);
assert.equal(short.plan.lidsPerSheet, 6);
const unequal = reprice(short, { ...short.design, quantity: 5 });
assert.equal(unequal.plan.baseSheets, 2);
assert.equal(unequal.plan.lidSheets, 1);
assert.equal(unequal.plan.sets, 6);
assert.equal(unequal.metrics.total, 15);
assert.equal(sameStructure(short.design, d), false);
const m = manufacture(deep);
assert.equal(m.plan.type, "Mixed");
assert.deepEqual(
  [m.plan.basesPerSheet, m.plan.lidsPerSheet, m.plan.sets, m.metrics.sheets],
  [4, 4, 4, 1],
);
assert.equal(m.metrics.total, 5);
assert.equal(m.metrics.perCarton, 1.25);
assert.equal(m.metrics.rotated, false);
assert.equal(m.sheet.lines.length, 288);
assert.equal(m.sheet.cubics.length, 32);
for (const orientation of ["Y", "X", "Auto"]) {
  const rotated = orientation === "X";
  const target = make({ ...deep, orientation }, "Mixed");
  assert.equal(target.metrics.rotated, rotated);
  const paths = [];
  let bottom = 0.125;
  for (const p of [m.components.base, m.components.lid]) {
    for (let i = 0; i < 4; i++) {
      const left = 0.125 + i * ((rotated ? p.height : p.width) + 0.125);
      for (const [op, ...coords] of [...p.lines, ...p.cubics]) {
        const points = [];
        for (let j = 0; j < coords.length; j += 2) {
          const [x, y] = coords.slice(j, j + 2);
          const pt = rotated
            ? [left + p.height - y, bottom + x]
            : [left + x, bottom + y];
          assert.ok(
            pt[0] >= 0.125 &&
              pt[0] <= 95.875 &&
              pt[1] >= 0.125 &&
              pt[1] <= 47.875,
          );
          points.push(pt);
        }
        paths.push({ op, points });
      }
    }
    bottom += (rotated ? p.width : p.height) + 0.125;
  }
  for (const format of ["pdf", "svg", "dxf"]) {
    const file = decode(format, serialize(target, "sheet", format));
    compare(file, {
      paths,
      width: format === "dxf" ? file.width : 96,
      height: format === "dxf" ? file.height : 48,
    });
  }
}
for (const key of ["Base", "Lid"]) {
  const p = make(d, key);
  assert.equal(p.plan.sets, 0);
  assert.equal(p.metrics.yield, 3);
  assert.equal(p.metrics.sheets, 1);
  assert.equal(p.blank, p.components[key.toLowerCase()]);
}
const limited = { ...d, sheetWidth: 30.5, sheetHeight: 24.5 };
assert.ok(make(limited, "Base").sheet);
assert.equal(make(limited, "Lid").sheet, null);
assert.equal(manufacture(limited).metrics.total, 0);
assert.equal(make({ ...limited, orientation: "X" }, "Base").sheet, null);
assert.equal(make(d, "Mixed").plan.sets, 3);
assert.equal(make({ ...d, sheetWidth: 32 }, "Mixed").sheet, null);
const changed = applyMaterial(d, {
  ...other,
  tray0300: { ...d.tray.profile, baseSpanExtra: 0.25 },
});
assert.equal(manufacture(changed).components.base.spanX, 24.25);
assert.equal(d.tray.profile.baseSpanExtra, 0.125);
assert.equal(changed.tested, false);
assert.ok(
  manufacture({ ...deep, length: inches(305, "mm"), height: inches(121, "mm") })
    .components,
);
for (const value of [12, 9, 5, 24, 18, 3])
  assert.equal(inches(display(value, "mm"), "mm"), value);
assert.throws(() => manufacture({ ...d, length: 4 }));
assert.throws(() => make(d, "Mixed", { gap: 0.0002 }));
assert.throws(() => manufacture({ ...d, commonLine: true }));
assert.throws(() =>
  manufacture({
    ...d,
    centerJoint: newDesign("CJ-D", board, defaults).centerJoint,
  }),
);
console.log(
  "0300 manufacturing, contours, sheet transforms and costing passed",
);
