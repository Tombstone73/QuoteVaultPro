import test from "node:test";
import assert from "node:assert/strict";
import {
  initialMaterials,
  materialSchema,
  jointProfile,
  newDesign,
  defaults,
  applyMaterial,
  display,
  inches,
  sameStructure,
} from "../../shared.ts";
import { manufacture, stats } from "../../nesting.ts";
import { serialize } from "../../exporters.ts";
import { checkBlank } from "./verify.mjs";

for (const [style, name, area] of [
  ["CJ-D", "with", 948.625],
  ["CJ-N", "without", 207.78125],
]) {
  test(
    name +
      " dust flaps · reference vectors, units, rotation and independent stock settings",
    () => {
      const board = initialMaterials()[0];
      const d = newDesign(style, board, defaults);
      const s = manufacture(d);
      assert.ok(
        sameStructure(d, {
          ...d,
          centerJoint: { ...d.centerJoint, notes: "Trial 1" },
        }),
      );
      const measured = { ...d.centerJoint, calibration: "Measured" };
      const stock = { ...board, jointProfiles: { [style]: measured } };
      assert.equal(jointProfile(style, stock).calibration, "Measured");
      assert.equal(jointProfile(style, stock, 0.2).calibration, "Provisional");
      if (style === "CJ-D")
        for (const dust of [
          { recess: 0, reach: 5 },
          { recess: 0.1, reach: 0.1 },
        ]) {
          assert.equal(
            materialSchema.safeParse({
              ...board,
              jointProfiles: { "CJ-D": { ...measured, dust } },
            }).success,
            false,
          );
        }
      assert.equal(s.structure.endReturn, 2);
      assert.equal(s.structure.closureDepth, name === "with" ? 9.4375 : 3.1875);
      assert.match(s.warning, /Provisional/);
      for (const ext of ["dxf", "svg", "pdf", "json"])
        checkBlank(name, ext, serialize(s, "blank", ext));
      for (const k of ["width", "height", "length"])
        assert.equal(inches(display(d[k], "mm"), "mm"), d[k]);
      assert.ok(
        Math.abs(
          s.metrics.utilization - (100 * s.metrics.yield * area) / (96 * 48),
        ) < 1e-8,
      );
      const { width: w, height: h, lines } = s.blank;
      // Two adjacent copies share just the outer edge of the end return.
      const pair = {
        ...d,
        sheetWidth: 2 * w + 0.25 + d.caliper,
        sheetHeight: h + 0.25,
      };
      const shared = manufacture(pair);
      const separate = manufacture({ ...pair, commonLine: false });
      assert.equal(shared.metrics.yield, 2);
      assert.equal(separate.metrics.yield, 2);
      const saving =
        stats(separate.sheet, "Cut").inches - stats(shared.sheet, "Cut").inches;
      assert.ok(
        Math.abs(
          saving - (s.structure.baseWidth - 2 * d.centerJoint.endInset),
        ) < 1e-7,
      );
      assert.equal(
        stats(shared.sheet, "Crease").count,
        2 * stats(s.blank, "Crease").count,
      );
      const rotated = manufacture({
        ...d,
        orientation: "X",
        sheetWidth: h + 0.25,
        sheetHeight: w + 0.25,
      });
      assert.equal(rotated.metrics.yield, 1);
      const key = ([op, x, y, u, v]) =>
        JSON.stringify([
          op,
          ...[
            [x, y],
            [u, v],
          ].sort(),
        ]);
      assert.deepEqual(
        rotated.sheet.lines.map(key).sort(),
        lines
          .map(([op, x, y, u, v]) =>
            key([op, h - y + 0.125, x + 0.125, h - v + 0.125, u + 0.125]),
          )
          .sort(),
      );
      const trial = applyMaterial(d, {
        ...board,
        jointProfiles: { [style]: { ...d.centerJoint, endReturn: 1.5 } },
      });
      assert.equal(manufacture(trial).blank.width, w - 1);
      assert.equal(
        newDesign(style === "CJ-D" ? "CJ-N" : "CJ-D", trial.material, defaults)
          .centerJoint.endReturn,
        2,
      );
      assert.equal(sameStructure(trial, d), false);
      assert.deepEqual(manufacture({ ...d, caliper: 0.18 }).blank, s.blank);
      const change = (patch) =>
        manufacture({ ...d, centerJoint: { ...d.centerJoint, ...patch } });
      assert.throws(() => change({ endReturn: d.length }), /overlap/);
      assert.throws(() => change({ jointGap: 100 }), /joint/i);
      assert.throws(() => change({ version: 2 }));
      assert.throws(() => manufacture({ ...d, tab: 1 }));
      assert.throws(() => manufacture({ ...d, height: 0 }));
      assert.throws(() => manufacture({ ...d, style: "0201" }));
      if (name === "with") {
        assert.throws(
          () => change({ dust: { reach: 5, recess: 0 } }),
          /relief/,
        );
        assert.throws(() => change({ dust: null }));
        assert.throws(
          () => change({ dust: { reach: 100, recess: 0.0625 } }),
          /relief/,
        );
        assert.equal(
          lines.filter(([op, x, y, u, v]) => op === "Cut" && x !== u && y !== v)
            .length,
          4,
        );
      }
    },
  );
}
