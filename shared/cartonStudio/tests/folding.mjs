import assert from "node:assert/strict";
import { test } from "node:test";
import { defaults, initialMaterials, designSchema } from "../shared.ts";
import { packedProduct, fitsPacking } from "../packing.ts";
import { pieceMass } from "../finder/product.ts";
import { evaluatePlans } from "../finder/compare.ts";
import { findBoxes } from "../finder/search.ts";
import { trialSeconds } from "../finder/inputs.ts";
const job = {
  length: 16,
  width: 10,
  quantity: 21,
  pack: 10,
  thickness: 0.12,
  pieceWeight: pieceMass("lb/sheet", 5.15, 16, 10, 48, 96),
  extraWeight: 0.25,
  board: { ...initialMaterials()[0], weight: 4 },
  settings: defaults,
  allowed: ["0201"],
  seconds: trialSeconds,
  sheetWidth: 96,
  sheetHeight: 48,
  clearX: 0.25,
  clearY: 0.25,
  clearZ: 0.25,
  stacks: 1,
  orientation: "As entered",
  machine: 0,
  labor: 0,
  supplies: 0,
  prepCost: 0.2,
};
const fold = { mode: "length", confirmed: true };
const first = (r) => r.primary[0].option;
const near = (v, target) =>
  assert.ok(Math.abs(v - target) < 1e-8, v + " vs " + target);
test("Packing requires a current confirmation and the default remains flat", () => {
  for (const mode of ["length", "width", "custom"]) {
    assert.throws(
      () => findBoxes({ ...job, configuration: { mode, confirmed: false } }),
      /permission/,
    );
  }
  assert.throws(
    () => findBoxes({ ...job, configuration: { ...fold, customWidth: 4 } }),
    /custom packing/,
  );
  assert.throws(
    () => findBoxes({ ...job, configuration: { ...fold, mode: "custom" } }),
    /both custom/,
  );
  assert.throws(
    () =>
      findBoxes({
        ...job,
        configuration: {
          ...fold,
          mode: "custom",
          customLength: 10,
          customWidth: 6,
        },
      }),
    /packed thickness/,
  );
  const plans = evaluatePlans(job, true);
  assert.equal(plans.flat, undefined);
  const d = first(plans.selected).design;
  assert.equal(d.length, 16.25);
  assert.equal(d.width, 10.25);
  assert.equal(packedProduct(d.packing).mode, "flat");
});
test("Fold and custom envelopes conserve mass and original dimensions across axis changes", () => {
  for (const [config, l, w, t] of [
    [fold, 8, 10, 0.24],
    [{ ...fold, mode: "width" }, 16, 5, 0.24],
    [
      {
        ...fold,
        mode: "custom",
        customLength: 9,
        customWidth: 8,
        packedThickness: 0.3,
      },
      9,
      8,
      0.3,
    ],
  ]) {
    const input = { ...job, configuration: config };
    const copy = JSON.stringify(input);
    const o = first(findBoxes(input)),
      d = o.design;
    assert.equal(JSON.stringify(input), copy);
    assert.equal(d.length, l + 0.25);
    assert.equal(d.width, w + 0.25);
    near(d.height, 10 * t + 0.25);
    assert.equal(d.packing.length, 16);
    assert.equal(d.packing.width, 10);
    assert.equal(d.packing.thickness, 0.12);
    assert.equal(d.packing.pieceWeight, job.pieceWeight);
    near(o.productLoad, job.pieceWeight * 10);
    near(o.lastWeight, job.pieceWeight + 0.25 + o.tare);
    assert.equal(o.shipping.lastCount, 1);
    assert.ok(fitsPacking(d));
    assert.ok(!fitsPacking({ ...d, height: 1 }));
    assert.ok(
      !designSchema.safeParse({ ...d, approved: true, height: 1 }).success,
    );
    assert.ok(
      !designSchema.safeParse({
        ...d,
        packing: {
          ...d.packing,
          configuration: { ...config, confirmed: false },
        },
      }).success,
    );
  }
});
test("Measured packed stacks outrank overrides, bulge is charged once, and flat control stays independent", () => {
  const v = {
    ...job,
    configuration: { ...fold, extraHeight: 0.125, packedThickness: 0.29 },
    sample: 5,
    measured: 1.55,
  };
  const plans = evaluatePlans(v, true);
  const a = first(plans.flat),
    b = first(plans.selected);
  near(a.design.height, 1.45);
  near(b.design.height, 3.475);
  assert.equal(a.productLoad, b.productLoad);
  assert.equal(a.cost.prep, 0);
  near(b.cost.prep, 4.2);
  near(b.cost.total, b.cost.board + 4.2);
  assert.equal(
    first(findBoxes({ ...v, prepCost: undefined })).cost.total,
    null,
  );
  assert.equal(a.design.packing.measured, undefined);
  assert.equal(findBoxes({ ...v, maxHeight: 3.224 }).primary.length, 0);
  near(first(findBoxes({ ...v, maxHeight: 3.225 })).pack.height, 3.225);
  const auto = first(findBoxes({ ...v, pack: undefined, maxHeight: 3.224 }));
  assert.ok(auto.pack.pieces <= 9);
  const measuredOnly = evaluatePlans({ ...v, thickness: undefined }, true);
  assert.equal(measuredOnly.flat, undefined);
  assert.match(measuredOnly.flatWarning, /original material thickness/);
  assert.equal(
    first(measuredOnly.selected).design.packing.thickness,
    undefined,
  );
});
test("Bulge, offset rotation and partial quantities never alter the finished product", () => {
  const v = {
    ...job,
    configuration: { ...fold, extraHeight: 0.3 },
    orientation: "Quarter turn",
    stacks: 2,
    pack: 8,
    maxHeight: 1.3,
  };
  const o = first(findBoxes(v));
  assert.equal(o.pack.columns * o.pack.rows, 2);
  assert.ok(o.pack.turned);
  near(o.pack.height, 4 * 0.24 + 0.3);
  assert.equal(o.last, 5);
  assert.ok(fitsPacking(o.design));
  near(o.shipping.full.actual - o.shipping.last.actual, 3 * job.pieceWeight);
});
