import { useMemo, useState } from "react";
import { ChevronLeft, Download, FilePlus2, History, Save } from "lucide-react";
import {
  sameStructure,
  pageFor,
  type Design,
  type Material,
  type Saved,
  type Snapshot,
  type Unit,
} from "@shared/cartonStudio/shared";
import { manufacture, reprice } from "@shared/cartonStudio/baseline";
import { NestBar, useNesting } from "./Optimization";
import { serialize } from "@shared/cartonStudio/exporters";
import Viewer, { type Mode } from "./Viewer";
import OrderLinks from "./OrderLinks";
import { Inspector } from "./Inspector";
import { DesignerShipping } from "./Shipping";
import { titan, type Preferences } from "@shared/cartonStudio/policy";
import type { PackInfo } from "@shared/cartonStudio/shipping";
import "./designer.css";

function withoutRecipe({ optimization: _recipe, ...rest }: Design) {
  return rest;
}
const mime = {
  dxf: "application/dxf",
  pdf: "application/pdf",
  svg: "image/svg+xml",
  json: "application/json",
};
type Format = keyof typeof mime;
export function download(snapshot: Snapshot, mode: Mode, format: Format) {
  const file = serialize(snapshot, mode, format);
  const link = document.createElement("a");
  const name = snapshot.design.name.replace(/[\\/:*?"<>|]/g, "-").slice(0, 96);
  link.href = URL.createObjectURL(new Blob([file], { type: mime[format] }));
  link.download =
    [
      name,
      snapshot.design.style,
      format === "json"
        ? "design"
        : mode === "lidSheet"
          ? "lid-sheet"
          : mode === "sheet" && snapshot.plan
            ? (snapshot.lidSheet ? "base" : snapshot.plan.type.toLowerCase()) +
              "-sheet"
            : mode,
    ].join("-") +
    "." +
    format;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
}

type Props = {
  initialGrid?: Design;
  shippingDefaults?: Preferences;
  packInfo?: PackInfo;
  orderId: string | null;
  canLink: boolean;
  saved: Saved | null;
  design: Design;
  onChange: (d: Design) => void;
  materials: Material[];
  dirty: boolean;
  busy: boolean;
  unit: Unit;
  onUnit: (u: Unit) => void;
  readOnly: boolean;
  onSave: (asNew: boolean, design: Design) => void;
  onHistory: () => void;
  onCatalog: () => void;
};

export default function Designer({
  initialGrid,
  shippingDefaults,
  packInfo,
  saved,
  orderId,
  canLink,
  design,
  onChange,
  materials,
  dirty,
  busy,
  unit,
  onUnit,
  readOnly,
  onSave,
  onHistory,
  onCatalog,
}: Props) {
  const [inspector, setInspector] = useState(true);
  const [requestedMode, setMode] = useState<Mode>("sheet");
  const [format, setFormat] = useState<Format>("dxf");
  const [exportError, setExportError] = useState("");
  const mustSave = !!saved && !sameStructure(saved.design, design);
  const recalculate =
    !saved ||
    mustSave ||
    (!!design.optimization &&
      Math.ceil(design.quantity / design.pieces) !==
        saved.snapshot.metrics.cartons);
  const { snapshot: grid, error } = useMemo(() => {
    try {
      // A historical revision must retain its original paths, including after
      // an engine update or edits limited to pricing or order information.
      const snapshot =
        saved && !recalculate
          ? dirty
            ? reprice(saved.snapshot, design)
            : saved.snapshot
          : manufacture(withoutRecipe(design));
      return { snapshot, error: "" };
    } catch (e) {
      return {
        error: e instanceof Error ? e.message : "Invalid carton settings.",
      };
    }
  }, [design, saved, recalculate, dirty]);
  // A quoted grid may be cheaper than a denser layout. Keep that choice
  // until the operator edits the job or explicitly starts optimization.
  const keepGrid =
    !!initialGrid &&
    initialGrid.quantity === design.quantity &&
    initialGrid.pieces === design.pieces &&
    sameStructure(initialGrid, design);
  const nest = useNesting(
    design,
    readOnly ? undefined : grid,
    recalculate && !keepGrid,
    saved ? saved.id + "/" + saved.revision : "new",
  );
  // Pinned and viewer-only sessions bypass search and always use the saved revision.
  const selected = readOnly ? grid : nest.snapshot;
  const layoutChanged = !!(
    saved &&
    selected &&
    !sameStructure(saved.design, selected.design)
  );
  const snapshot =
    selected &&
    layoutChanged &&
    (selected.design.tested || selected.design.approved)
      ? {
          ...selected,
          design: { ...selected.design, tested: false, approved: false },
        }
      : selected;
  const displayed = snapshot?.design ?? design;
  const mode: Mode = design.tray
    ? requestedMode === "blank"
      ? "base"
      : requestedMode === "lidSheet" && !snapshot?.lidSheet
        ? "sheet"
        : requestedMode
    : requestedMode === "base" || requestedMode === "lid"
      ? "blank"
      : requestedMode === "lidSheet"
        ? "sheet"
        : requestedMode;
  const status = saved?.archived
    ? "Archived"
    : readOnly
      ? "Read only"
      : dirty
        ? "Unsaved changes"
        : saved
          ? "Saved"
          : "New design";
  const edit = (next: Design) => {
    setExportError("");
    onChange(
      sameStructure(design, next)
        ? next
        : { ...next, approved: false, tested: false },
    );
  };
  const runExport = () => {
    if (!snapshot) return;
    try {
      download(snapshot, mode, format);
      setExportError("");
    } catch (e) {
      setExportError(
        e instanceof Error ? e.message : "Could not create the file.",
      );
    }
  };

  return (
    <section className="cad">
      <div className="cad-bar">
        <button
          aria-label="All categories"
          title="All categories"
          onClick={onCatalog}
        >
          <ChevronLeft size={18} />
        </button>
        <input
          className="cad-name"
          aria-label="Design name"
          value={design.name}
          maxLength={160}
          readOnly={readOnly}
          placeholder="Design name"
          onFocus={(e) => e.target.select()}
          onChange={(e) => edit({ ...design, name: e.target.value })}
        />
        <div className="cad-state">
          {saved && (
            <strong>
              {saved.number} · Rev {saved.revision}
            </strong>
          )}
          <span className={dirty ? "cad-caution" : ""}>{status}</span>
          <span className="cad-approval">
            {displayed.approved
              ? "Approved"
              : displayed.tested
                ? "Physically tested"
                : design.stage}
          </span>
        </div>
        <div className="cad-actions">
          {saved && (
            <button onClick={onHistory}>
              <History size={16} />
              History
            </button>
          )}
          {!readOnly && (
            <>
              <button
                disabled={!snapshot || busy || nest.working}
                onClick={() => snapshot && onSave(true, snapshot.design)}
              >
                <FilePlus2 size={16} />
                Save As
              </button>
              <button
                disabled={
                  !snapshot || busy || nest.working || (!dirty && !!saved)
                }
                onClick={() => snapshot && onSave(false, snapshot.design)}
              >
                <Save size={16} />
                Save
              </button>
            </>
          )}
          <select
            aria-label="Export format"
            value={format}
            onChange={(e) => {
              setFormat(e.target.value as Format);
              setExportError("");
            }}
          >
            {Object.keys(mime).map((f) => (
              <option value={f} key={f}>
                {f.toUpperCase()}
              </option>
            ))}
          </select>
          <button
            className="cad-export"
            onClick={runExport}
            disabled={
              !snapshot ||
              nest.working ||
              (format !== "json" && !pageFor(snapshot, mode))
            }
          >
            <Download size={16} />
            Export{" "}
            {format === "json"
              ? "design"
              : mode === "lidSheet"
                ? "lid sheet"
                : mode === "sheet" && snapshot?.lidSheet
                  ? "base sheet"
                  : mode}
          </button>
        </div>
      </div>
      {!readOnly && grid && <NestBar nest={nest} design={design} edit={edit} />}
      {snapshot && (
        <DesignerShipping
          key={JSON.stringify([
            snapshot.design.style,
            snapshot.design.material.id,
            snapshot.design.caliper,
            snapshot.design.material.sheetWidth,
            snapshot.design.material.sheetHeight,
            snapshot.design.material.weight,
            !!snapshot.design.packing,
          ])}
          snapshot={snapshot}
          unit={unit}
          info={packInfo}
          defaults={shippingDefaults ?? titan}
        />
      )}
      {exportError && (
        <div className="cad-error" role="alert">
          {exportError}
        </div>
      )}
      <div className="cad-work">
        {inspector && (
          <Inspector
            links={
              <OrderLinks
                {...{
                  orderId,
                  saved,
                  design,
                  unit,
                  dirty,
                  readOnly,
                  canLink,
                  materials,
                }}
                onChange={edit}
              />
            }
            design={design}
            materials={materials}
            snapshot={snapshot}
            unit={unit}
            onUnit={onUnit}
            onChange={edit}
            disabled={readOnly || busy}
            mustSave={mustSave || layoutChanged}
          />
        )}
        <Viewer
          snapshot={snapshot}
          error={error}
          mode={mode}
          onMode={(m) => {
            setMode(m);
            setExportError("");
          }}
          unit={unit}
          inspector={inspector}
          onToggle={() => setInspector(!inspector)}
        />
      </div>
    </section>
  );
}
