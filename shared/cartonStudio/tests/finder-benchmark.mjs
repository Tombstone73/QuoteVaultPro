import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { newDesign, initialMaterials, defaults } from "../shared.ts";
import { findBoxes } from "../finder/search.ts";
import { trialSeconds, codes, toInches } from "../finder/inputs.ts";
import assert from "node:assert/strict";
import { manufacture } from "../nesting.ts";
const board = initialMaterials()[0];
const common = {
  board,
  settings: defaults,
  sheetWidth: 96,
  sheetHeight: 48,
  clearX: 0.25,
  clearY: 0.25,
  clearZ: 0.25,
  orientation: "Either",
  stacks: 1,
  allowed: codes,
  seconds: trialSeconds,
};
const cases = [
  [
    "A",
    {
      length: 36,
      width: 8,
      quantity: 9100,
      pack: 100,
      sample: 100,
      measured: 8.25,
    },
  ],
  ["B", { length: 24, width: 36, quantity: 100, thickness: 3 / 16 }],
  ["C", { length: 60, width: 20, quantity: 60, thickness: toInches(4, "mm") }],
  ...[10, 25, 50].map((pack) => [
    "D" + pack,
    {
      length: 18,
      width: 24,
      quantity: 100,
      pack,
      thickness: toInches(4, "mm"),
    },
  ]),
  [
    "E",
    { length: 8.5, width: 5.5, quantity: 120, thickness: 0.125, stacks: 2 },
  ],
  ["Oversize", { length: 100, width: 50, quantity: 10, thickness: 0.25 }],
];
const rows = [];
for (const [name, fields] of cases) {
  const request = { ...common, ...fields };
  const start = performance.now(),
    r = findBoxes(request),
    ms = performance.now() - start;
  const options = [...r.primary.map((a) => a.option), ...r.others];
  for (const o of options) {
    const s = manufacture(o.design);
    assert.ok(s.sheet);
    assert.equal(s.metrics.sheets, o.sheets);
    assert.equal(s.metrics.total, o.cost.board);
    assert.equal(s.metrics.cartons, o.cartons);
    assert.equal(o.design.pieces * (o.cartons - 1) + o.last, fields.quantity);
    if (s.plan) assert.ok(s.plan.sets >= o.cartons);
    if (fields.pack) assert.equal(o.design.pieces, fields.pack);
  }
  if (name === "A") {
    const match = options.find(
      (o) => o.design.style === "0201" && o.design.length === 36.25,
    );
    assert.ok(match);
    const s = manufacture(match.design);
    assert.equal(s.metrics.yield, 2);
    assert.equal(s.metrics.sheets, 46);
    assert.equal(s.metrics.cartons, 91);
    assert.equal(s.design.height, 8.5);
    assert.deepEqual(
      s.blank,
      manufacture(newDesign("0201", board, defaults)).blank,
    );
  }
  if (name === "E")
    for (const code of ["0426", "0427", "0401"])
      assert.ok(
        options.some((o) => o.design.style === code),
        code,
      );
  if (name === "B" || name === "C")
    assert.ok(options.some((o) => o.plan && o.plan.sets >= o.cartons));
  if (name === "Oversize") assert.equal(options.length, 0);
  else assert.ok(options.length);
  rows.push({ name, fields, ms, ...r });
  console.log(
    name,
    Math.round(ms),
    "ms",
    r.checked,
    r.refined,
    options.length,
    r.primary
      .map(({ option: o, labels }) =>
        [
          labels.join("+"),
          o.design.style,
          o.design.pieces,
          o.cartons,
          o.sheets,
          o.cost.board,
          o.design.length,
          o.design.width,
          o.design.height,
        ].join(" "),
      )
      .join(" / "),
  );
}
if (process.env.CARTON_FINDER_REPORT)
  writeFileSync(
    process.env.CARTON_FINDER_REPORT,
    JSON.stringify(rows, null, 2),
  );
