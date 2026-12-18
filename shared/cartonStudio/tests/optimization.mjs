import { Buffer } from "node:buffer";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import {
  initialMaterials,
  newDesign,
  defaults,
  strategies,
} from "../shared.ts";
import { manufacture, reprice } from "../nesting.ts";
import { optimize } from "../optimizer/plan.ts";
import { estimate, better } from "../optimizer/score.ts";
import { patterns } from "../optimizer/search.ts";
import {
  conflict,
  render,
  orient,
  commonCuts,
  exterior,
} from "../optimizer/contours.ts";
import { serialize } from "../exporters.ts";
const board = initialMaterials()[0];
const returns = { ...newDesign("CJ-N", board, defaults), quantity: 100 };
const tray = newDesign("0300", board, defaults);
const polygon = (width, height, points) => ({
  width,
  height,
  lines: points.map((p, i) => [
    "Cut",
    ...p,
    ...points[(i + 1) % points.length],
  ]),
});
const L = polygon(4, 4, [
  [0, 0],
  [4, 0],
  [4, 1],
  [1, 1],
  [1, 4],
  [0, 4],
]);
const square = polygon(2, 2, [
  [0, 0],
  [2, 0],
  [2, 2],
  [0, 2],
]);
const item = (page, x, y, a = 0) => ({ shape: orient(page, 0, a), x, y });
const stock = { width: 6, height: 6, margin: 0, gap: 0, orientation: "Y" };
test("Concave cuts, holes in the bounding box, containment, crossings and malformed blanks", () => {
  const a = item(L, 0, 0);
  assert.equal(exterior(L).length, 6);
  assert.equal(conflict(a, item(square, 1, 1), 0), false);
  assert.equal(conflict(a, item(square, 1, 1), 0.01), true);
  assert.equal(conflict(a, item(square, 1.25, 1.25), 0.25), false);
  assert.equal(conflict(a, item(square, 0.99, 1), 0), true);
  assert.equal(conflict(a, a, 0), true);
  assert.equal(conflict(item(square, 0, 0), item(square, 1, 0), 0), true);
  const big = polygon(5, 5, [
    [0, 0],
    [5, 0],
    [5, 5],
    [0, 5],
  ]);
  assert.equal(conflict(item(big, 0, 0), item(square, 1, 1), 0), true);
  assert.throws(() => exterior({ ...L, lines: L.lines.slice(1) }));
  assert.throws(() =>
    exterior({ ...L, lines: [...L.lines, ["Cut", 1, 1, 2, 2]] }),
  );
  assert.throws(() =>
    exterior({ ...L, lines: [...L.lines, ["Crease", 1, 1, 2, 2]] }),
  );
  assert.throws(() => exterior({ ...L, lines: [...L.lines, L.lines[0]] }));
  assert.throws(() => render([a, item(square, 0.1, 0)], stock));
  assert.throws(() => render([a], { ...stock, margin: 0.1 }));
  assert.throws(() => render([item(square, 0, 0, 90)], stock));
  assert.throws(() =>
    render([item(square, 0, 0, 180)], { ...stock, orientation: "X" }),
  );
  assert.doesNotThrow(() =>
    render([item(square, 0, 0, 270)], { ...stock, orientation: "X" }),
  );
  const constrained = { ...stock, width: 5, height: 4 };
  let interlock = false;
  patterns([L], constrained, true, (list) => {
    if (list.length === 2 && !conflict(...list, 0)) {
      render(list, constrained);
      interlock = true;
    }
  });
  assert.ok(interlock);
});
test("Sloped unions preserve distinct close cuts, scores and beveled edge lengths", () => {
  const score = ["Crease", 0, 0, 3, 3];
  const lines = [
    ["Cut", 2, 2, 0, 0],
    ["Cut", 4, 4, 1, 1],
    ["Cut", 4, 4, 5, 5],
    ["Cut", 0, 0.001, 1, 1.001],
    score,
  ];
  assert.deepEqual(commonCuts(lines), [score, ["Cut", 0, 0, 5, 5], lines[3]]);
  const part = { ...square, lines: [...square.lines, ["Crease", 0, 1, 2, 1]] };
  const page = render([item(part, 0, 0), item(part, 2, 0)], stock);
  assert.equal(page.lines.filter((l) => l[0] === "Crease").length, 2);
  assert.equal(page.lines.filter((l) => l[0] === "Cut").length, 5);
});
test("A cubic travels with its four exact controls at every allowed angle", () => {
  const part = manufacture(tray).components.base;
  assert.ok(exterior(part).length > 30);
  for (const angle of [0, 90, 180, 270]) {
    const placed = render([item(part, 2, 3, angle)], {
      ...stock,
      width: 48,
      height: 48,
      margin: 1,
      orientation: "Auto",
    });
    assert.equal(placed.cubics.length, 4);
    for (let i = 0; i < 4; i++)
      for (let k = 1; k <= 7; k += 2) {
        const x = part.cubics[i][k],
          y = part.cubics[i][k + 1];
        const [u, v] = [
          [x, y],
          [part.height - y, x],
          [part.width - x, part.height - y],
          [y, part.width - x],
        ][angle / 90];
        assert.ok(Math.abs(placed.cubics[i][k] - 2 - u) < 1e-8);
        assert.ok(Math.abs(placed.cubics[i][k + 1] - 3 - v) < 1e-8);
      }
  }
});
for (const strategy of strategies)
  test(strategy + " cannot downgrade a grid or quick winner", () => {
    for (const d of [returns, tray]) {
      const quick = optimize(d, { strategy, deep: false }),
        full = optimize(d, { strategy, deep: true });
      assert.ok(
        !better(estimate(full.baseline), estimate(full.best), strategy),
      );
      assert.ok(!better(estimate(quick.best), estimate(full.best), strategy));
      assert.deepEqual(manufacture(full.best.design), full.best);
      assert.deepEqual(full.best.blank, full.baseline.blank);
      assert.ok(estimate(full.best).sets >= full.best.metrics.cartons);
      assert.equal(
        reprice(full.best, { ...full.best.design, cost: 9 }).sheet,
        full.best.sheet,
      );
    }
  });
