import {
  pageFor,
  type PageMode,
  rounded,
  type Page,
  type Snapshot,
  type Operation,
} from "./shared";
const operations: Operation[] = ["Cut", "Crease"];
export function dxf({ lines, cubics = [] }: Page) {
  const layers = operations.filter(
    (op) =>
      lines.some(([kind]) => kind === op) ||
      cubics.some(([kind]) => kind === op),
  );
  const pairs: (number | string)[] = [
    0,
    "SECTION",
    2,
    "HEADER",
    9,
    "$ACADVER",
    1,
    "AC1015",
    9,
    "$INSUNITS",
    70,
    1,
    0,
    "ENDSEC",
    0,
    "SECTION",
    2,
    "TABLES",
    0,
    "TABLE",
    2,
    "LAYER",
    70,
    layers.length,
  ];
  for (const op of layers)
    pairs.push(
      0,
      "LAYER",
      100,
      "AcDbSymbolTableRecord",
      100,
      "AcDbLayerTableRecord",
      2,
      op,
      70,
      0,
      62,
      operations.indexOf(op) + 1,
      6,
      "CONTINUOUS",
    );
  pairs.push(0, "ENDTAB", 0, "ENDSEC", 0, "SECTION", 2, "ENTITIES");
  for (const [op, x, y, u, v] of lines)
    pairs.push(
      0,
      "LINE",
      100,
      "AcDbEntity",
      8,
      op,
      100,
      "AcDbLine",
      10,
      x,
      20,
      y,
      30,
      0,
      11,
      u,
      21,
      v,
      31,
      0,
    );
  // One planar, clamped degree-three B-spline is exactly the cubic Bezier.
  for (const [op, ...coords] of cubics) {
    pairs.push(
      0,
      "SPLINE",
      100,
      "AcDbEntity",
      8,
      op,
      100,
      "AcDbSpline",
      210,
      0,
      220,
      0,
      230,
      1,
      70,
      8,
      71,
      3,
      72,
      8,
      73,
      4,
      74,
      0,
    );
    for (const knot of [0, 0, 0, 0, 1, 1, 1, 1]) pairs.push(40, knot);
    for (let i = 0; i < 8; i += 2)
      pairs.push(10, coords[i], 20, coords[i + 1], 30, 0);
  }
  return pairs.concat(0, "ENDSEC", 0, "EOF", "").join("\n");
}
export function svg({ width, height, lines, cubics = [] }: Page) {
  const groups = operations.map((op, i) => {
    let elements = lines
      .filter((l) => l[0] === op)
      .map(
        ([, x, y, u, v]) =>
          `<line x1="${x}" y1="${rounded(height - y)}" x2="${u}" y2="${rounded(height - v)}"/>`,
      )
      .join("");
    for (const [kind, x, y, a, b, c, d, u, v] of cubics)
      if (kind === op)
        elements +=
          '<path fill="none" d="M ' +
          [x, rounded(height - y)].join(" ") +
          " C " +
          [
            a,
            rounded(height - b),
            c,
            rounded(height - d),
            u,
            rounded(height - v),
          ].join(" ") +
          '"/>';
    return `<g id="${op}" stroke="${i ? "#b66319" : "#15594e"}" stroke-width=".045">${elements}</g>`;
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}in" height="${height}in" viewBox="0 0 ${width} ${height}">${groups.join("")}</svg>`;
}
// ASCII only. Offsets and stream lengths therefore count bytes.
function document(objects: string[]) {
  let bytes = "%PDF-1.5\n";
  const offsets = objects.map((object, i) => {
    const position = bytes.length;
    bytes += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return String(position).padStart(10, "0") + " 00000 n \n";
  });
  const size = objects.length + 1;
  return (
    bytes +
    `xref\n0 ${size}\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${bytes.length}\n%%EOF\n`
  );
}
export function pdf({ width, height, lines, cubics = [] }: Page) {
  if (Math.max(width, height) > 200)
    throw Error("PDF exceeds the 200-inch page limit. Use DXF or SVG.");
  const point = (v: number) => (v * 72).toFixed(5);
  const stream = operations
    .map((op, i) => {
      const paths = lines
        .filter((l) => l[0] === op)
        .map(
          ([, x, y, u, v]) =>
            ` ${point(x)} ${point(y)} m ${point(u)} ${point(v)} l S`,
        );
      for (const [kind, x, y, ...control] of cubics)
        if (kind === op)
          paths.push(
            " " +
              point(x) +
              " " +
              point(y) +
              " m " +
              control.map(point).join(" ") +
              " c S",
          );
      return `/OC /G${i} BDC /C${i} CS 1 SCN 0.3 w\n${paths.join("\n")}\nEMC\n`;
    })
    .join("");
  const spots = operations
    .map(
      (op, i) =>
        `/C${i} [/Separation /${op} /DeviceRGB << /FunctionType 2 /Domain [0 1] /C0 [1 1 1] /C1 [${i ? "1 0.4 0" : "0 0.3 0.2"}] /N 1 >>]`,
    )
    .join(" ");
  return document([
    "<< /Type /Catalog /Pages 2 0 R /OCProperties << /OCGs [5 0 R 6 0 R] /D << /Order [5 0 R 6 0 R] >> >> >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${rounded(width * 72)} ${rounded(height * 72)}] /Resources << /Properties << /G0 5 0 R /G1 6 0 R >> /ColorSpace << ${spots} >> >> /Contents 4 0 R >>`,
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    ...operations.map((op) => `<< /Type /OCG /Name (${op}) >>`),
  ]);
}
export function serialize(
  snapshot: Snapshot,
  mode: PageMode,
  format: "dxf" | "pdf" | "svg" | "json",
) {
  if (format === "json") return JSON.stringify(snapshot, null, 2);
  const page = pageFor(snapshot, mode);
  if (!page) throw Error("No usable sheet layout.");
  return { dxf, pdf, svg }[format](page);
}
