import {
  display,
  type Design,
  type FolderProfile,
  type FolderStructure,
  type Unit,
} from "@shared/cartonStudio/shared";
import { NumberField } from "./JointFields";

export function FoldAllowances({
  profile,
  unit,
  change,
}: {
  profile: FolderProfile;
  unit: Unit;
  change: (p: FolderProfile) => void;
}) {
  return (
    <div className="cad-row">
      {(
        [
          ["bend", "Span allowance"],
          ["rise", "Wall allowance"],
          ["relief", "Corner relief / slot"],
          ["play", "Fit clearance"],
        ] as const
      ).map(([key, label]) => (
        <NumberField
          key={key + unit}
          label={label}
          value={profile[key]}
          unit={unit}
          onEdit={(n) => change({ ...profile, [key]: n })}
        />
      ))}
    </div>
  );
}

export function FolderFields({
  design: d,
  unit,
  structure: s,
  change,
}: {
  design: Design;
  unit: Unit;
  structure?: FolderStructure;
  change: (p: FolderProfile) => void;
}) {
  const p = d.folder!;
  const style = d.style;
  const optional = (
    key: "cell" | "returnDepth" | "lockWidth" | "seam",
    label: string,
    auto: number | undefined,
  ) => {
    const manual = p[key] !== undefined;
    return (
      <div>
        <label className="cad-check">
          <input
            type="checkbox"
            checked={manual}
            onChange={(e) =>
              change({
                ...p,
                [key]: e.target.checked ? (auto ?? 0) : undefined,
              })
            }
          />{" "}
          Override {label.toLowerCase()}
        </label>
        {manual ? (
          <NumberField
            key={key + unit}
            label={label}
            value={p[key]!}
            unit={unit}
            onEdit={(n) => change({ ...p, [key]: n })}
          />
        ) : (
          <p>
            {label} ·{" "}
            {auto === undefined
              ? "Automatic"
              : display(auto, unit) + " " + unit + " (auto)"}
          </p>
        )}
      </div>
    );
  };
  return (
    <>
      <FoldAllowances unit={unit} profile={p} change={change} />
      {["0401", "0402", "0403"].includes(style) &&
        optional("seam", "Cover seam gap", p.play)}
      {["0400", "0401", "0407"].includes(style) &&
        optional("returnDepth", "End return", s?.endReturn)}
      {style === "0403" && optional("cell", "Air cell depth", s?.cell)}
      {(style === "0426" || style === "0427") &&
        optional("lockWidth", "Lock tab width", s?.lockWidth)}
      {s && (
        <div className="cad-structure">
          <strong>Score spans · {unit}</strong>
          <p>
            Base {display(s.floorX, unit)} × {display(s.floorY, unit)} · Wall{" "}
            {display(s.wall, unit)} · Cover {display(s.cover, unit)}
          </p>
          {s.locks > 0 && (
            <p>
              {s.locks} floor slots · {display(s.lockWidth + 2 * p.play, unit)}{" "}
              × {display(s.slotDepth, unit)} · Rollover{" "}
              {display(s.bridge, unit)}
            </p>
          )}
        </div>
      )}
    </>
  );
}
