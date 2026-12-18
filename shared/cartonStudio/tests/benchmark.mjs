import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { initialMaterials, defaults, newDesign } from "../shared.ts";
import { manufacture } from "../baseline.ts";
import { optimize } from "../optimizer/plan.ts";
import { better, estimate } from "../optimizer/score.ts";
import { serialize } from "../exporters.ts";
const board = initialMaterials()[0];
export const cases = [
  ["Oppboga original", "0203", { height: 7.75, flap: 7.9375 }],
  ["Oppboga revised", "0201", {}],
  ["Partial overlap", "0202", {}],
  ["Center Joint with dust", "CJ-D", { quantity: 100 }],
  ["Center Joint without dust", "CJ-N", { quantity: 100 }],
  ["0300 wide", "0300", { quantity: 3 }],
  ["0300 deep", "0300", { length: 12, width: 9, height: 5, quantity: 4 }],
  [
    "Foam board 24 x 36",
    "CJ-D",
    {
      length: 36.25,
      width: 24.25,
      height: 1,
      orientation: "Auto",
      quantity: 25,
    },
  ],
  [
    "Corrugated plastic 60 x 20",
    "CJ-D",
    { length: 60.25, width: 20.25, height: 2, quantity: 25 },
  ],
  ["Deep returns", "CJ-N", { length: 12, width: 9, height: 5, quantity: 100 }],
  [
    "Tall dust wings",
    "CJ-D",
    { length: 12, width: 6, height: 4, quantity: 100 },
  ],
  ["0300 short lid", "0300", { quantity: 7, lidHeight: 1 }],
  ["0300 single set", "0300", { quantity: 1 }],
  [
    "Spaced returns",
    "CJ-N",
    { quantity: 100, commonLine: false, clearance: 0.125 },
  ],
  ["Locked oversize", "0201", { length: 60, width: 20, quantity: 100 }],
];
const out = process.env.CARTON_BENCHMARKS;
if (out) mkdirSync(out, { recursive: true });
const rows = [];
const strategy = process.env.CARTON_STRATEGY || "Balanced";
for (const [name, style, { lidHeight, ...fields }] of cases) {
  const d = { ...newDesign(style, board, defaults), ...fields };
  if (lidHeight) d.tray.lidHeight = lidHeight;
  const start = performance.now(),
    base = manufacture(d),
    start2 = performance.now();
  const { best, baseline, note, checked } = optimize(d, {
      strategy,
      deep: true,
    }),
    end = performance.now();
  assert.deepEqual(base, baseline);
  assert.equal(note, "", name);
  const before = estimate(base),
    after = estimate(best);
  assert.ok(!better(before, after, strategy));
  assert.deepEqual(best.blank, base.blank);
  assert.deepEqual(best.components, base.components);
  if (after.sheets) {
    assert.ok(after.sets >= best.metrics.cartons);
    assert.ok(best.metrics.utilization <= 100.000001);
    for (const page of [best.sheet, best.lidSheet].filter(Boolean)) {
      for (const [, ...points] of [...page.lines, ...(page.cubics ?? [])])
        for (let i = 0; i < points.length; i++)
          assert.ok(
            points[i] >= d.margin - 1e-8 &&
              points[i] <= (i % 2 ? 48 : 96) - d.margin + 1e-8,
          );
    }
  }
  const id = String(rows.length + 1).padStart(2, "0");
  rows.push({
    id,
    name,
    style,
    strategy,
    inside: [d.length, d.width, d.height],
    requested: best.metrics.cartons,
    checked,
    before: { ...before, ms: start2 - start },
    after: { ...after, ms: end - start2 },
    savings: before.total - after.total,
  });
  console.log(
    id,
    name,
    before.units,
    after.units,
    before.sheets,
    after.sheets,
    Math.round(end - start2),
    "ms",
    checked,
  );
  if (out) {
    writeFileSync(join(out, id + ".json"), JSON.stringify(best));
    for (const [kind, snapshot] of [
      ["grid", base],
      ["recommended", best],
    ]) {
      if (snapshot.sheet)
        writeFileSync(
          join(out, id + "-" + kind + ".svg"),
          serialize(snapshot, "sheet", "svg"),
        );
      if (snapshot.lidSheet)
        writeFileSync(
          join(out, id + "-" + kind + "-lid.svg"),
          serialize(snapshot, "lidSheet", "svg"),
        );
    }
  }
}
if (out)
  writeFileSync(join(out, "results.json"), JSON.stringify(rows, null, 2));
