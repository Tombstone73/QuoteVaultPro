import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { compare } from "./check.mjs";

export function checkBlank(name, format, data) {
  const ref = JSON.parse(
    readFileSync(new URL("./fixtures/" + name + ".json", import.meta.url)),
  );
  const [w, h] = name === "with" ? [26.375, 40.25] : [17.375, 17.75];
  const lines = [];
  if (format === "dxf") {
    assert.match(data, /\$INSUNITS\n70\n1\n/);
    const entities = data
      .split("2\nENTITIES\n")[1]
      .split("0\nENDSEC")[0]
      .trim()
      .split("\n");
    for (let i = 0; i < entities.length;) {
      assert.equal(entities[i++], "0");
      assert.equal(entities[i++], "LINE");
      const row = {};
      while (i < entities.length && entities[i] !== "0") {
        const group = entities[i++];
        row[group] = entities[i++];
      }
      lines.push([row[8], +row[10], +row[20], +row[11], +row[21]]);
    }
  } else if (format === "pdf") {
    assert.ok(data.includes("/MediaBox [0 0 " + w * 72 + " " + h * 72 + "]"));
    assert.doesNotMatch(data, /\b(?:BT|Tj|Do)\b/);
    for (const [n, op] of ["Cut", "Crease"].entries()) {
      assert.ok(data.includes("/Separation /" + op + " "));
      assert.ok(data.includes("/OCG /Name (" + op + ")"));
      const stream = data.split("/OC /G" + n + " BDC")[1].split("EMC")[0];
      for (const [, x, y, u, v] of stream.matchAll(
        /([\d.]+) ([\d.]+) m ([\d.]+) ([\d.]+) l S/g,
      ))
        lines.push([op, x / 72, y / 72, u / 72, v / 72]);
    }
  } else if (format === "svg") {
    assert.ok(data.includes('width="' + w + 'in" height="' + h + 'in"'));
    assert.doesNotMatch(data, /<(?:text|path|rect|image)\b/);
    for (const [, op, body] of data.matchAll(
      /<g id="(Cut|Crease)"[^>]*>(.*?)<\/g>/g,
    ))
      for (const [, x, y, u, v] of body.matchAll(
        /<line x1="([^"]+)" y1="([^"]+)" x2="([^"]+)" y2="([^"]+)"\/>/g,
      ))
        lines.push([op, +x, h - y, +u, h - v]);
  } else {
    assert.equal(format, "json");
    const s = JSON.parse(data);
    assert.equal(s.category, "Center Joint");
    assert.ok(!("fefco" in s));
    assert.ok(!("tab" in s.design));
    assert.equal(s.design.centerJoint.version, 1);
    lines.push(...s.blank.lines);
  }
  compare(lines, ref.lines);
}
