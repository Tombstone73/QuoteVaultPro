import { useState } from "react";
import { ArrowLeft } from "lucide-react";
import {
  display,
  inches,
  type Unit,
  type Page,
} from "@shared/cartonStudio/shared";
import { easelBlank } from "@shared/cartonStudio/easel";
import { dxf, svg, pdf } from "@shared/cartonStudio/exporters";
import Viewer from "./Viewer";
import "./easel.css";

const formats = { dxf, pdf, svg };
const mime = {
  dxf: "application/dxf",
  pdf: "application/pdf",
  svg: "image/svg+xml",
};
const start = {
  height: "12",
  glue: "1.25",
  angle: "10",
  backer: "8",
  wing: "4",
  right: "4",
};
type Field = keyof typeof start;

export default function EaselDesigner({
  kind,
  readOnly,
  close,
}: {
  kind: "single" | "double";
  readOnly?: boolean;
  close: () => void;
}) {
  const pair = kind === "double";
  const [values, set] = useState(start);
  const [unit, setUnit] = useState<Unit>("in");
  const [show, toggle] = useState(true);
  const length = (key: Field) => inches(Number(values[key]), unit);
  const angle = values.angle === "" ? NaN : Number(values.angle);
  const height = length("height");
  const wing = length("wing");
  const right = length("right");
  let page: Page | null = null;
  let error = "";
  try {
    page = easelBlank({
      height,
      glue: length("glue"),
      angle,
      wing,
      double: pair ? { backer: length("backer"), right } : undefined,
    });
  } catch (e) {
    error = e instanceof Error ? e.message : "Check the dimensions.";
  }

  function changeUnits(next: Unit) {
    const updated = { ...values };
    for (const k of Object.keys(values) as Field[]) {
      if (k !== "angle" && values[k] !== "")
        updated[k] = String(display(length(k), next));
    }
    set(updated);
    setUnit(next);
  }
  function field(key: Field, name: string) {
    return (
      <label>
        {name}
        <input
          readOnly={readOnly}
          type="number"
          step="any"
          value={values[key]}
          onChange={(e) => set({ ...values, [key]: e.target.value })}
        />
      </label>
    );
  }
  function save(format: keyof typeof formats) {
    if (!page) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([formats[format](page)], { type: mime[format] }),
    );
    a.download =
      "Easel-" +
      kind +
      "-" +
      values.height +
      unit +
      "-" +
      angle +
      "deg." +
      format;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }
  return (
    <div className="cs-easel">
      <header>
        <button onClick={close}>
          <ArrowLeft size={16} /> Easel backs
        </button>
        <strong>{pair ? "Double" : "Single"} wing</strong>
        <div>
          {(["dxf", "pdf", "svg"] as const).map((f) => (
            <button disabled={!page} key={f} onClick={() => save(f)}>
              {f.toUpperCase()}
            </button>
          ))}
        </div>
      </header>
      <div className="cs-easel-body">
        {show && (
          <aside>
            <h2>Support dimensions</h2>
            <label>
              Units
              <select
                value={unit}
                onChange={(e) => changeUnits(e.target.value as Unit)}
              >
                <option value="in">Inches</option>
                <option value="mm">Millimeters</option>
              </select>
            </label>
            {field("height", "Hinge height")}
            {field("angle", "Lean from vertical (°)")}
            {field("glue", pair ? "Glue tab per side" : "Glue tab width")}
            {pair && field("backer", "Backer width")}
            {field("wing", pair ? "Left wing width" : "Wing width")}
            {pair && field("right", "Right wing width")}
            {pair && (
              <p>
                Backer width runs between creases. Each glue tab borders the
                center opening. Set each tab to half the backer width for a
                solid panel.
              </p>
            )}
            {page && (
              <>
                <h2>Side view · {angle}°</h2>
                <Profile
                  angle={angle}
                  height={height}
                  depth={pair ? Math.max(wing, right) : wing}
                />
                <p>
                  Flat blank · {display(page.width, unit)} ×{" "}
                  {display(height, unit)} {unit}
                </p>
              </>
            )}
            <p>
              Align the bottom of the glue tab with the display base. Fold{" "}
              {pair ? "both wings" : "the wing"} back 90°.
            </p>
            <p className="cs-trial">
              Trial blank only · No locking brace. Test the angle and stability
              on your stock. Export before leaving this screen.
            </p>
          </aside>
        )}
        <Viewer
          blankPage={page}
          error={error}
          unit={unit}
          inspector={show}
          mode="blank"
          onToggle={() => toggle(!show)}
          onMode={() => undefined}
        />
      </div>
    </div>
  );
}

function Profile({
  angle,
  height,
  depth,
}: {
  angle: number;
  height: number;
  depth: number;
}) {
  const a = (angle * Math.PI) / 180;
  const x = height * Math.sin(a),
    y = height * Math.cos(a);
  const foot = depth / Math.cos(a);
  const w = Math.max(x, foot + x / 8),
    margin = Math.max(w, y) * 0.12;
  return (
    <svg
      role="img"
      aria-label="Assembled side view of widest wing"
      viewBox={[-margin, -margin, w + 2 * margin, y + 2 * margin].join(" ")}
    >
      <path d={`M0 ${y}H${foot}l${x / 8} ${-y / 8}L${x} 0Z`} fill="#e8c495" />
      <path
        d={`M0 0V${y}M${-margin} ${y}H${w + margin}`}
        stroke="currentColor"
        strokeDasharray="4 3"
        vectorEffect="non-scaling-stroke"
        fill="none"
      />
      <path
        d={`M0 ${y}L${x} 0`}
        stroke="var(--cs-accent)"
        strokeWidth="4"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
