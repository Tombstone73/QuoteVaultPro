import { test } from "@jest/globals";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  newDesign,
  initialMaterials,
  defaults,
  display,
  inches,
  type Line,
} from "../shared";
import { manufacture, stats, reprice, largestEdgeStrip } from "../nesting";
import { consolidate } from "../geometry";
import { serialize, dxf } from "../exporters";
const b = newDesign("0201", initialMaterials()[0], defaults);
const a = { ...b, style: "0203" as const, height: 7.75, flap: 7.9375 };
const near = (v: number, n: number) =>
  assert.ok(Math.abs(v - n) < 0.005, `${v} vs ${n}`);
for (const [key, design, h, cut, crease] of [
  ["A", a, 23.875, 46.59, 35],
  ["B", b, 17, 36.67, 35.5],
] as const) {
  test(
    key + " physical dimensions, order and independent DXF coordinate checks",
    () => {
      const s = manufacture(design);
      assert.deepEqual(s.structure, {
        long: 36.375,
        short: 8.375,
        body: design.height + 0.25,
        flap: design.flap ?? 4.125,
      });
      assert.equal(s.blank.width, 90.75);
      assert.equal(s.blank.height, h);
      assert.equal(s.metrics.yield, 2);
      if (key === "B") {
        assert.equal(s.metrics.cartons, 91);
        assert.equal(s.metrics.sheets, 46);
        assert.equal(s.metrics.total, 230);
        near(s.metrics.utilization, 66.32);
      }
      const raw = serialize(s, "sheet", "dxf");
      assert.ok(raw.includes("$INSUNITS\n70\n1\n"));
      assert.equal(raw.split("\nLAYER\n100").length, 3);
      const seen = new Set<string>(),
        ys: number[] = [];
      for (const [name, n, len] of [
        ["Cut", 64, cut],
        ["Crease", 24, crease],
      ] as const) {
        const paths = raw
          .split("\nLINE\n")
          .slice(1)
          .map((block) => block.split("\n"))
          .filter((p) => p[3] === name);
        assert.equal(paths.length, n);
        let length = 0;
        for (const p of paths) {
          const [x, y, u, v] = [7, 9, 13, 15].map((i) => Number(p[i]));
          length += Math.hypot(u - x, v - y);
          const segment =
            name +
            [
              [x, y],
              [u, v],
            ]
              .sort()
              .join("|");
          assert.ok(!seen.has(segment));
          seen.add(segment);
          ys.push(y, v);
        }
        near(length / 12, len);
        near(stats(s.sheet!, name).inches, length);
      }
      assert.equal(Math.min(...ys), 24 - h);
      assert.equal(Math.max(...ys), 24 + h);
    },
  );
  for (const mode of ["blank", "sheet"] as const)
    test(
      key +
        " " +
        mode +
        " all v3.2 exports match exactly, vector units and PDF references",
      () => {
        const s = manufacture(design),
          page = s[mode]!;
        for (const ext of ["svg", "pdf", "dxf"] as const) {
          const content = serialize(s, mode, ext);
          assert.equal(
            content,
            readFileSync(
              "shared/cartonStudio/tests/fixtures/" +
                key +
                "-" +
                mode +
                "." +
                ext,
              "utf8",
            ),
          );
        }
        const pdf = serialize(s, mode, "pdf"),
          svg = serialize(s, mode, "svg");
        assert.ok(
          pdf.includes(
            "/MediaBox [0 0 " + page.width * 72 + " " + page.height * 72 + "]",
          ),
        );
        assert.ok(
          svg.includes(
            'width="' + page.width + 'in" height="' + page.height + 'in"',
          ),
        );
        for (const op of ["Cut", "Crease"]) {
          assert.ok(pdf.includes("/Type /OCG /Name (" + op + ")"));
          assert.ok(pdf.includes("/Separation /" + op + " "));
          assert.ok(svg.includes('<g id="' + op + '"'));
        }
        const paths = [
          ...pdf.matchAll(/ ([\d.]+) ([\d.]+) m ([\d.]+) ([\d.]+) l S/g),
        ].map((m) => m.slice(1).map((t) => Number(t) / 72));
        assert.deepEqual(
          paths,
          page.lines
            .filter((l) => l[0] === "Cut")
            .map((l) => l.slice(1))
            .concat(
              page.lines
                .filter((l) => l[0] === "Crease")
                .map((l) => l.slice(1)),
            ),
        );
        assert.deepEqual(JSON.parse(serialize(s, mode, "json")), s);
      },
    );
}
test("unit round trips, 0202 rule and fixed manual override", () => {
  for (const n of [0.112, 90.75, 7.9375, 1 / 3])
    near(inches(display(n, "mm"), "mm"), n);
  assert.equal(manufacture({ ...b, style: "0202" }).structure.flap, 6.1875);
  assert.equal(manufacture({ ...a, width: 9 }).structure.flap, a.flap);
});
test("rotation, margin, alternate layouts, common lines and no-fit blank", () => {
  const rotated = {
    ...b,
    sheetWidth: 48,
    sheetHeight: 96,
    orientation: "X" as const,
  };
  const s = manufacture(rotated);
  assert.equal(s.metrics.yield, 2);
  assert.equal(
    manufacture({ ...rotated, orientation: "Auto" }).metrics.rotated,
    true,
  );
  for (const [, x, y, u, v] of s.sheet!.lines) {
    assert.ok(
      Math.min(x, u) >= 0.125 &&
        Math.max(x, u) <= 47.875 &&
        Math.min(y, v) >= 0.125 &&
        Math.max(y, v) <= 95.875,
    );
  }
  assert.equal(manufacture({ ...a, margin: 0.126 }).metrics.yield, 1);
  assert.equal(manufacture({ ...a, commonLine: false }).metrics.yield, 1);
  const no = manufacture({ ...b, sheetWidth: 12 });
  assert.equal(no.sheet, null);
  assert.equal(no.blank.width, 90.75);
  assert.throws(() => serialize(no, "sheet", "svg"));
});
test("merge only compatible cuts, no empty DXF layers", () => {
  const crease: Line = ["Crease", 1, 1, 1, 4];
  assert.deepEqual(
    consolidate([
      crease,
      ["Cut", 1, 1, 1, 4],
      ["Cut", 1, 7, 1, 3],
      ["Cut", 1, 4, 1, 1],
    ]),
    [crease, ["Cut", 1, 1, 1, 7]],
  );
  assert.ok(!dxf({ width: 5, height: 5, lines: [crease] }).includes("Cut"));
});
test("invalid and impossible structures rejected", () => {
  for (const patch of [
    { length: 0 },
    { height: -2 },
    { width: NaN },
    { slot: 0 },
    { slot: 8.375 },
    { flap: 12 },
    { tab: 9 },
    { height: 0.25 },
    { pieces: 1.5 },
    { margin: -1 },
    { cost: -0.01 },
    { sheetWidth: Infinity },
  ])
    assert.throws(() => manufacture({ ...b, ...patch }));
});
test("reprice keeps stored geometry, cannot substitute structure", () => {
  const s = manufacture(a);
  assert.equal(reprice(s, { ...a, cost: 3 }).blank, s.blank);
  assert.throws(() => reprice(s, b));
});

