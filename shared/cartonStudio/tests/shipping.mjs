import { test } from "node:test";
import assert from "node:assert/strict";
import { initialMaterials, newDesign, defaults } from "../shared.ts";
import { parcel, shipment, exterior } from "../shipping.ts";
import { daily, titan } from "../policy.ts";
import { pieceMass } from "../finder/product.ts";
import { codes, trialSeconds } from "../finder/inputs.ts";
import { findBoxes } from "../finder/search.ts";
import { manufacture } from "../baseline.ts";
const tolerance = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " vs " + b);
const board = { ...initialMaterials()[0], weight: 4 };
test("Product basis conversions and incomplete measurements", () => {
  tolerance(pieceMass("lb/ft²", 0.25, 24, 36), 1.5);
  tolerance(pieceMass("lb/sheet", 8, 24, 36, 96, 48), 1.5);
  tolerance(pieceMass("g/m²", 453.59237, 1 / 0.0254, 1 / 0.0254), 1);
  tolerance(pieceMass("lb/sample", 7.5, 24, 36, undefined, undefined, 5), 1.5);
  assert.equal(pieceMass("lb/sheet", 5, 10, 12), undefined);
  assert.equal(pieceMass("lb/sample", 5, 10, 12, 0, 0, 2.5), undefined);
});
test("Daily domestic actual, DIM, minimum charges and package precedence", () => {
  for (const [limit, below, above] of [
    [50, "Standard", "Additional Handling"],
    [110, "Additional Handling", "Large Package"],
    [150, "Large Package", "Over maximum"],
  ]) {
    for (const delta of [-0.001, 0, 0.001]) {
      const r = parcel([8, 9, 10], limit + delta);
      assert.equal(r.tier, delta > 0 ? above : below);
      assert.equal(r.pounds, limit + Number(delta > 0));
    }
  }
  for (const [limit, size, below, above] of [
    [48, (x) => [x, 5, 4], "Standard", "Additional Handling"],
    [30, (x) => [31, x, 3], "Standard", "Additional Handling"],
    [96, (x) => [x, 6, 3], "Additional Handling", "Large Package"],
    [108, (x) => [x, 6, 3], "Large Package", "Over maximum"],
    [105, (x) => [x - 68, 22, 12], "Standard", "Additional Handling"],
    [130, (x) => [x - 80, 32, 8], "Additional Handling", "Large Package"],
    [165, (x) => [x - 100, 30, 20], "Large Package", "Over maximum"],
  ])
    for (const delta of [-1, 0, 0.001]) {
      const p = parcel(size(limit + delta), 5);
      assert.equal(
        p.tier,
        delta > 0 ? above : below,
        limit + " / " + delta + " / " + p.reasons,
      );
    }
  assert.equal(parcel([10, 10, 10], 0.14 * 350 + 1).tier, "Standard");
  const incomplete = shipment(
    manufacture({ ...newDesign("0201", board, defaults), pieces: 10 }),
    { pieceWeight: 16 },
  );
  assert.equal(incomplete.full.tier, "Over maximum");
  assert.equal(incomplete.billable, null);
  assert.equal(parcel([48.01, 2, 2], 3).billable, 40);
  assert.equal(parcel([97, 2, 2], 3).billable, 90);
  assert.equal(parcel([48, 2, 2], 3).minimum, 0);
  assert.equal(parcel([12, 8, 1], 2).tier, "Additional Handling");
  assert.equal(parcel([12, 8, 1.001], 2).tier, "Standard");
  assert.equal(parcel([12, 8, 2], 5, false).minimum, 0);
  assert.equal(parcel([50, 8, 2], 52).minimum, 0);
  assert.equal(parcel([10.1, 9.1, 8.1], 1).dim, Math.ceil(990 / 139));
  assert.equal(
    parcel([10.1, 9.1, 8.1], 1, true, { ...titan, divisor: 166 }).dim,
    Math.ceil(990 / 166),
  );
  for (const x of [47.99, 48, 48.01])
    assert.equal(parcel([10, 10, 10], x).tier, "Standard");
  assert.equal(parcel([109, 2, 2], 10).billable, null);
  assert.equal(parcel([12, 9, 2], null).tier, "Unverified");
  assert.equal(parcel([60, 30, 5], null).billable, null);
  assert.equal(parcel([1, 30, 60], null).long, 60);
  assert.equal(
    parcel([60, 20, 2], 8, true, { ...titan, mode: "Freight" }).tier,
    "Off",
  );
});
test("Rounded cubic thresholds even with overlapping triggers", () => {
  for (const [cube, sides] of [
    [10368, [36, 24, 12]],
    [17280, [40, 27, 16]],
  ]) {
    for (const delta of [-1, 0, 0.001]) {
      const [x, y, z] = sides;
      const r = parcel([x + delta, y, z], 4);
      assert.equal(
        r.reasons.some((msg) => msg.includes(String(cube))),
        delta > 0,
      );
      if (!delta) assert.equal(r.cube, cube);
    }
  }
  assert.equal(
    parcel([12, 12, 12], 1, true, titan, {
      ...daily,
      handling: { ...daily.handling, cube: 1000 },
    }).tier,
    "Additional Handling",
  );
});
test("Every style uses assembled outside dimensions and counts a partial final shipment once", () => {
  for (const code of codes) {
    const d = { ...newDesign(code, board, defaults), quantity: 21, pieces: 10 };
    const s = manufacture(d),
      o = shipment(s, { pieceWeight: 5, extraWeight: 0.5 });
    assert.deepEqual(o.outside, exterior(d));
    assert.ok(
      o.outside.every((v, i) => v > [d.length, d.width, d.height][i]),
      code,
    );
    assert.ok(o.full.actual > 50 && o.last.actual < 50);
    assert.equal(o.lastCount, 1);
    assert.equal(o.billable, 2 * o.full.billable + o.last.billable);
    assert.equal(o.overweight, 2);
    assert.equal(shipment(s, {}).billable, null);
  }
  const d = newDesign("0300", board, defaults);
  assert.ok(exterior({ ...d, tray: { ...d.tray, lidHeight: 6 } })[2] > 6);
  assert.ok(
    exterior(newDesign("0203", board, defaults))[2] >
      exterior(newDesign("0201", board, defaults))[2],
  );
});
const v = {
  length: 12,
  width: 8,
  quantity: 120,
  pack: 10,
  thickness: 0.15,
  board,
  settings: defaults,
  allowed: codes,
  seconds: trialSeconds,
  sheetWidth: 96,
  sheetHeight: 48,
  clearX: 0.25,
  clearY: 0.25,
  clearZ: 0.25,
  orientation: "As entered",
  stacks: 1,
};
test("Mandatory constraints cannot be overridden by ranking, soft targets remain advisory", () => {
  const strict = {
    ...v,
    closures: ["Tuck lock"],
    enclosed: true,
    corners: true,
    preferredPack: 20,
    preferredWeight: 2,
    extraWeight: 0,
    pieceWeight: 1,
  };
  const r = findBoxes(strict);
  const o = r.primary[0].option;
  assert.equal(o.design.pieces, 10);
  assert.equal(o.shipping.overweight, 12);
  assert.ok(["0426", "0427"].includes(o.design.style));
  assert.ok(
    r.excluded.some((x) => x.style === "CJ-N" && x.reason.includes("corners")),
  );
  for (const key of ["maxLength", "maxWidth", "maxCartonHeight", "maxWeight"])
    assert.equal(findBoxes({ ...strict, [key]: 1 }).primary.length, 0);
  const heavy = { ...v, allowed: ["0201"], pieceWeight: 16, extraWeight: 0 };
  const blocked = findBoxes(heavy);
  assert.deepEqual(blocked.primary[0].labels, ["Repack or use freight"]);
  const split = findBoxes({ ...heavy, pack: undefined });
  assert.ok(
    split.primary.length && split.primary.every((p) => !p.option.shipping.over),
  );
  const a = findBoxes({ ...v, length: 48, allowed: ["0409", "0300"] });
  assert.ok(a.warnings.some((w) => w.includes("unavoidable")));
  assert.ok(a.primary[0].option.shipping.full.long > 48);
  assert.ok(a.primary[0].option.shipping.handling);
  assert.ok(
    findBoxes({ ...v, mode: "Local delivery", allowed: ["0201"] }).primary[0]
      .option.shipping.full.dim === null,
  );
});
