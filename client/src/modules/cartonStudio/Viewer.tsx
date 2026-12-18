import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Maximize,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Ruler,
} from "lucide-react";
import {
  type Page,
  pageFor,
  type PageMode,
  type Snapshot,
  type Unit,
  display,
} from "@shared/cartonStudio/shared";
import { stats } from "@shared/cartonStudio/measures";
import "./viewer.css";

export type Mode = PageMode;
type ViewerProps = {
  blankPage?: Page | null;
  snapshot?: Snapshot;
  error: string;
  mode: Mode;
  onMode: (m: Mode) => void;
  unit: Unit;
  inspector: boolean;
  onToggle: () => void;
};
type Camera = { x: number; y: number; zoom: number };
const home: Camera = { x: 0, y: 0, zoom: 1 };
const clamp = (v: number, max: number) => Math.min(max, Math.max(-max, v));
const money = (v: number) =>
  v.toLocaleString("en-US", { style: "currency", currency: "USD" });

function operationPaths(page: Page) {
  const paths = { Cut: "", Crease: "" };
  for (const [op, x, y, X, Y] of page.lines)
    paths[op] += `M${x} ${y}L${X} ${Y}`;
  for (const [op, x, y, a, b, c, d, u, v] of page.cubics ?? [])
    paths[op] += "M" + x + " " + y + "C" + [a, b, c, d, u, v].join(" ");
  return paths;
}

function Metrics({
  snapshot,
  mode,
  unit,
}: Required<Pick<ViewerProps, "snapshot" | "mode" | "unit">>) {
  const { blank, metrics } = snapshot;
  const page = pageFor(snapshot, mode);
  const distances = useMemo(() => {
    if (!page) return null;
    return (["Cut", "Crease"] as const).map((op) => {
      const stat = stats(page, op);
      const distance =
        unit === "mm"
          ? (stat.inches * 0.0254).toFixed(2) + " m"
          : (stat.inches / 12).toFixed(2) + " ft";
      return (
        <div key={op}>
          <dt>
            {op} / {mode === "lidSheet" ? "lid sheet" : mode}
          </dt>
          <dd>{distance}</dd>
          <dd>{stat.count} paths</dd>
        </div>
      );
    });
  }, [page, mode, unit]);
  const plan = snapshot.plan;
  if (plan) {
    const single = plan.type === "Base" || plan.type === "Lid";
    const area = (n: number) =>
      unit === "mm"
        ? (n * 0.00064516).toFixed(2) + " m²"
        : (n / 144).toFixed(2) + " ft²";
    return (
      <dl className="cs-metrics">
        <div>
          <dt>{plan.type} · per sheet</dt>
          <dd>
            {snapshot.sheet
              ? [
                  plan.basesPerSheet &&
                    plan.basesPerSheet +
                      (plan.basesPerSheet === 1 ? " base" : " bases"),
                  plan.lidsPerSheet &&
                    plan.lidsPerSheet +
                      (plan.lidsPerSheet === 1 ? " lid" : " lids"),
                ]
                  .filter(Boolean)
                  .join(plan.type === "Mixed" ? " + " : " / ")
              : "No layout"}
          </dd>
          <dd>
            {plan.type === "Separate"
              ? plan.baseSheets + " base + " + plan.lidSheets + " lid sheets"
              : metrics.sheets + (metrics.sheets === 1 ? " sheet" : " sheets")}
          </dd>
        </div>
        {snapshot.sheet && (
          <>
            <div>
              <dt>{single ? "Parts" : "Complete sets"}</dt>
              <dd>
                {single ? metrics.sheets * metrics.yield : plan.sets} made
              </dd>
              <dd>{metrics.cartons} required</dd>
            </div>
            <div>
              <dt>Board usage</dt>
              <dd>{area(plan.stockArea)}</dd>
              <dd>{metrics.utilization.toFixed(1)}% utilization</dd>
            </div>
            <div>
              <dt>Board cost</dt>
              <dd>{money(metrics.total)}</dd>
              <dd>
                {money(metrics.perCarton)} / {single ? "part" : "set"} ordered
              </dd>
            </div>
          </>
        )}
        {distances}
      </dl>
    );
  }
  return (
    <dl className="cs-metrics">
      <div>
        <dt>Blank size</dt>
        <dd>
          {display(blank.width, unit)} × {display(blank.height, unit)}
        </dd>
        <dd>{unit === "mm" ? "Millimeters" : "Inches"}</dd>
      </div>
      {snapshot.sheet && (
        <div>
          <dt>Sheet yield</dt>
          <dd>{metrics.yield} up</dd>
          <dd>{metrics.utilization.toFixed(1)}% utilization</dd>
        </div>
      )}
      {!snapshot.sheet && (
        <div className="cad-caution">
          <dt>Sheet yield</dt>
          <dd>No layout</dd>
          <dd>Check sheet settings</dd>
        </div>
      )}
      {distances}
      {snapshot.sheet && (
        <>
          <div>
            <dt>Order</dt>
            <dd>
              {metrics.cartons} {metrics.cartons === 1 ? "carton" : "cartons"}
            </dd>
            <dd>
              {metrics.sheets} {metrics.sheets === 1 ? "sheet" : "sheets"}
            </dd>
          </div>
          <div>
            <dt>Board cost</dt>
            <dd>{money(metrics.total)}</dd>
            <dd>{money(metrics.perCarton)} / carton</dd>
          </div>
        </>
      )}
    </dl>
  );
}