test("remnant placement translates both Titan jobs without changing paths or yield", () => {
  for (const design of [a, b]) {
    const centered = manufacture(design);
    const placed = manufacture({ ...design, preserveRemnant: true });
    assert.deepEqual(placed.blank, centered.blank);
    assert.deepEqual(placed.metrics, centered.metrics);
    assert.throws(() => reprice(centered, placed.design));
    assert.deepEqual(
      reprice(centered, { ...design, preserveRemnant: false }).sheet,
      centered.sheet,
    );
    const dx = 2.625 - design.margin;
    const dy = (design === b ? 7 : 0.125) - design.margin;
    assert.deepEqual(
      placed.sheet!.lines,
      centered.sheet!.lines.map(([op, x, y, u, v]) => [
        op,
        x - dx,
        y - dy,
        u - dx,
        v - dy,
      ]),
    );
    assert.deepEqual(
      largestEdgeStrip(placed.sheet!),
      design === b
        ? { edge: "Top", width: 96, height: 13.875 }
        : { edge: "Right", width: 5.125, height: 48 },
    );
  }
});

test("rotated separated copies respect the edge margin and slot gap", () => {
  const job = manufacture({
    ...b,
    orientation: "X",
    sheetWidth: 48,
    sheetHeight: 96,
    margin: 0.5,
    commonLine: false,
    preserveRemnant: true,
  });
  assert.equal(job.metrics.yield, 2);
  assert.deepEqual(largestEdgeStrip(job.sheet!), {
    edge: "Right",
    width: 13.375,
    height: 96,
  });
  assert.ok(
    job.sheet!.lines.every(([, x, y, u, v]) => Math.min(x, y, u, v) >= 0.5),
  );
});
