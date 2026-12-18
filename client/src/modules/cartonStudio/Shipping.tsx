import {
  packedProduct,
  packingNames,
  fitsPacking,
} from "@shared/cartonStudio/packing";
import { useState, type ReactNode } from "react";
import {
  shipment,
  type Shipping,
  type PackInfo,
  type Dimensions,
} from "@shared/cartonStudio/shipping";
import {
  daily,
  modes,
  type Mode,
  type Preferences,
} from "@shared/cartonStudio/policy";
import { display, type Unit, type Snapshot } from "@shared/cartonStudio/shared";
import "./shipping.css";
const lbs = (v: number | null) =>
  v == null ? "unknown" : Number(v.toFixed(3)) + " lb";
export function ShippingLine({
  s,
  unit,
  children,
}: {
  s: Shipping;
  unit: Unit;
  children?: ReactNode;
}) {
  const f = s.full,
    ups = s.mode === "UPS",
    diff = f !== s.last;
  const state =
    s.over || s.large || s.handling
      ? "red"
      : f.near || s.overweight || !s.measured || !ups || s.billable == null
        ? "amber"
        : "green";
  return (
    <details className={"cs-ship " + state}>
      <summary>
        <strong>
          {ups
            ? f.tier === "Standard" && !s.measured
              ? "Est. standard"
              : f.tier
            : s.mode}
        </strong>{" "}
        · {s.measured ? "Measured" : "Est."} outside{" "}
        {s.outside.map((n) => +display(n, unit).toFixed(3)).join(" × ")} {unit}{" "}
        · {s.measured ? "Scale" : "Est. packed"} {lbs(f.actual)}
        {ups && (
          <>
            {" "}
            · DIM {lbs(f.dim)} · Billable {lbs(f.billable)}
          </>
        )}
      </summary>
      <div className="cs-ship-info">
        {ups && (
          <>
            <p>
              {daily.version} · divisor {s.divisor} · rounded L/W/H {f.long} ×{" "}
              {f.second} × {f.short} in · length + girth {f.girth} in ·{" "}
              {f.cube.toLocaleString()} in³
            </p>
            <p>
              Order · {s.cartons} cartons · {s.handling} handling · {s.large}{" "}
              large · {s.over} over maximum · {lbs(s.billable)} billable
            </p>
            {f.reasons.length > 0 && (
              <p>
                <b>{f.tier}</b> · {f.reasons.join(" · ")}
                {f.minimum ? " · " + f.minimum + " lb minimum" : ""}
              </p>
            )}
            {s.over > 0 && (
              <b>Outside UPS parcel limits. Repack or compare freight.</b>
            )}
            {f.near && !f.reasons.length && (
              <p>Approaching a handling threshold.</p>
            )}
          </>
        )}
        {diff && (
          <p>
            Final carton · {s.lastCount} pcs · {lbs(s.last.actual)} packed{" "}
            {ups &&
              " · " +
                s.last.tier +
                " · " +
                lbs(s.last.billable) +
                " billable " +
                s.last.reasons.join(" · ")}
          </p>
        )}
        {s.overweight > 0 && (
          <b>
            {s.overweight} over the {s.preferred} lb preference.
          </b>
        )}
        <p>
          {s.measured
            ? "Check every carton before release."
            : "Provisional folded dimensions. Measure the sealed carton and weigh it before release."}{" "}
          {f.actual == null ? "Weight unverified." : ""}{" "}
          {ups
            ? "Assumes ordinary US domestic corrugated parcels. Straps, wrap, protrusions or irregular packaging can add handling. Rates and demand charges vary."
            : ""}
        </p>
        {children}
      </div>
    </details>
  );
}
export function DesignerShipping({
  snapshot: s,
  unit,
  info,
  defaults,
}: {
  snapshot: Snapshot;
  unit: Unit;
  info?: PackInfo;
  defaults: Preferences;
}) {
  const prefs = info?.preferences ?? defaults;
  const [mode, setMode] = useState<Mode>(prefs.mode);
  const [values, set] = useState<Record<string, string>>({});
  const d = s.design;
  const p = d.packing;
  const packed = p && packedProduct(p);
  const span = (n: number) => Number(display(n, unit).toFixed(5));
  // Keep product inputs as the design changes, but only use a scale check
  // for the exact construction and quantity measured.
  const layout = JSON.stringify([
    d.length,
    d.width,
    d.height,
    d.quantity,
    d.pieces,
    d.folder,
    d.centerJoint,
    d.tray,
    d.flap,
    d.panel,
    d.body,
    d.tab,
  ]);
  const [check, setCheck] = useState<Record<string, string>>({});
  const readings = check.layout === layout ? check : {};
  const isLoad = (k: string) => ["piece", "board", "extras"].includes(k);
  const data = (k: string) => (isLoad(k) ? values : readings);
  const field = (k: string, name: string) => (
    <label>
      {name}
      <input
        type="number"
        step="any"
        value={data(k)[k] ?? ""}
        onChange={(e) =>
          isLoad(k)
            ? set({ ...values, [k]: e.target.value })
            : setCheck({ ...readings, layout, [k]: e.target.value })
        }
      />
    </label>
  );
  const val = (k: string, n?: number) =>
    data(k)[k] === undefined
      ? n
      : data(k)[k] !== "" && Number.isFinite(+data(k)[k]) && +data(k)[k] >= 0
        ? +data(k)[k]
        : undefined;
  const load = {
    pieceWeight:
      val("piece", info?.load.pieceWeight ?? p?.pieceWeight) || undefined,
    extraWeight: val("extras", info?.load.extraWeight),
    sheetWeight: val("board", info?.load.sheetWeight) || undefined,
  };
  const outside = ["x", "y", "z"].map((k) => val(k) ?? 0) as Dimensions;
  const full = val("full"),
    last = val("last");
  const partial = s.metrics.cartons > 1 && d.quantity % d.pieces !== 0;
  const valid =
    outside.every((n, i) => n > [d.length, d.width, d.height][i]) &&
    full &&
    (!partial || (last && last <= full));
  const measured = valid && full ? { outside, full, last } : undefined;
  const result = shipment(s, load, { ...prefs, mode }, measured);
  return (
    <div className="cs-ship-manual">
      {p && packed && (
        <div className="cs-pack-note">
          <b>{packingNames[packed.mode]}</b> · Finished {span(p.length)} ×{" "}
          {span(p.width)} {unit} → packed {span(packed.length)} ×{" "}
          {span(packed.width)} {unit} · {span(packed.thickness!)} {unit}/pc
          {p.measured &&
            " · measured " +
              span(p.measured) +
              " " +
              unit +
              " / " +
              p.sample +
              " pcs"}
          {packed.extraHeight > 0 &&
            " · +" + span(packed.extraHeight) + " " + unit + "/stack"}
          {p.configuration && " · permission confirmed for original job only"}
          {!fitsPacking(d) && (
            <strong role="alert">
              {" "}
              · Product no longer fits. Review the arrangement before release.
            </strong>
          )}
        </div>
      )}
      <ShippingLine s={result} unit={unit}>
        <p>
          {d.tested ? "Physically tested" : "Physical test pending"} ·{" "}
          {d.approved
            ? "Approved for production"
            : "Production approval pending"}{" "}
          · inputs for this layout only
        </p>
        <div className="cs-ship-fields">
          <label>
            Fulfillment
            <select
              value={mode}
              onChange={(e) => setMode(e.target.value as Mode)}
            >
              {modes.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
          {field("piece", "Product lb/pc")}
          {field("extras", "Supplies lb/box")}
          {d.material.weight == null ? (
            field("board", "Board lb/sheet")
          ) : (
            <span>Board {lbs(d.material.weight)}/sheet</span>
          )}
        </div>
        <p>
          {p?.pieceWeight != null &&
            "Finder weight " + p.pieceWeight.toFixed(5) + " lb/pc. "}
          Current inputs · product {lbs(load.pieceWeight ?? null)} · supplies{" "}
          {lbs(load.extraWeight ?? null)} · tare {lbs(result.tare)}. Enter zero
          for no supplies.
        </p>
        <p>
          Optional scale check · enter all outside axes in inches and packed
          weights in pounds. Include the partial carton when present.
        </p>
        <div className="cs-ship-fields">
          {field("x", "Outside L")}
          {field("y", "Outside W")}
          {field("z", "Outside H")}
          {field("full", "Packed lb")}
          {partial && field("last", "Final lb")}
        </div>
        {!measured &&
          ["x", "y", "z", "full", "last"].some((k) => readings[k]) && (
            <b>Check dimensions and weights. Still using estimates.</b>
          )}
      </ShippingLine>
    </div>
  );
}
