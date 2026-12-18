import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

export function decode(format, raw) {
  const paths = [];
  function add(op, coords) {
    assert.ok(op === "Cut" || op === "Crease");
    assert.ok(coords.length === 4 || (coords.length === 8 && op === "Cut"));
    const points = [];
    for (let i = 0; i < coords.length; i += 2)
      points.push(coords.slice(i, i + 2));
    paths.push({ op, points });
  }
  let width, height;
  if (format === "pdf") {
    assert.match(raw, /^%PDF/);
    [width, height] = raw
      .match(/MediaBox \[0 0 ([\d.]+) ([\d.]+)\]/)
      .slice(1)
      .map((n) => Number(n) / 72);
    const stream = raw.split("\nstream\n")[1].split("endstream")[0];
    let op;
    for (const line of stream.trim().split("\n")) {
      if (line.startsWith("/OC")) {
        const i = line.match(/\/OC \/G([01]) BDC/)[1];
        op = raw.match(
          new RegExp("/C" + i + " \\[/Separation /(Cut|Crease) "),
        )[1];
      } else if (line !== "EMC") {
        assert.match(line, /^ [\d.]+ [\d.]+ m (?:[\d.]+ ){2,6}[lc] S$/);
        const coords = line.match(/[\d.]+/g).map((v) => Number(v) / 72);
        assert.equal(coords.length, line.endsWith("c S") ? 8 : 4);
        add(op, coords);
      }
    }
  } else if (format === "svg") {
    [width, height] = raw
      .match(/width="([\d.]+)in" height="([\d.]+)in"/)
      .slice(1)
      .map(Number);
    assert.ok(raw.includes('viewBox="0 0 ' + width + " " + height + '"'));
    assert.doesNotMatch(
      raw,
      /<(?:text|rect|circle|polygon|image|use)\b|transform=/,
    );
    for (const [, op, content] of raw.matchAll(
      /<g id="(\w+)"[^>]*>(.*?)<\/g>/gs,
    )) {
      for (const [element] of content.matchAll(/<(?:path|line)\b[^>]*\/>/g)) {
        const numbers = element.startsWith("<line")
          ? [...element.matchAll(/="([\d.]+)"/g)].map((m) => m[1])
          : element
              .match(/d="M ([\d. ]+) C ([\d. ]+)"/)
              .slice(1)
              .join(" ")
              .split(" ");
        add(
          op,
          numbers.map((n, i) => (i % 2 ? height - Number(n) : Number(n))),
        );
      }
    }
  } else {
    assert.equal(format, "dxf");
    const fields = raw.trim().split(/\r?\n/);
    assert.equal(fields[fields.indexOf("$INSUNITS") + 2], "1");
    let i = fields.indexOf("ENTITIES") + 1;
    while (fields[i + 1] !== "ENDSEC") {
      assert.equal(fields[i], "0");
      const entity = fields[i + 1];
      i += 2;
      const tags = {};
      while (fields[i] !== "0") {
        (tags[fields[i]] ??= []).push(fields[i + 1]);
        i += 2;
      }
      const op = tags[8][0];
      if (entity === "SPLINE") {
        assert.deepEqual(tags[100], ["AcDbEntity", "AcDbSpline"]);
        assert.deepEqual(
          [70, 71, 72, 73, 74].map((t) => Number(tags[t][0])),
          [8, 3, 8, 4, 0],
        );
        assert.deepEqual(tags[40].map(Number), [0, 0, 0, 0, 1, 1, 1, 1]);
        assert.deepEqual(tags[30].map(Number), [0, 0, 0, 0]);
        add(
          op,
          tags[10].flatMap((x, j) => [Number(x), Number(tags[20][j])]),
        );
      } else {
        assert.equal(entity, "LINE");
        add(
          op,
          [10, 20, 11, 21].map((t) => Number(tags[t][0])),
        );
      }
    }
    const points = paths.flatMap((p) => p.points);
    [width, height] = [0, 1].map((i) => Math.max(...points.map((p) => p[i])));
  }
  return { width, height, paths };
}
export function compare(blank, fixture) {
  const remaining = fixture.paths.slice();
  let maxError = Math.max(
    Math.abs(blank.width - fixture.width),
    Math.abs(blank.height - fixture.height),
  );
  for (const path of blank.paths) {
    const error = (points) =>
      Math.max(
        ...points.flat().map((n, i) => Math.abs(n - path.points.flat()[i])),
      );
    const errors = remaining.map((ref) =>
      ref.op === path.op && ref.points.length === path.points.length
        ? Math.min(error(ref.points), error([...ref.points].reverse()))
        : Infinity,
    );
    const best = Math.min(...errors);
    assert.ok(best < 0.00002, JSON.stringify({ path, best }));
    maxError = Math.max(maxError, best);
    remaining.splice(errors.indexOf(best), 1);
  }
  assert.equal(remaining.length, 0);
  assert.ok(maxError < 0.00002);
  return maxError;
}
export function verify(name, format, raw) {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/" + name + ".json", import.meta.url)),
  );
  const file = decode(format, raw);
  const error = compare(file, fixture);
  assert.equal(file.paths.filter((p) => p.points.length === 4).length, 4);
  assert.equal(file.paths.filter((p) => p.op === "Crease").length, 10);
  assert.equal(file.paths.length, 40);
  console.log(name + "." + format, "40 paths, max error (in)", error);
  return error;
}
