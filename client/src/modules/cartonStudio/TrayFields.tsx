import { NumberField } from "./JointFields";
import {
  display,
  type Design,
  type Snapshot,
  type TrayProfile,
  type Unit,
} from "@shared/cartonStudio/shared";
type Tray = NonNullable<Design["tray"]>;
type Fields = { tray: Tray; unit: Unit; change: (t: Tray) => void };
const labels = {
  baseSpanExtra: "Base floor extra",
  lidSpanIncrease: "Lid floor increase",
  baseWallExtra: "Base wall extra",
  lidWallExtra: "Lid wall extra",
  tabSetback: "Tab setback",
  tabTaper: "Tab taper",
  cornerRadius: "Relief radius",
};
export function TrayAllowances({
  profile,
  unit,
  change,
}: {
  profile: TrayProfile;
  unit: Unit;
  change: (p: TrayProfile) => void;
}) {
  return (
    <>
      <p>
        Provisional B-flute reference. Floor values apply once per axis. Trial
        fold this board to check clearance.
      </p>
      <div className="cad-row">
        {(Object.keys(labels) as (keyof TrayProfile)[]).map((k) => (
          <NumberField
            key={k + unit}
            label={labels[k]}
            unit={unit}
            value={profile[k]}
            onEdit={(n) => change({ ...profile, [k]: n })}
          />
        ))}
      </div>
    </>
  );
}
export function TrayHeights({
  tray,
  unit,
  change,
  height,
  components,
}: { height: number; components?: Snapshot["components"] } & Fields) {
  return (
    <>
      <div className="cad-row">
        <label className="cad-check">
          <input
            type="checkbox"
            checked={tray.lidHeight === null}
            onChange={(e) =>
              change({ ...tray, lidHeight: e.target.checked ? null : height })
            }
          />
          Match base height
        </label>
        <NumberField
          key={unit}
          unit={unit}
          label="Lid height"
          value={tray.lidHeight ?? height}
          disabled={tray.lidHeight === null}
          onEdit={(lidHeight) => change({ ...tray, lidHeight })}
        />
      </div>
      {components && (
        <div className="cad-row">
          {(["base", "lid"] as const).map((part) => (
            <div key={part} className="cad-computed">
              {part === "base" ? "Base" : "Lid"} wall
              <strong>
                {display(components[part].wall, unit)} {unit}
              </strong>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
export function TrayPlanning({ tray, unit, change }: Fields) {
  return (
    <>
      <label>
        Sheet plan
        <select
          value={tray.planning}
          onChange={(e) =>
            change({ ...tray, planning: e.target.value as Tray["planning"] })
          }
        >
          <option value="Auto">Sets · best long-run yield</option>
          <option value="Mixed">Sets · mixed sheet</option>
          <option value="Separate">Sets · separate sheets</option>
          <option value="Base">Base only</option>
          <option value="Lid">Lid only</option>
        </select>
      </label>
      <NumberField
        key={unit}
        label="Gap between blanks"
        unit={unit}
        value={tray.gap}
        onEdit={(gap) => change({ ...tray, gap })}
      />
    </>
  );
}