export default function Viewer({
  blankPage,
  snapshot,
  error,
  mode,
  onMode,
  unit,
  inspector,
  onToggle,
}: ViewerProps) {
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; id: number } | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [camera, setCamera] = useState(home);
  const [cut, setCut] = useState(true);
  const [crease, setCrease] = useState(true);
  const [dimensions, setDimensions] = useState(true);
  const page = blankPage ?? (snapshot && pageFor(snapshot, mode));
  const paths = useMemo(() => page && operationPaths(page), [page]);
  const pad = dimensions ? 48 : 24;
  const fit =
    page &&
    Math.max(
      0,
      Math.min(
        (size.width - 2 * pad) / page.width,
        (size.height - 2 * pad) / page.height,
      ),
    );
  const baseWidth = (page?.width ?? 0) * (fit ?? 0);
  const baseHeight = (page?.height ?? 0) * (fit ?? 0);
  const width = baseWidth * camera.zoom;
  const height = baseHeight * camera.zoom;

  // Keep part of the artboard reachable when zooming from empty space.
  const bound = useCallback(
    ({ x, y, zoom }: Camera) => ({
      zoom,
      x: clamp(x, Math.max(0, (size.width + baseWidth * zoom) * 0.5 - 32)),
      y: clamp(y, Math.max(0, (size.height + baseHeight * zoom) * 0.5 - 32)),
    }),
    [baseWidth, baseHeight, size.width, size.height],
  );

  const fitView = useCallback(() => {
    setCamera(home);
    drag.current = null;
  }, []);
  const zoomBy = useCallback(
    (ratio: number, x = 0, y = 0) => {
      setCamera((old) => {
        const zoom = Math.max(0.25, Math.min(64, old.zoom * ratio));
        return bound({
          zoom,
          x: x + ((old.x - x) * zoom) / old.zoom,
          y: y + ((old.y - y) * zoom) / old.zoom,
        });
      });
    },
    [bound],
  );
  useLayoutEffect(fitView, [
    fitView,
    mode,
    page?.width,
    page?.height,
    dimensions,
  ]);
  useLayoutEffect(() => {
    const element = stage.current!;
    const observer = new ResizeObserver(([entry]) => {
      setSize({
        width: entry.contentRect.width,
        height: entry.contentRect.height,
      });
      fitView();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [fitView]);
  useLayoutEffect(() => {
    const element = stage.current!;
    function wheel(event: WheelEvent) {
      if (event.ctrlKey) return;
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      const delta = event.deltaY * (event.deltaMode === 1 ? 16 : 1);
      zoomBy(
        Math.exp(-delta * 0.002),
        event.clientX - rect.left - rect.width / 2,
        event.clientY - rect.top - rect.height / 2,
      );
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => {
      element.removeEventListener("wheel", wheel);
    };
  }, [zoomBy]);

  const TogglePanel = inspector ? PanelLeftClose : PanelLeftOpen;
  return (
    <div className="cs-preview">
      <div className="cs-tools">
        <button
          type="button"
          aria-label="Toggle inspector"
          aria-expanded={inspector}
          title="Toggle inspector"
          onClick={onToggle}
        >
          <TogglePanel size={18} />
        </button>
        <div className="cs-segment">
          {(blankPage !== undefined ? ["blank"] : snapshot?.components
            ? snapshot.lidSheet
              ? ["base", "lid", "sheet", "lidSheet"]
              : ["base", "lid", "sheet"]
            : (["blank", "sheet"] as Mode[])
          ).map((m) => (
            <button
              key={m}
              aria-pressed={mode === m}
              onClick={() => onMode(m as Mode)}
            >
              {m === "sheet" && snapshot?.lidSheet
                ? "Base sheet"
                : m === "lidSheet"
                  ? "Lid sheet"
                  : m[0].toUpperCase() + m.slice(1)}
            </button>
          ))}
        </div>
        <div className="cs-scale">
          <button
            aria-label="Zoom out"
            disabled={!page || camera.zoom <= 0.25}
            onClick={() => zoomBy(0.8)}
          >
            <Minus size={16} />
          </button>
          <output aria-label="Zoom">{Math.round(camera.zoom * 100)}%</output>
          <button
            aria-label="Zoom in"
            disabled={!page || camera.zoom >= 64}
            onClick={() => zoomBy(1.25)}
          >
            <Plus size={16} />
          </button>
          <button disabled={!page} onClick={fitView}>
            <Maximize size={15} />
            Fit
          </button>
        </div>
        <div
          className="cs-layers"
          title="Preview only. Exports always include both operations."
        >
          <label>
            <input
              type="checkbox"
              checked={cut}
              onChange={(e) => setCut(e.target.checked)}
            />
            <span className="cs-line-cut" />
            Cut
          </label>
          <label>
            <input
              type="checkbox"
              checked={crease}
              onChange={(e) => setCrease(e.target.checked)}
            />
            <span className="cs-line-crease" />
            Crease
          </label>
          <label>
            <input
              type="checkbox"
              checked={dimensions}
              onChange={(e) => setDimensions(e.target.checked)}
            />
            <Ruler size={16} />
            Dimensions
          </label>
        </div>
      </div>

      <div
        className="cs-stage"
        ref={stage}
        onDoubleClick={fitView}
        title="Scroll to zoom · Drag to pan · Double-click to fit"
        onPointerDown={(e) => {
          if (e.button !== 0 || !page) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = {
            id: e.pointerId,
            x: e.clientX - camera.x,
            y: e.clientY - camera.y,
          };
        }}
        onPointerMove={(e) => {
          const start = drag.current;
          if (!start || start.id !== e.pointerId) return;
          setCamera(
            bound({
              zoom: camera.zoom,
              x: e.clientX - start.x,
              y: e.clientY - start.y,
            }),
          );
        }}
        onLostPointerCapture={() => (drag.current = null)}
      >
        {page && paths ? (
          <div
            className="cad-page"
            style={{
              width,
              height,
              left: (size.width - width) / 2 + camera.x,
              top: (size.height - height) / 2 + camera.y,
            }}
          >
            <svg
              role="img"
              aria-label={
                mode === "sheet" || mode === "lidSheet"
                  ? "Nested sheet preview"
                  : "Individual blank preview"
              }
              viewBox={`0 0 ${page.width} ${page.height}`}
              width="100%"
              height="100%"
              preserveAspectRatio="none"
            >
              <g
                transform={`translate(0 ${page.height}) scale(1 -1)`}
                fill="none"
              >
                {cut && (
                  <path
                    d={paths.Cut}
                    stroke="var(--cs-accent)"
                    strokeWidth="1.7"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
                {crease && (
                  <path
                    d={paths.Crease}
                    stroke="var(--cs-orange)"
                    strokeWidth="1.55"
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            </svg>
            {dimensions && (
              <>
                <div className="cs-axis cs-horizontal">
                  <span>
                    {display(page.width, unit)} {unit}
                  </span>
                </div>
                <div className="cs-axis cs-vertical" style={{ width: height }}>
                  <span>
                    {display(page.height, unit)} {unit}
                  </span>
                </div>
              </>
            )}
          </div>
        ) : (
          <p className="cs-warning" role="alert">
            {error || snapshot?.warning || "Check your dimensions."}
            {snapshot && (
              <button
                onClick={() =>
                  onMode(
                    snapshot.plan?.type === "Lid"
                      ? "lid"
                      : snapshot.components
                        ? "base"
                        : "blank",
                  )
                }
              >
                View blank
              </button>
            )}
          </p>
        )}
        {page && !cut && !crease && (
          <p className="cs-warning">Cut and crease are hidden in preview.</p>
        )}
        {page && (!cut || !crease) && (
          <span className="cs-layer-note">Exports include both operations</span>
        )}
      </div>
      {snapshot && <Metrics snapshot={snapshot} unit={unit} mode={mode} />}
    </div>
  );
}
