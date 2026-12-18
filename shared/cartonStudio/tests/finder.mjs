import { test } from "node:test";
import assert from "node:assert/strict";
import { initialMaterials, defaults } from "../shared.ts";
import { findBoxes } from "../finder/search.ts";
import {
  trialSeconds,
  codes,
  requestSchema,
  toInches,
} from "../finder/inputs.ts";
import { manufacture } from "../nesting.ts";
import { estimate, timing } from "../optimizer/score.ts";
const board = initialMaterials()[0];
const job = {
  length: 12,
  width: 8,
  quantity: 103,
  pack: 10,
  thickness: 0.2,
  board,
  settings: defaults,
  allowed: ["0201"],
  seconds: trialSeconds,
  sheetWidth: 96,
  sheetHeight: 48,
  clearX: 0.5,
  clearY: 0.25,
  clearZ: 0.375,
  orientation: "As entered",
  stacks: 1,
};
const search = (fields) => findBoxes({ ...job, ...fields });
const top = (fields) => search(fields).primary[0]?.option;
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " vs " + b);
const rates = { machine: 72, labor: 18, supplies: 0.5 };
const weights = {
  pieceWeight: 0.5,
  extraWeight: 0.1,
  board: { ...board, weight: 4 },
};
test("Fixed run, measured stack precedence, independent clearances and a partial final carton", () => {
  const r = search({ sample: 20, measured: 3, thickness: 0.01 });
  assert.equal(r.primary.length, 1);
  const { labels, option: o } = r.primary[0];
  assert.deepEqual(labels, ["Recommended", "Fewest cartons"]);
  assert.deepEqual(
    [
      o.design.length,
      o.design.width,
      o.design.height,
      o.cartons,
      o.last,
      o.pack.pieces,
    ],
    [12.5, 8.25, 1.875, 11, 3, 10],
  );
  assert.equal(o.heaviest, null);
  assert.equal(o.tare, null);
  assert.equal(o.cost.total, null);
  assert.equal(o.cost.perPiece, null);
  assert.equal(o.cost.board, o.sheets * board.cost);
  const under = top({ quantity: 3 });
  assert.equal(under.last, 3);
  assert.equal(under.design.pieces, 10);
  assert.equal(under.design.height, 2.375);
});
test("Even and uneven stacks respect fixed pack size, orientation and height", () => {
  assert.equal(top({ maxHeight: 1 }), undefined);
  const o = top({
    stacks: 2,
    maxHeight: 1,
    pack: 9,
    orientation: "Quarter turn",
  });
  assert.equal(o.pack.perStack, 5);
  assert.equal(o.pack.columns * o.pack.rows, 2);
  assert.equal(o.pack.turned, true);
  assert.equal(o.design.length, o.pack.columns * 8 + 0.5);
  assert.equal(o.design.width, o.pack.rows * 12 + 0.25);
  assert.equal(o.design.height, 1.375);
  assert.equal(o.last, 4);
  const auto = top({ maxHeight: 1, pack: undefined, stacks: 2 });
  assert.ok(auto.pack.perStack <= 5 && auto.design.pieces <= 10);
});
test("Metric layers are multiplied before rounding at the stack limit", () => {
  const metric = {
    thickness: toInches(4, "mm"),
    pack: 60,
    maxHeight: toInches(240, "mm"),
    quantity: 60,
  };
  const o = top(metric);
  near(o.design.height, 240 / 25.4 + 0.375);
  assert.equal(top({ ...metric, maxHeight: 239.99 / 25.4 }), undefined);
  assert.equal(
    top({
      ...metric,
      pack: undefined,
      quantity: 60,
      allowed: ["0300"],
      width: 20,
      length: 60,
    }).design.pieces,
    60,
  );
});
test("Payload alone is insufficient to enforce the weight limit", () => {
  assert.throws(() => top({ maxWeight: 6 }), /product weight/);
  assert.throws(
    () => top({ ...weights, maxWeight: 6, extraWeight: undefined }),
    /supplies weight/,
  );
  const o = top(weights);
  near(o.tare, (4 * o.area) / (48 * 96));
  near(o.heaviest, 5.1 + o.tare);
  near(o.lastWeight, 1.6 + o.tare);
  assert.equal(top({ ...weights, maxWeight: 5.1 }), undefined);
  assert.equal(top({ ...weights, maxWeight: o.heaviest }).design.pieces, 10);
  const auto = top({ ...weights, maxWeight: 5.1, pack: undefined });
  assert.ok(auto.heaviest <= 5.1 && auto.design.pieces < 10);
  assert.equal(
    top({ ...weights, quantity: 3, maxWeight: o.lastWeight }).cartons,
    1,
  );
});
test("Machine time and separate supplies and labor reconcile with native manufacturing", () => {
  const r = search({ ...rates, seconds: { "0201": 90 }, sheetPrice: 7.25 });
  const { labels, option: o } = r.primary[0];
  assert.deepEqual(labels, [
    "Recommended",
    "Lowest estimated cost",
    "Fewest cartons",
  ]);
  const s = manufacture(o.design),
    e = estimate(s);
  near(o.tooling.cut, e.cut / timing.cut);
  near(o.tooling.crease, e.crease / timing.crease);
  near(o.cost.machine, e.seconds / 50);
  near(o.cost.labor, (11 * 90) / 200);
  near(o.cost.supplies, 5.5);
  near(o.cost.board, 7.25 * s.metrics.sheets);
  near(o.cost.perPiece * job.quantity, o.cost.total);
  near(
    o.cost.total,
    o.cost.board + o.cost.machine + o.cost.supplies + o.cost.labor,
  );
  const incomplete = search({
    ...rates,
    allowed: ["0201", "0202"],
    supplies: undefined,
  });
  assert.ok(
    incomplete.primary.every(
      (p) =>
        !p.labels.includes("Lowest estimated cost") &&
        p.option.cost.total === null,
    ),
  );
  assert.equal(top({ ...rates, sheetWidth: 90 }).cost.total, null);
  assert.equal(top({ ...rates, sheetPrice: 0 }).cost.total, null);
  assert.ok(top({ machine: 0, labor: 0, supplies: 0 }).cost.total > 0);
});
test("Complete paired sets include tare for both parts, even with an odd final carton", () => {
  const o = top({
    ...weights,
    ...rates,
    allowed: ["0300"],
    length: 36,
    width: 24,
    quantity: 101,
    pack: 50,
    thickness: 3 / 16,
  });
  const { components, metrics } = manufacture(o.design);
  assert.ok(o.plan.sets >= 3);
  assert.equal(o.last, 1);
  assert.equal(
    o.sheets,
    o.plan.baseSheets + o.plan.lidSheets + o.plan.mixedSheets,
  );
  near(o.tare, ((components.base.area + components.lid.area) * 4) / (96 * 48));
  near(o.cost.board, metrics.total);
});
test("Rank by complete run cost and keep each distinct winner once", () => {
  const r = search({
    allowed: ["0201", "0202", "0203"],
    labor: 60,
    machine: 1,
    supplies: 0,
    seconds: { "0201": 1000, "0202": 1000, "0203": 1 },
  });
  const options = [...r.primary.map((a) => a.option), ...r.others];
  assert.equal(options.length, 3);
  const cheapest = r.primary.find((p) =>
    p.labels.includes("Lowest estimated cost"),
  ).option;
  assert.equal(
    cheapest.cost.total,
    Math.min(...options.map((o) => o.cost.total)),
  );
  assert.equal(cheapest.design.style, "0203");
  assert.equal(
    new Set(options.map((o) => JSON.stringify(o.design))).size,
    options.length,
  );
  assert.ok(r.primary.length <= 3);
});
test("Linked inventory constraints and unusable requests fail closed", () => {
  const linked = { ...board, inventoryId: "stock" };
  for (const patch of [
    { quantity: 0 },
    { pack: 1.5 },
    { stacks: 5 },
    { clearX: -0.01 },
    { measured: 1 },
    { sample: 2 },
    { thickness: undefined },
    { allowed: [] },
    { seconds: {} },
    { board: linked, sheetPrice: 1 },
    { board: linked, sheetWidth: 100 },
    { board: { ...board, active: false } },
  ])
    assert.equal(
      requestSchema.safeParse({ ...job, ...patch }).success,
      false,
      JSON.stringify(patch),
    );
  const r = search({ sheetWidth: 8, allowed: codes });
  assert.equal(r.primary.length, 0);
  assert.equal(r.excluded.length, 14);
  assert.equal(r.refined, 0);
});
test("Bounded candidate generation screens oversize runs before nesting", () => {
  const r = search({
    length: 130,
    width: 180,
    quantity: 100000000,
    pack: undefined,
    allowed: codes,
    stacks: 4,
    orientation: "Either",
  });
  assert.equal(r.checked, 0);
  assert.equal(r.refined, 0);
  assert.equal(r.excluded.length, 14);
});
