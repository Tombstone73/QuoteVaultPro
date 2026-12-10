import { expect, test } from "@jest/globals";
import { calculateWrapNest, type WrapLine } from "@shared/wrapNesting";

const referenceLines: WrapLine[] = [[2,23.12,9.53],[2,28.52,12.25],[3,24,24],[4,24,13],[6,33,3.5],[2,12,12],[4,29,14.5]]
  .map(([quantity, widthIn, heightIn], index) => ({
    id: String(index), number: index + 1, label: "Wrap " + (index + 1), quantity, widthIn, heightIn,
    film: { id: "film", label: "Wrap film" }, laminate: { id: "matte", label: "Matte" }, rotationLocked: false,
  }));
const assumptions = { usableWidthIn: 50, spacingIn: 0.1875, allowRotation: true, maxPanelLengthIn: 96 };

test("the invoice #21224 benchmark fits all 23 identified copies within two 96 in panels", () => {
  const result = calculateWrapNest(referenceLines, assumptions);
  expect(result.runs).toHaveLength(1);
  expect(result.runs[0].panels).toHaveLength(2);
  expect(result.occupiedIn).toBeLessThanOrEqual(148);
  expect(result.productionIn).toBeNull();
  expect(result.billableIn).toBeNull();
  const copies = new Set<string>();
  for (const panel of result.runs[0].panels) {
    expect(panel.occupiedIn).toBeLessThanOrEqual(96);
    panel.placements.forEach((p, index) => {
      const source = referenceLines.find(line => line.id === p.lineId)!;
      expect(p.copy).toBeGreaterThanOrEqual(1);
      expect(p.copy).toBeLessThanOrEqual(source.quantity);
      expect([p.w, p.h]).toEqual(p.rotated ? [source.heightIn, source.widthIn] : [source.widthIn, source.heightIn]);
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + p.w).toBeLessThanOrEqual(50.000001);
      expect(p.y + p.h).toBeLessThanOrEqual(panel.occupiedIn + 0.000001);
      expect(copies.has(p.lineId + ":" + p.copy)).toBe(false);
      copies.add(p.lineId + ":" + p.copy);
      for (const q of panel.placements.slice(0, index)) {
        const separation = Math.max(p.x - q.x - q.w, q.x - p.x - p.w, p.y - q.y - q.h, q.y - p.y - p.h);
        expect(separation).toBeGreaterThanOrEqual(0.187499);
      }
    });
  }
  expect(copies.size).toBe(23);
  expect(result.placedCopies).toBe(23);
});

test("compatible lines group; rotations, allowances, rejected copies and changes in quantity remain explicit", () => {
  const copy = (id: string, heightIn: number, widthIn: number, rotationLocked = false, laminate = referenceLines[0].laminate): WrapLine =>
    ({ ...referenceLines[0], id, quantity: 1, heightIn, widthIn, rotationLocked, laminate });
  const lines = [copy("locked", 49, 8, true), copy("similar", 49, 8), copy("too-wide", 8, 52, true),
    copy("gloss", 13, 24, false, { id: "gloss", label: "Gloss" }), copy("unknown", 13, 24, false, null)];
  const config = { ...assumptions, physicalWidthIn: 54, leadIn: 1, trailIn: 2, billingIncrementIn: 12, billingScope: "panel" as const };
  const result = calculateWrapNest(lines, config);
  expect(result.placedCopies).toBe(4);
  expect(result.runs).toHaveLength(3);
  const first = result.runs[0];
  expect(first.unplaced).toMatchObject([{ lineId: "too-wide", copy: 1 }]);
  expect(first.panels.flatMap(panel => panel.placements).find(p => p.lineId === "locked")).toMatchObject({ w: 8, h: 49, rotated: false });
  expect(first.productionIn).toBe(52);
  expect(first.billableIn).toBe(60);
  expect(calculateWrapNest([{ ...lines[0], quantity: 4 }], config).placedCopies).toBe(4);
});
