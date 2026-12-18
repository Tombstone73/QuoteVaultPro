import test from "node:test";
import assert from "node:assert/strict";
import {
  folderCodes,
  folderStyles,
  initialMaterials,
  defaults,
  newDesign,
  display,
  inches,
  applyMaterial,
} from "../shared.ts";
import { optimize } from "../optimizer/plan.ts";
import { manufacture } from "../nesting.ts";
import { exterior } from "../optimizer/contours.ts";
import { serialize } from "../exporters.ts";
import { decode, compare } from "./tray0300/verify.mjs";

const boards = initialMaterials();
const near = (a, b, e = 1e-7) => assert.ok(Math.abs(a - b) < e, a + " vs " + b);
function intersections(page) {
  const axis = ([, x, y, u, v]) => x === u || y === v;
  for (const [i, l] of page.lines.entries()) {
    const [, x, y, u, v] = l;
    assert.ok(Math.hypot(u - x, v - y) > 0);
    if (!axis(l)) continue;
    for (const m of page.lines.slice(i + 1)) {
      const [, a, b, c, d] = m;
      if (!axis(m)) continue;
      const overlap = (x, y, u, v) =>
        Math.min(Math.max(x, y), Math.max(u, v)) -
          Math.max(Math.min(x, y), Math.min(u, v)) >
        1e-8;
      if (
        (x === u && a === c && x === a && overlap(y, v, b, d)) ||
        (y === v && b === d && b === y && overlap(x, u, a, c))
      )
        assert.fail("Duplicate cut or score " + [l, m]);
      if (x === u && b === d)
        assert.ok(!((a - x) * (c - x) < -1e-10 && (y - b) * (v - b) < -1e-10));
      if (y === v && a === c)
        assert.ok(!((x - a) * (u - a) < -1e-10 && (b - y) * (d - y) < -1e-10));
    }
  }
}
function geometry(s) {
  const { design: d, blank, structure: q } = s;
  const { bend, play, rise } = d.folder,
    t = d.caliper;
  const polygon = exterior(blank);
  intersections(blank);
  const area = Math.abs(
    polygon.reduce((a, [x, y], i) => {
      const [u, v] = polygon[(i + 1) % polygon.length];
      return a + (x * v - y * u) / 2;
    }, 0),
  );
  const slots = q.locks * (q.lockWidth + 2 * play) * q.slotDepth;
  near(q.netArea, area - slots, blank.cubics ? 0.002 : 1e-5);
  near(q.wall - rise, d.height);
  assert.equal(s.category, folderStyles[d.style].family);
  assert.match(s.warning, /Provisional/);
  const cut = blank.lines.filter((l) => l[0] === "Cut");
  const folds = blank.lines.filter((l) => l[0] === "Crease");
  const front = d.style === "0426",
    sides = d.style === "0427";
  if (front || sides) {
    assert.equal(q.locks, front ? 3 : 4);
    near(
      q.floorX - bend - (front ? 4 * t + 2 * play : 2 * (q.bridge + t + play)),
      d.length,
    );
    near(q.floorY - bend - (front ? q.bridge + t + play : 0), d.width);
    assert.ok(q.slotDepth >= q.bridge + t / 2 && q.lockDepth === t);
    const aligned = cut
      .filter(([, x, y, u, v]) => (front ? y === v : x === u))
      .map(([, x, y, u, v]) =>
        front ? [Math.abs(x - u), (x + u) / 2] : [Math.abs(y - v), (y + v) / 2],
      );
    const centers = (width) =>
      aligned
        .filter(([len]) => Math.abs(len - width) < 1e-7)
        .map(([, c]) => c)
        .sort((a, b) => a - b);
    const tabs = centers(q.lockWidth - 2 * play),
      holes = centers(q.lockWidth + 2 * play);
    assert.equal(tabs.length, q.locks);
    assert.equal(holes.length, 2 * q.locks);
    tabs.forEach((c, i) => near(c, holes[i * 2]));
    assert.ok(q.dust < q.wall && q.tuck < q.wall);
    assert.equal(blank.cubics?.length ?? 0, sides ? 2 : 6);
  } else if (d.style === "0409") {
    near(q.floorX - 8 * t - bend, d.length);
    assert.equal(folds.length, 14);
    near(blank.width, 3 * q.wall + 2 * q.floorY + 2 * t);
  } else {
    near(q.floorX - bend - 2 * q.cell, d.length);
    near(q.floorY - bend, d.width);
    near(q.outerWall - q.wall, t);
    if (d.style === "0403") {
      assert.equal(folds.length, 12);
      assert.ok(q.cell > 2 * t + d.folder.relief);
    }
    if (["0401", "0402", "0403"].includes(d.style))
      near(2 * q.cover + play, q.floorY);
    if (d.style === "0402") near(2 * q.endReturn + play, q.floorX);
    if (d.style === "0407") near(q.cover + play, q.floorY);
    if (d.style === "0400") assert.equal(folds.length, 8);
  }
}

