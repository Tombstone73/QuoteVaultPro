import { useState, type ReactNode } from "react";
import {
  ChevronDown,
  ClipboardList,
  LayoutTemplate,
  SlidersHorizontal,
} from "lucide-react";
import {
  applyMaterial,
  display,
  materialSchema,
  styles,
  isJoint,
  jointStyles,
  slottedStyles,
  isFolder,
  folderStyles,
  folderProfile,
  trayStyles,
  jointProfile,
  type Design,
  type Material,
  type Snapshot,
  type Style,
  type Unit,
} from "@shared/cartonStudio/shared";
import { largestEdgeStrip } from "@shared/cartonStudio/measures";
import { FolderFields } from "./FolderFields";
import { PackageArt } from "./PackageArt";

import { TrayAllowances, TrayHeights, TrayPlanning } from "./TrayFields";
import { JointFields, NumberField } from "./JointFields";
function Tags({
  tags,
  onEdit,
}: {
  tags: string[];
  onEdit: (value: string[]) => void;
}) {
  const [editing, setEditing] = useState<string>();
  return (
    <label>
      Tags
      <input
        placeholder="Comma separated"
        value={editing ?? tags.join(", ")}
        onChange={(e) => {
          setEditing(e.target.value);
          onEdit(
            e.target.value
              .split(",")
              .map((v) => v.trim())
              .filter(Boolean),
          );
        }}
        onBlur={() => setEditing(undefined)}
      />
    </label>
  );
}

function Section({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <details
      onToggle={(e) => {
        if (e.currentTarget.open)
          e.currentTarget.scrollIntoView({ block: "nearest" });
      }}
    >
      <summary>
        {icon}
        {title}
        <ChevronDown size={16} />
      </summary>
      <div className="cad-group">{children}</div>
    </details>
  );
}

type Props = {
  links: ReactNode;
  design: Design;
  materials: Material[];
  unit: Unit;
  onUnit: (unit: Unit) => void;
  onChange: (d: Design) => void;
  disabled: boolean;
  snapshot?: Snapshot;
  mustSave: boolean;
};