test("Set yield, tool time, clearance and stock boundaries", () => {
  const settings = { strategy: "Balanced", deep: true };
  const s = optimize(returns, settings);
  assert.equal(s.baseline.metrics.yield, 10);
  assert.equal(s.best.metrics.yield, 15);
  assert.equal(s.best.metrics.sheets, 7);
  const set = optimize(tray, settings);
  assert.equal(set.best.plan.type, "Mixed");
  assert.equal(set.best.plan.sets, 1);
  assert.equal(set.best.metrics.sheets, 1);
  assert.equal(set.best.sheet.cubics.length, 8);
  const time = optimize(
    { ...returns, quantity: 1 },
    { ...settings, strategy: "Minimum cutting time" },
  );
  assert.ok(estimate(time.best).seconds < estimate(time.baseline).seconds);
  const free = optimize(
    { ...returns, commonLine: false, clearance: 0.125 },
    settings,
  );
  assert.ok(free.best.metrics.yield >= free.baseline.metrics.yield);
  assert.throws(() => manufacture({ ...returns, clearance: 0.1 }));
  assert.throws(() =>
    manufacture({ ...returns, commonLine: false, clearance: 0.0001 }),
  );
  const no = optimize({ ...returns, sheetWidth: 2 }, settings);
  assert.equal(no.best.sheet, null);
  for (const s of ["0201", "0203"]) {
    const d =
      s === "0201"
        ? newDesign(s, board, defaults)
        : { ...newDesign(s, board, defaults), height: 7.75, flap: 7.9375 };
    const historical = manufacture(d);
    for (const ext of ["pdf", "svg", "dxf"]) {
      const original = readFileSync(
        new URL(
          "./fixtures/" + (s === "0201" ? "B" : "A") + "-sheet." + ext,
          import.meta.url,
        ),
      );
      assert.deepEqual(
        Buffer.from(serialize(historical, "sheet", ext)),
        original,
      );
    }
  }
});
test("No eager geometry or search in order, registry or designer imports", async () => {
  for (const entry of [
    "client/src/modules/cartonStudio/OrderPackaging.tsx",
    "server/modules/cartonStudio/routes.ts",
    "client/src/modules/cartonStudio/index.tsx",
    "client/src/modules/cartonStudio/Designer.tsx",
    "client/src/modules/cartonStudio/finder/Finder.tsx",
  ]) {
    const result = await build({
      entryPoints: [entry],
      write: false,
      metafile: true,
      bundle: true,
      format: "esm",
      packages: "external",
      platform: "node",
      loader: { ".css": "empty" },
      plugins: [
        {
          name: "boundaries",
          setup(b) {
            b.onResolve({ filter: /.*/ }, (args) => {
              if (
                args.kind === "dynamic-import" ||
                args.path.startsWith("@/") ||
                args.path.startsWith("../../") ||
                (args.path.startsWith("@shared/") &&
                  !args.path.startsWith("@shared/cartonStudio/"))
              )
                return { path: args.path, external: true };
            });
          },
        },
      ],
    });
    const inputs = Object.keys(result.metafile.inputs);
    assert.ok(
      !inputs.some((f) =>
        /optimizer\/(search|plan|contours)|nesting.worker|finder\/(search|finder.worker)/.test(
          f,
        ),
      ),
      inputs.join(),
    );
    if (!entry.endsWith("Designer.tsx"))
      assert.ok(
        !inputs.some((f) =>
          /\/(nesting|baseline|geometry|trayPlan|curves|centerJoint|exporters|tray0300|library|integrations|folders\/(generate|panels))\.ts/.test(
            f,
          ),
        ),
        inputs.join(),
      );
  }
});
