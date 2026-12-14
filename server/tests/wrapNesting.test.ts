import { expect, test } from "@jest/globals";
import { calculateWrapNest, suggestWrapTilePlan, wrapTileGeometry, type WrapLine } from "@shared/wrapNesting";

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
  expect(first.productionIn).toBeNull();
  expect(first.billableIn).toBeNull();
  expect(result.productionIn).toBeNull();
  expect(result.billableIn).toBeNull();
  expect(calculateWrapNest([{ ...lines[0], quantity: 4 }], config).placedCopies).toBe(4);
});

const tiledAssumptions = { usableWidthIn: 50, spacingIn: 0.25, leadIn: 0, trailIn: 0,
  billingIncrementIn: 12, billingScope: "run" as const };
const oversized = { ...referenceLines[0], widthIn: 73, heightIn: 60, quantity: 1, rotationLocked: true };
const installed = { lineId: oversized.id, overlapIn: 1, finishedWidthsIn: [40], rotated: false };

test("editable seams preserve finished width and printed tiles share the nest with intact graphics", () => {
  const geometry = wrapTileGeometry(oversized, tiledAssumptions, installed);
  expect(geometry.tiles?.map(tile => [tile.finishedWidthIn, tile.w])).toEqual([[40, 41], [33, 33]]);
  const intact = { ...oversized, id: "intact", number: 2, widthIn: 21 };
  const lines = [oversized, intact];
  const result = calculateWrapNest(lines, tiledAssumptions, [{ ...installed, finishedWidthsIn: [27] }]);
  expect(result).toMatchObject({ requestedCopies: 2, placedCopies: 2, placedTiles: 2,
    finishedAreaSqFt: calculateWrapNest(lines, tiledAssumptions).finishedAreaSqFt,
  });
  expect(result.occupiedIn).toBeLessThan(121);
  expect(result.billableIn).toBeGreaterThanOrEqual(result.occupiedIn);
  const panel = result.runs[0].panels.find(panel => panel.placements.some(piece => piece.lineId === intact.id))!;
  const tile = panel.placements.find(piece => piece.tile?.index === 1)!;
  const neighbor = panel.placements.find(piece => piece.lineId === intact.id)!;
  expect(tile.w).toBe(28);
  expect(tile.y).toBe(neighbor.y);
  expect(Math.max(tile.x - neighbor.x - neighbor.w, neighbor.x - tile.x - tile.w)).toBeGreaterThanOrEqual(0.25);
});

test("three-tile plans use the minimum count, handle a butt seam, and reject invalid seam edits", () => {
  const wide = { ...oversized, widthIn: 120, quantity: 2 };
  const suggestion = suggestWrapTilePlan(wide, tiledAssumptions, 1)!;
  expect(suggestion.finishedWidthsIn).toHaveLength(2);
  const result = calculateWrapNest([wide], tiledAssumptions, [suggestion]);
  expect(result).toMatchObject({ requestedCopies: 2, placedCopies: 2, placedTiles: 6 });
  const placements = result.runs[0].panels.flatMap(panel => panel.placements);
  expect(placements.every(piece => piece.x + piece.w <= 50.000001)).toBe(true);
  for (const copy of [1, 2]) {
    const tiles = placements.filter(piece => piece.copy === copy);
    expect(tiles.map(piece => piece.tile?.index).sort()).toEqual([1, 2, 3]);
    expect(tiles.reduce((width, tile) => width + tile.w, 0)).toBeCloseTo(122);
  }
  expect(suggestWrapTilePlan({ ...wide, widthIn: 100 }, tiledAssumptions, 0)?.finishedWidthsIn).toEqual([50]);
  expect(suggestWrapTilePlan({ ...wide, widthIn: 100 }, tiledAssumptions, 1)?.finishedWidthsIn).toHaveLength(2);
  expect(() => calculateWrapNest([oversized], tiledAssumptions, [{ ...installed, finishedWidthsIn: [50] }])).toThrow(/including overlap/);
  expect(() => calculateWrapNest([oversized], tiledAssumptions, [{ ...installed, finishedWidthsIn: [40, 33] }])).toThrow(/last tile/);
  expect(() => calculateWrapNest([oversized], tiledAssumptions, [installed, installed])).toThrow(/one tile plan/);
});

test("orientation constraints apply to the entire graphic and panel length remains a separate limit", () => {
  const line = { ...oversized, widthIn: 85, heightIn: 73, rotationLocked: false };
  const settings = { ...tiledAssumptions, maxPanelLengthIn: 90, allowRotation: true };
  const plan = { ...installed, rotated: true };
  const result = calculateWrapNest([line], settings, [plan]);
  expect(result.placedCopies).toBe(1);
  expect(result.runs[0].panels.flatMap(panel => panel.placements).every(tile => tile.rotated && tile.h === 85)).toBe(true);
  expect(() => calculateWrapNest([{ ...line, rotationLocked: true }], settings, [plan])).toThrow(/orientation is unavailable/);
  const override = calculateWrapNest([{ ...line, rotationOverride: "allow" }], { ...settings, allowRotation: false }, [plan]);
  expect(override.runs[0].panels).toEqual(result.runs[0].panels);
  expect(() => calculateWrapNest([{ ...line, rotationOverride: "keep" }], settings, [plan])).toThrow(/orientation is unavailable/);
  const tooShort = { ...settings, maxPanelLengthIn: 73, leadIn: 1 };
  expect(calculateWrapNest([line], tooShort).runs[0].unplaced[0].reason).toBe("length");
  expect(() => calculateWrapNest([line], tooShort, [plan])).toThrow(/maximum panel length/);
});