export function Inspector({
  design: d,
  links,
  materials,
  unit,
  onUnit,
  onChange,
  disabled,
  snapshot,
  mustSave,
}: Props) {
  const patch = (data: Partial<Design>) =>
    onChange({
      ...d,
      ...data,
      ...(d.centerJoint && data.caliper !== undefined
        ? {
            centerJoint: {
              ...d.centerJoint,
              calibration: "Provisional" as const,
            },
          }
        : {}),
    });
  const number = (
    key:
      | "length"
      | "width"
      | "height"
      | "tab"
      | "caliper"
      | "slot"
      | "panel"
      | "body"
      | "sheetWidth"
      | "sheetHeight"
      | "margin"
      | "cost"
      | "quantity"
      | "pieces",
    label: string,
  ) => (
    <NumberField
      disabled={
        key === "cost" && !!d.material.inventoryId && !d.material.costWarning
      }
      key={key + unit}
      label={label}
      value={d[key] ?? 0}
      unit={["cost", "quantity", "pieces"].includes(key) ? undefined : unit}
      onEdit={(v) => patch({ [key]: v })}
    />
  );
  const stock = d.material;
  const active = materials.filter((m) => m.active);
  const current = active.find((m) => m.id === stock.id);
  const isCurrent =
    current &&
    JSON.stringify(materialSchema.parse(current)) ===
      JSON.stringify(materialSchema.parse(stock));
  const folder = d.folder;
  const joint = d.centerJoint;
  const tray = d.tray;
  const change = (tray: NonNullable<Design["tray"]>) => patch({ tray });
  const overridden = joint
    ? joint.calibration === "Provisional"
    : (["caliper", "slot", "panel", "body"] as const).some(
        (k) => stock[k] !== d[k],
      );
  const ratio =
    d.style === "0300" || isFolder(d.style) || isJoint(d.style)
      ? 0
      : slottedStyles[d.style].ratio;
  const flap = d.flap ?? ratio * d.width;
  const lidStrip =
    d.preserveRemnant && snapshot?.lidSheet
      ? largestEdgeStrip(snapshot.lidSheet)
      : null;
  const strip =
    d.preserveRemnant && snapshot?.sheet
      ? largestEdgeStrip(snapshot.sheet)
      : null;
  const size = (n: number) =>
    Number.isFinite(n) ? display(n, unit) + " " + unit : "—";

  return (
    <aside className="cad-inspector">
      <div className="cad-heading">
        <h2>Carton setup</h2>
        <select
          aria-label="Units"
          value={unit}
          onChange={(e) => onUnit(e.target.value as Unit)}
        >
          <option value="in">in</option>
          <option value="mm">mm</option>
        </select>
      </div>
      {links}
      <fieldset disabled={disabled}>
        <div className="cad-group">
          <div className="cad-style">
            <PackageArt kind={d.style} />
            <div>
              <select
                aria-label="Box style"
                value={d.style}
                onChange={(e) =>
                  isFolder(e.target.value)
                    ? patch({
                        style: e.target.value,
                        folder: folderProfile(stock),
                      })
                    : isJoint(e.target.value as Style)
                      ? patch({
                          style: e.target.value as Style,
                          centerJoint: jointProfile(
                            e.target.value as keyof typeof jointStyles,
                            stock,
                            d.caliper,
                          ),
                        })
                      : patch({ style: e.target.value as Style, flap: null })
                }
              >
                {Object.keys(
                  folder
                    ? folderStyles
                    : tray
                      ? trayStyles
                      : joint
                        ? jointStyles
                        : slottedStyles,
                ).map((code) => (
                  <option key={code} value={code}>
                    {joint ? styles[code as Style].name : "FEFCO " + code}
                  </option>
                ))}
              </select>
              <p>{joint ? "Center Joint" : styles[d.style].name}</p>
            </div>
          </div>
          <div>
            <h3>
              {tray || joint || folder
                ? "Usable inside dimensions"
                : "Inside dimensions"}{" "}
              · {unit}
            </h3>
            <div className="cad-row cad-three">
              {number("length", "Length")}
              {number("width", "Width")}
              {number("height", tray ? "Base height" : "Height")}
            </div>
          </div>
          {folder ? (
            <p className="cad-caution">
              Provisional fit · Trial fold and measure the tightest inside
              clearance.
            </p>
          ) : tray ? (
            <TrayHeights
              {...{ tray, unit, change }}
              height={d.height}
              components={snapshot?.components}
            />
          ) : joint ? (
            <div>
              <div className="cad-row">
                <div className="cad-computed">
                  End return<strong>{size(joint.endReturn)}</strong>
                </div>
                <div className="cad-computed">
                  Dust reach
                  <strong>
                    {joint.dust ? size(joint.dust.reach) : "None"}
                  </strong>
                </div>
              </div>
              {joint.calibration === "Provisional" && (
                <p className="cad-caution">
                  Provisional allowances · Check height under returns, corner
                  clearance and the center seam on folded stock.
                </p>
              )}
            </div>
          ) : (
            <div className="cad-row">
              {number("tab", "Glue tab")}
              <div className="cad-computed">
                Flap · {d.flap === null ? "auto" : "manual"}
                <strong>{size(flap)}</strong>
              </div>
            </div>
          )}
          <div>
            <label>
              Board material
              <select
                value={isCurrent ? stock.id : ""}
                onChange={(e) => {
                  const material = active.find((m) => m.id === e.target.value);
                  if (material) onChange(applyMaterial(d, material));
                }}
              >
                {!isCurrent && (
                  <option value="" disabled>
                    {stock.name} (saved)
                  </option>
                )}
                {active.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </label>
            <p
              className={
                stock.calibration === "Provisional" || overridden
                  ? "cad-caution"
                  : ""
              }
            >
              {size(d.caliper)} caliper ·{" "}
              {folder
                ? "04 series · Trial stock"
                : tray
                  ? "Provisional 0300 · Trial fold both parts"
                  : joint
                    ? joint.calibration
                    : overridden
                      ? "Custom settings"
                      : stock.calibration}
              {!tray &&
                !folder &&
                !joint &&
                (stock.calibration === "Provisional" || overridden) &&
                " · Verify before cutting"}
            </p>
            <p>
              {stock.inventoryId ? "Inventory linked" : "Unlinked profile"}
              {stock.sku ? " · " + stock.sku : ""}
            </p>
            {stock.costWarning && (
              <p className="cad-caution">{stock.costWarning}</p>
            )}
            {!isCurrent && current && (
              <p className="cad-caution">
                Profile updated. Select the current board to apply new settings.
              </p>
            )}
          </div>
        </div>
        <Section
          icon={<SlidersHorizontal size={16} />}
          title="Advanced settings"
        >
          {folder ? (
            <>
              <h3>
                FEFCO {d.style} · {unit}
              </h3>
              {number("caliper", "Actual caliper")}
              <FolderFields
                key={d.style + stock.id + unit}
                design={d}
                unit={unit}
                structure={
                  snapshot && "floorX" in snapshot.structure
                    ? snapshot.structure
                    : undefined
                }
                change={(folder) => patch({ folder })}
              />
            </>
          ) : tray ? (
            <>
              <h3>FEFCO 0300 · {unit}</h3>
              <TrayAllowances
                unit={unit}
                profile={tray.profile}
                change={(profile) => change({ ...tray, profile })}
              />
              {snapshot?.components && (
                <div className="cad-structure">
                  <strong>Floor score spans · {unit}</strong>
                  {(["base", "lid"] as const).map((k) => {
                    const c = snapshot.components![k];
                    return (
                      <p key={k}>
                        {k === "base" ? "Base" : "Lid"} {display(c.spanX, unit)}{" "}
                        × {display(c.spanY, unit)}
                      </p>
                    );
                  })}
                </div>
              )}
            </>
          ) : joint ? (
            <>
              <h3>Center Joint · {unit}</h3>
              {number("caliper", "Actual caliper")}
              <JointFields
                key={d.style + stock.id}
                unit={unit}
                profile={joint}
                change={(centerJoint) => patch({ centerJoint })}
              />
              {snapshot && "baseLength" in snapshot.structure && (
                <div className="cad-structure">
                  <strong>Score to score · {unit}</strong>
                  <p>
                    Base {display(snapshot.structure.baseLength, unit)} ×{" "}
                    {display(snapshot.structure.baseWidth, unit)} · End wall{" "}
                    {size(snapshot.structure.endWall)} · Cover wall{" "}
                    {size(snapshot.structure.coverWall)} · Closure{" "}
                    {size(snapshot.structure.closureDepth)}
                  </p>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="cad-row">
                {number("caliper", "Actual caliper")}
                {number("slot", "Slot width")}
                {number("panel", "Panel allowance")}
                {number("body", "Body allowance")}
              </div>
              <label className="cad-check">
                <input
                  type="checkbox"
                  checked={d.flap === null}
                  onChange={(e) =>
                    patch({ flap: e.target.checked ? null : flap })
                  }
                />
                Auto flap depth
              </label>
              <NumberField
                key={"flap" + unit}
                value={flap}
                label="Flap depth"
                unit={unit}
                disabled={d.flap === null}
                onEdit={(v) => patch({ flap: v })}
              />
              <p>
                {d.flap === null
                  ? ratio * 100 + "% of inside width. "
                  : "Fixed depth. "}
                Prototype rule. Verify fit before cutting.
              </p>
              {snapshot && "long" in snapshot.structure && (
                <div className="cad-structure">
                  <strong>Score to score · {unit}</strong>
                  <p>
                    Panels {display(snapshot.structure.long, unit)} ×{" "}
                    {display(snapshot.structure.short, unit)} · Body{" "}
                    {display(snapshot.structure.body, unit)}
                  </p>
                </div>
              )}
            </>
          )}
          <p>
            {d.machine.name} · Minimum web {size(d.machine.tolerance)}
          </p>
        </Section>

        <Section icon={<LayoutTemplate size={16} />} title="Sheet &amp; order">
          <div className="cad-row">
            {number("sheetWidth", "Sheet width")}
            {number("sheetHeight", "Sheet height")}
            {number("margin", "Edge margin")}
            {number("cost", "Sheet cost ($)")}
          </div>
          <label>
            Flute direction
            <select
              value={d.orientation}
              onChange={(e) =>
                patch({ orientation: e.target.value as Design["orientation"] })
              }
            >
              <option value="Y">Sheet Y · 0°</option>
              <option value="X">Sheet X · 90°</option>
              <option value="Auto">Either direction · best yield</option>
            </select>
          </label>
          {d.orientation === "Auto" && snapshot?.sheet && (
            <p>
              Layout uses sheet{" "}
              {snapshot.metrics.mixedAxes
                ? "X and Y"
                : snapshot.metrics.rotated
                  ? "X"
                  : "Y"}
              {snapshot.lidSheet &&
                " · Lid sheet " + (snapshot.plan?.lidRotated ? "X" : "Y")}
              .
            </p>
          )}
          {tray ? (
            <TrayPlanning {...{ tray, unit, change }} />
          ) : (
            <>
              <label className="cad-check">
                <input
                  type="checkbox"
                  checked={d.commonLine}
                  onChange={(e) =>
                    patch({
                      commonLine: e.target.checked,
                      clearance: undefined,
                    })
                  }
                />
                Common-line cutting
              </label>
              {!d.commonLine && (
                <NumberField
                  key={unit + "gap"}
                  unit={unit}
                  label="Gap between blanks"
                  value={d.clearance ?? d.slot ?? d.caliper}
                  onEdit={(clearance) => patch({ clearance })}
                />
              )}
            </>
          )}
          <label className="cad-check">
            <input
              type="checkbox"
              checked={d.preserveRemnant ?? false}
              onChange={(e) => patch({ preserveRemnant: e.target.checked })}
            />
            Preserve remnant
          </label>
          {d.preserveRemnant && (
            <p>
              Aligned to lower-left margin.{" "}
              {strip && (
                <>
                  {lidStrip && "Base · "}
                  {strip.edge} strip · {size(strip.width)} ×{" "}
                  {size(strip.height)}
                  {lidStrip && (
                    <>
                      {" "}
                      · Lid · {lidStrip.edge} strip · {size(lidStrip.width)} ×{" "}
                      {size(lidStrip.height)}
                    </>
                  )}{" "}
                  before trimming. No trim cut added.
                </>
              )}
            </p>
          )}
          <div className="cad-row">
            {number("quantity", "Order pieces")}
            {number("pieces", "Pieces per carton")}
          </div>
        </Section>

        <Section icon={<ClipboardList size={16} />} title="Design details">
          <label>
            Legacy customer reference
            <input
              value={d.customer}
              maxLength={300}
              onChange={(e) => patch({ customer: e.target.value })}
            />
          </label>
          <label>
            Legacy job reference
            <input
              value={d.job}
              maxLength={300}
              onChange={(e) => patch({ job: e.target.value })}
            />
          </label>
          <label>
            Description
            <textarea
              value={d.description}
              rows={2}
              maxLength={8000}
              onChange={(e) => patch({ description: e.target.value })}
            />
          </label>
          <Tags tags={d.tags} onEdit={(tags) => patch({ tags })} />
          <label>
            Operator notes
            <textarea
              value={d.notes}
              rows={3}
              maxLength={8000}
              onChange={(e) => patch({ notes: e.target.value })}
            />
          </label>
          <label>
            Stage
            <select
              value={d.stage}
              onChange={(e) =>
                patch({ stage: e.target.value as Design["stage"] })
              }
            >
              <option>Draft</option>
              <option>Prototype</option>
            </select>
          </label>
          <label className="cad-check">
            <input
              type="checkbox"
              disabled={mustSave}
              checked={d.tested}
              onChange={(e) => patch({ tested: e.target.checked })}
            />
            Physically tested
          </label>
          <label className="cad-check">
            <input
              type="checkbox"
              disabled={mustSave}
              checked={d.approved}
              onChange={(e) => patch({ approved: e.target.checked })}
            />
            Approved
          </label>
          {mustSave && (
            <p className="cad-caution">
              Save structural changes before recording tests or approval.
            </p>
          )}
        </Section>
      </fieldset>
    </aside>
  );
}
