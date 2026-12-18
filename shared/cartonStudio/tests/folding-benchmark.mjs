import { initialMaterials, defaults } from "../shared.ts";
import { codes, trialSeconds } from "../finder/inputs.ts";
import { evaluatePlans } from "../finder/compare.ts";
import { pieceMass } from "../finder/product.ts";
import { packedProduct, fitsPacking } from "../packing.ts";
import { manufacture } from "../nesting.ts";
import assert from "node:assert/strict";

const input = {
  length: 60,
  width: 42,
  quantity: 60,
  thickness: 4 / 25.4,
  pieceWeight: pieceMass("lb/sheet", 5.15, 60, 42, 48, 96),
  extraWeight: 0.25,
  board: { ...initialMaterials()[0], weight: 4 },
  settings: defaults,
  allowed: codes,
  seconds: trialSeconds,
  sheetWidth: 96,
  sheetHeight: 48,
  clearX: 0.25,
  clearY: 0.25,
  clearZ: 0.25,
  stacks: 1,
  orientation: "Either",
  configuration: { mode: "length", confirmed: true },
};
assert.equal(input.pieceWeight, 2.81640625);
for (const maxWeight of [35, 40, 48, 50]) {
  const job = { ...input, maxWeight };
  const { selected, flat } = evaluatePlans(job, true);
  for (const [key, r] of [
    ["flat", flat],
    ["folded", selected],
  ]) {
    const o = r.primary[0]?.option;
    assert.ok(o, key + " plan at " + maxWeight);
    if (key === "folded") {
      assert.equal(o.shipping.handling, o.cartons);
      assert.ok(o.shipping.full.reasons.some((m) => m.includes("Second side")));
    } else assert.equal(o.shipping.large, o.cartons);
    const { design: d, shipping: s } = o;
    const p = packedProduct(d.packing);
    assert.equal(d.packing.pieceWeight, input.pieceWeight);
    assert.equal(p.length, key === "flat" ? 60 : 30);
    assert.equal(p.width, 42);
    assert.equal(p.thickness, (key === "flat" ? 4 : 8) / 25.4);
    assert.equal(d.pieces * (o.cartons - 1) + o.last, input.quantity);
    assert.ok(fitsPacking(d));
    assert.ok(o.heaviest <= maxWeight && o.lastWeight <= maxWeight);
    const snap = manufacture(d);
    assert.equal(snap.metrics.total, o.cost.board);
    console.log(
      maxWeight,
      key,
      d.style,
      d.pieces,
      o.cartons,
      o.last,
      o.heaviest,
      o.lastWeight,
      o.sheets,
      o.cost.board,
      s.outside,
      s.full.dim,
      s.billable,
      s.handling,
      s.large,
      s.full.reasons,
    );
  }
  const measured = evaluatePlans(
    {
      ...job,
      sample: 10,
      measured: 3.4,
      configuration: { ...job.configuration, extraHeight: 0.125 },
    },
    false,
  ).selected.primary[0].option;
  assert.ok(measured.heaviest <= maxWeight);
  assert.equal(measured.design.packing.pieceWeight, input.pieceWeight);
  assert.ok(
    Math.abs(
      measured.design.height -
        (0.34 * measured.pack.perStack + 0.125 + input.clearZ),
    ) < 1e-8,
  );
  console.log(
    maxWeight,
    "measured",
    measured.pack.pieces,
    measured.cartons,
    measured.last,
    measured.heaviest,
    measured.lastWeight,
    measured.cost.board,
    measured.shipping.billable,
  );
  const blocked = evaluatePlans({ ...job, pack: 28 }, true);
  for (const r of [blocked.selected, blocked.flat]) {
    assert.equal(r.primary.length, 0);
    assert.ok(r.warnings.some((w) => w.includes("78.86")));
  }
}
