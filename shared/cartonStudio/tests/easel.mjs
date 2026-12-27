import test from "node:test";
import assert from "node:assert/strict";
import { easelBlank } from "../easel.ts";
import { dxf, svg, pdf } from "../exporters.ts";
const single = { height: 12, glue: 1.25, wing: 4, angle: 10 };
const pair = { ...single, double: { backer: 8, right: 5 } };
test("Single wing and glue strip produce a full-height hinge", () => {
  const p = easelBlank(single);
  assert.deepEqual(p.lines.at(-1), ["Crease", 1.25, 0, 1.25, 12]);
  assert.equal(p.width, 5.25);
  assert.equal(easelBlank({ ...single, glue: 2 }).width, 6);
});
test("Both feet lie on the same floor after tilting the display", () => {
  for (const angle of [0, 5, 10, 18, 30, 45]) {
    const p = easelBlank({ ...pair, angle });
    assert.equal(p.width, 17);
    assert.deepEqual(p.lines.slice(-2), [
      ["Crease", 4, 0, 4, 12],
      ["Crease", 12, 0, 12, 12],
    ]);
    const a = (angle * Math.PI) / 180;
    for (const [x, w] of [
      [0, 4],
      [17, 5],
    ]) {
      const foot = Math.min(
        ...p.lines.filter((l) => l[1] === x).map((l) => l[2]),
      );
      assert.ok(Math.abs(foot * Math.cos(a) - w * Math.sin(a)) < 1e-8);
    }
    assert.equal(
      new Set(
        p.lines.map((l) =>
          [l.slice(1, 3).join(), l.slice(3).join()].sort().join("|"),
        ),
      ).size,
      p.lines.length,
    );
  }
});
test("Glue lands change only the window. Solid backer removes it", () => {
  assert.deepEqual(easelBlank(pair).lines[0], ["Cut", 5.25, 1.5, 5.25, 10.5]);
  assert.equal(easelBlank({ ...pair, glue: 4 }).lines.length, 10);
  assert.equal(
    easelBlank({ ...pair, double: { backer: 9, right: 5 } }).width,
    18,
  );
});
test("Reject invalid dimensions and foot interference", () => {
  for (const change of [
    { angle: NaN },
    { height: 1 },
    { glue: 4.1 },
    { wing: 0 },
    { angle: -1 },
    { angle: 90 },
    { glue: 3.99 },
  ])
    assert.throws(() => easelBlank({ ...pair, ...change }));
});
test("Full-scale layered exports", () => {
  const page = easelBlank(pair);
  assert.match(svg(page), /width="17in" height="12in"/);
  assert.match(pdf(page), /MediaBox \[0 0 1224 864\]/);
  for (const file of [svg(page), pdf(page), dxf(page)]) {
    assert.ok(file.includes("Cut") && file.includes("Crease"));
  }
});
