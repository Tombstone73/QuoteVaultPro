import { expect, test } from "@jest/globals";
import { calculateWrapNest, type WrapLine } from "../../shared/wrapNesting";
import { allocateWrapRun } from "../../shared/wrapPriceAllocation";

const lines: WrapLine[] = [[101.73,49.98,4],[61.44,30.25,2],[92.78,50,1]].map(([widthIn,heightIn,quantity], i) => ({
  id: String(i), number: i+1, label: "Film", film: { id: "film", label: "Vinyl" }, laminate: "none",
  rotationLocked: false, widthIn, heightIn, quantity,
}));
const settings = { physicalWidthIn: 54, usableWidthIn: 50, leadIn: 0, trailIn: 0, allowRotation: true,
  billingIncrementIn: 12, billingScope: "run" as const };

test("round once per run, allocate by original finished area including quantity", () => {
  const result = calculateWrapNest(lines, settings);
  expect(result.placedCopies).toBe(7);
  expect(result.occupiedIn).toBeCloseTo(622.58);
  expect(result.billableIn).toBe(624);
  const pricing = allocateWrapRun(result.runs[0], lines, 54, 400)!;
  expect(pricing.used).toBeCloseTo(233.4675, 4);
  expect(pricing.billed).toBe(234);
  expect(pricing.cents).toBe(93600);
  expect(pricing.shares.map(s => s.baseCents)).toEqual([66342,12125,15133]);
});

test("exact length uses production footage and reconciles fractional cents", () => {
  const result = calculateWrapNest(lines, { ...settings, billingScope: "exact" });
  const price = allocateWrapRun(result.runs[0], lines, 54, 400)!;
  expect(price.cents).toBe(93387);
  expect(price.shares.map(s => s.baseCents)).toEqual([66191,12098,15098]);
});

test("incompatible lines stay separate, incomplete or unpriced runs cannot allocate", () => {
  const split = lines.map((line, i) => i ? line : { ...line, film: { id: "other", label: "Other" } });
  const result = calculateWrapNest(split, { ...settings, leadIn: 2, trailIn: 1 });
  expect(result.runs.length).toBe(2);
  for (const run of result.runs) {
    const price = allocateWrapRun(run, split, 54, 401)!;
    expect(price.shares.map(s => s.id).sort()).toEqual([...run.lineIds].sort());
    expect(price.shares.reduce((sum, s) => sum + s.baseCents, 0)).toBe(price.cents);
    expect(allocateWrapRun(run, split, 54, 0)).toBeNull();
    expect(allocateWrapRun({ ...run, billableIn: null }, split, 54, 400)).toBeNull();
  }
});