function files(s, mode) {
  const page = s[mode];
  const fixture = {
    width: page.width,
    height: page.height,
    paths: [...page.lines, ...(page.cubics ?? [])].map(([op, ...nums]) => ({
      op,
      points: Array.from({ length: nums.length / 2 }, (_, i) =>
        nums.slice(i * 2, i * 2 + 2),
      ),
    })),
  };
  for (const format of ["dxf", "pdf", "svg"]) {
    if (format === "pdf" && Math.max(page.width, page.height) > 200) {
      assert.throws(() => serialize(s, mode, format), /200-inch/);
      continue;
    }
    const file = decode(format, serialize(s, mode, format));
    // DXF has no page size. Coordinates still carry the sheet offset.
    if (format === "dxf" && mode === "sheet")
      Object.assign(file, { width: page.width, height: page.height });
    // Group operations as each exporter does, then match within a coordinate bucket.
    const key = ({ op, points }) =>
      op +
      points
        .flat()
        .map((n) => n.toFixed(4))
        .join(",");
    const ordered = (paths) =>
      paths.slice().sort((a, b) => key(a).localeCompare(key(b)));
    if (file.paths.length > 200) {
      const base = ordered(fixture.paths),
        read = ordered(file.paths);
      assert.equal(read.length, base.length);
      if (base.every((p, i) => key(p) === key(read[i]))) {
        near(file.width, fixture.width);
        near(file.height, fixture.height);
        for (let j = 0; j < base.length; j++)
          read[j].points
            .flat()
            .forEach((n, i) => near(n, base[j].points.flat()[i], 2e-5));
        continue;
      }
    }
    compare(file, fixture);
  }
  assert.deepEqual(
    JSON.parse(serialize(s, mode, "json")),
    JSON.parse(JSON.stringify(s)),
  );
}
for (const code of folderCodes)
  test(code + " tooling, closed profile, material and exports", () => {
    for (const [length, width, height, i] of [
      [12, 9, 2, 0],
      [9, 9, 0.5, 2],
      [24, 12, 5, 1],
      [38, 3, 1.25, 0],
      [18, 18, 3, 3],
      [120, 52, 6, 0],
    ]) {
      const d = {
        ...newDesign(code, boards[i], defaults),
        length,
        width,
        height,
        quantity: 37,
      };
      const grid = manufacture(d);
      assert.deepEqual(
        [grid.design.length, grid.design.width, grid.design.height],
        [length, width, height],
      );
      geometry(grid);
      for (const n of [length, width, height])
        near(inches(display(n, "mm"), "mm"), n);
      const { best, checked, note } = optimize(d, {
        strategy: "Balanced",
        deep: i === 0,
      });
      assert.equal(note, "");
      assert.deepEqual(best.blank, grid.blank);
      files(best, "blank");
      const oversize =
        grid.blank.width > d.sheetWidth - 2 * d.margin ||
        grid.blank.height > d.sheetHeight - 2 * d.margin;
      if (oversize) {
        assert.equal(best.sheet, null);
        assert.equal(best.metrics.sheets, 0);
        assert.match(best.warning, /No fit/);
        if (length === 120) continue;
        const rotated = manufacture({ ...d, orientation: "Auto" });
        assert.ok(rotated.sheet);
        files(rotated, "sheet");
        continue;
      }
      assert.ok(checked > 0);
      assert.ok(best.sheet);
      assert.ok(best.metrics.sheets <= grid.metrics.sheets);
      near(best.metrics.total, best.metrics.sheets * d.cost);
      near(
        best.metrics.utilization,
        ((best.metrics.yield * best.structure.netArea) / 96 / 48) * 100,
      );
      files(best, "sheet");
      assert.equal(
        best.sheet.cubics?.length ?? 0,
        (code === "0427" ? 2 : code === "0426" ? 6 : 0) * best.metrics.yield,
      );
      if (length === 12) {
        assert.deepEqual(manufacture(best.design), best);
        const rotated = manufacture({ ...d, orientation: "X" });
        assert.ok(rotated.metrics.rotated);
        files(rotated, "sheet");
        const other = applyMaterial(d, boards[2]);
        assert.notEqual(other.folder.bend, d.folder.bend);
        assert.notEqual(manufacture(other).blank.width, grid.blank.width);
      }
    }
  });
test("Invalid lock shoulders, air cells, returns, seams and relief fail closed", () => {
  for (const [style, change] of [
    ["0427", { lockWidth: 10 }],
    ["0426", { lockWidth: 0.01 }],
    ["0400", { returnDepth: 9 }],
    ["0403", { cell: 0.1 }],
    ["0401", { seam: 8 }],
    ["0409", { relief: 2 }],
  ]) {
    const d = newDesign(style, boards[0], defaults);
    assert.throws(() =>
      manufacture({ ...d, folder: { ...d.folder, ...change } }),
    );
  }
});
