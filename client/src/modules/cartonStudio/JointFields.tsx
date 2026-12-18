import { useState } from "react";
import {
  display,
  inches,
  type Unit,
  type JointProfile,
} from "@shared/cartonStudio/shared";
type InputProps = {
  label: string;
  value: number;
  unit?: Unit;
  onEdit: (v: number) => void;
  disabled?: boolean;
};
// Keep the typed decimal while editing (especially in mm). A change of display
// units must never write rounded measurements back to the design.
export function NumberField({
  label,
  value,
  unit,
  onEdit,
  disabled,
}: InputProps) {
  const [editing, setEditing] = useState<string>();
  const shown = unit ? display(value, unit) : value;
  return (
    <label>
      {label}
      <input
        type="number"
        step="any"
        min="0"
        disabled={disabled}
        value={editing ?? (Number.isFinite(shown) ? shown : "")}
        onBlur={() => setEditing(undefined)}
        onChange={(e) => {
          setEditing(e.target.value);
          const n = e.target.valueAsNumber;
          onEdit(unit ? inches(n, unit) : n);
        }}
      />
    </label>
  );
}

const labels = {
  baseLengthExtra: "Base length extra",
  baseWidthExtra: "Base width extra",
  endWallExtra: "End wall extra",
  coverWallExtra: "Cover wall extra",
  endReturn: "End return",
  endInset: "Tongue inset",
  jointGap: "Center gap",
  shoulderRise: "Shoulder rise",
  shoulderRun: "Shoulder run",
};
export function JointFields({
  profile: p,
  unit,
  change,
  board = false,
}: {
  profile: JointProfile;
  unit: Unit;
  change: (p: JointProfile) => void;
  board?: boolean;
}) {
  const patch = (v: Partial<JointProfile>) =>
    change({ ...p, ...v, calibration: "Provisional" });
  const dust = p.dust;
  return (
    <div className="cj-fields">
      <p>
        Effective allowances include the folded layers under the covers and at
        the corners. Measure the tightest cavity on this stock. Add product
        clearance separately.
      </p>
      <div className="cj-grid">
        {(Object.keys(labels) as (keyof typeof labels)[])
          .filter((k) => dust || !k.startsWith("shoulder"))
          .map((k) => (
            <NumberField
              key={k + unit}
              label={labels[k]}
              value={p[k]}
              unit={unit}
              onEdit={(v) => patch({ [k]: v })}
            />
          ))}
        {dust && (
          <>
            <NumberField
              key={"reach" + unit}
              label="Dust reach"
              unit={unit}
              value={dust.reach}
              onEdit={(reach) => patch({ dust: { ...dust, reach } })}
            />
            <NumberField
              key={"recess" + unit}
              label="Dust recess"
              unit={unit}
              value={dust.recess}
              onEdit={(recess) => patch({ dust: { ...dust, recess } })}
            />
          </>
        )}
      </div>
      <label>
        Fold trial notes
        <textarea
          rows={2}
          maxLength={8000}
          placeholder="End and center heights, corner clearance, seam gap"
          value={p.notes}
          onChange={(e) => change({ ...p, notes: e.target.value })}
        />
      </label>
      {board && (
        <label className="ui-check">
          <input
            type="checkbox"
            checked={p.calibration === "Measured"}
            onChange={(e) =>
              change({
                ...p,
                calibration: e.target.checked ? "Measured" : "Provisional",
              })
            }
          />
          Measured on this stock and style
        </label>
      )}
    </div>
  );
}
