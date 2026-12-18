import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { initialMaterials, defaults } from "../shared.ts";
import { findBoxes } from "../finder/search.ts";
import { trialSeconds, codes } from "../finder/inputs.ts";
import { manufacture } from "../nesting.ts";
import { shipment } from "../shipping.ts";
// Synthetic scale readings for local comparisons only. No inventory or Titan policy.
const board = { ...initialMaterials()[0], weight: 4 };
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
  extraWeight: 0.25,
};
const rows = [];
for (const [name, product] of [
  [
    "Oppboga",
    {
      quantity: 9100,
      length: 36,
      width: 8,
      measured: 8.25,
      sample: 100,
      pieceWeight: 0.4,
    },
  ],
  [
    "Foam",
    {
      quantity: 100,
      length: 24,
      width: 36,
      thickness: 3 / 16,
      pieceWeight: 1.5,
    },
  ],
  [
    "Coroplast",
    {
      quantity: 60,
      length: 60,
      width: 20,
      thickness: 4 / 25.4,
      pieceWeight: 1.25,
    },
  ],
  [
    "Yard",
    {
      quantity: 100,
      length: 18,
      width: 24,
      thickness: 4 / 25.4,
      pieceWeight: 0.6,
    },
  ],
  [
    "48 inch",
    { quantity: 12, length: 48, width: 12, thickness: 0.125, pieceWeight: 0.8 },
  ],
]) {
  for (const maxWeight of [35, 40, 50]) {
    const start = performance.now(),
      r = findBoxes({ ...common, ...product, maxWeight }),
      ms = performance.now() - start;
    const o = r.primary[0]?.option;
    assert.ok(o, name);
    for (const p of [...r.primary.map((x) => x.option), ...r.others]) {
      assert.ok(p.heaviest <= maxWeight && p.lastWeight <= maxWeight);
      assert.equal(p.last + (p.cartons - 1) * p.pack.pieces, product.quantity);
      const s = manufacture(p.design);
      assert.equal(s.metrics.total, p.cost.board);
      assert.equal(shipment(s, p.load).billable, p.shipping.billable);
    }
    if (product.length >= 48)
      assert.ok(r.warnings.some((w) => w.includes("unavoidable")));
    const row = {
      name,
      maxWeight,
      style: o.design.style,
      pack: o.pack.pieces,
      cartons: o.cartons,
      last: o.last,
      board: o.cost.board,
      lb: +o.heaviest.toFixed(3),
      lastLb: +o.lastWeight.toFixed(3),
      handling: o.shipping.handling,
      large: o.shipping.large,
      billed: o.shipping.billable,
      ms: Math.round(ms),
    };
    rows.push(row);
    console.log(Object.values(row).join(" "));
  }
}
if (process.env.CARTON_FIT_REPORT)
  writeFileSync(
    process.env.CARTON_FIT_REPORT,
    JSON.stringify(
      { board: board.weight, extraWeight: common.extraWeight, rows },
      null,
      2,
    ),
  );
