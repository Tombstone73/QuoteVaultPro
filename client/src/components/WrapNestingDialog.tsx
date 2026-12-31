import { WrapPricePanel, type WrapChange } from "./WrapPricePanel";
import { useMutation } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { suggestWrapTilePlan, wrapAssumptionsSchema, wrapLineAllowsRotation, wrapLineFit, wrapPieceLabel, wrapPreviewPath, wrapTileGeometry,
  type WrapAssumptions, type WrapLine, type WrapPreview, type WrapPreviewInput, type WrapRotationOverride, type WrapTilePlan } from "@shared/wrapNesting";

const fields = [
  ["physicalWidthIn", "Physical width (in)"],
  ["usableWidthIn", "Usable print width (in)"],
  ["spacingIn", "Between pieces (in)"],
  ["maxPanelLengthIn", "Maximum panel length (in)"],
  ["leadIn", "Lead allowance per panel (in)"],
  ["trailIn", "Trail allowance per panel (in)"],
  ["billingIncrementIn", "Billing increment (in)"],
] as const;
const format = (value: number) => Number(value.toFixed(3)).toLocaleString();
const footage = (value: number | null) => value == null ? "Unspecified" : format(value / 12) + " ft";
const laminateLabel = (value: WrapPreview["lines"][number]["laminate"]) => value === "none" ? "No laminate" : value?.label ?? "Laminate unknown";

type TileDraft = { overlapOverrideIn?: number | null; edited?: { rotated: boolean; finishedWidthsIn: (number | null)[] } };
type SizedAssumptions = Parameters<typeof wrapLineFit>[1];

type ResolvedTileDraft = {
  error?: string;
  widths?: (number | null)[];
  rotated?: boolean;
  tiles?: ReturnType<typeof wrapTileGeometry>["tiles"];
  plan?: WrapTilePlan;
};

function effectiveOverlap(draft: TileDraft, sharedOverlapIn: number | null) {
  return draft.overlapOverrideIn === undefined ? sharedOverlapIn : draft.overlapOverrideIn;
}

function validOverlap(overlapIn: number | null, usableWidthIn: number): overlapIn is number {
  return overlapIn != null && Number.isFinite(overlapIn) && overlapIn >= 0 && overlapIn < usableWidthIn;
}

function resolveTileDraft(line: WrapLine, settings: SizedAssumptions, draft: TileDraft, sharedOverlapIn: number | null): ResolvedTileDraft {
  const overlapIn = effectiveOverlap(draft, sharedOverlapIn);
  const split = draft.edited ?? (validOverlap(overlapIn, settings.usableWidthIn) ? suggestWrapTilePlan(line, settings, overlapIn) : undefined);
  const widths = split?.finishedWidthsIn;
  const rotated = split?.rotated;
  if (!validOverlap(overlapIn, settings.usableWidthIn)) {
    return { widths, rotated, error: overlapIn == null ? "Enter seam overlap. Use 0 for a butt seam."
      : "Seam overlap must be zero or greater and less than the usable width." };
  }
  if (!split) return { error: "A split could not be suggested with this overlap and usable width." };
  if (split.finishedWidthsIn.some(width => width == null)) return { widths, rotated, error: "Enter each editable finished width." };
  const plan: WrapTilePlan = { lineId: line.id, overlapIn, rotated: split.rotated, finishedWidthsIn: split.finishedWidthsIn.map(width => width!) };
  const geometry = wrapTileGeometry(line, settings, plan);
  return { widths, rotated, ...geometry, plan: geometry.tiles ? plan : undefined };
}

function TileEditor({ line, draft, change, resolved, sharedOverlapIn }: {
  line: WrapLine;
  draft: TileDraft;
  sharedOverlapIn: number | null;
  change: (draft?: TileDraft) => void;
  resolved: ResolvedTileDraft;
}) {
  return <fieldset className="space-y-2 rounded-md border p-3 text-sm">
    <legend className="px-1 font-medium">Tile line {line.number}</legend>
    <div className="flex flex-wrap items-end gap-2">
      <label className="space-y-1 text-xs">
        <span>Seam overlap (in)</span>
        <Input type="number" min="0" step="any" value={effectiveOverlap(draft, sharedOverlapIn) ?? ""} placeholder="Enter overlap"
          onChange={event => change({ ...draft, overlapOverrideIn: event.target.value === "" ? null : Number(event.target.value) })} />
      </label>
      {draft.overlapOverrideIn === undefined ? <>
        <span className="self-center pt-3 text-xs text-muted-foreground">Uses shared overlap</span>
        {sharedOverlapIn != null && <Button size="sm" variant="ghost"
          onClick={() => change({ ...draft, overlapOverrideIn: sharedOverlapIn })}>Keep this overlap</Button>}
      </> : <Button size="sm" variant="ghost" onClick={() => change({ ...draft, overlapOverrideIn: undefined })}>Use shared overlap</Button>}
      {draft.edited && <Button size="sm" variant="outline" onClick={() => change({ ...draft, edited: undefined })}>Reset suggested widths</Button>}
      <Button size="sm" variant="outline" onClick={() => change()}>Remove tiling</Button>
    </div>
    {resolved.widths && <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        {resolved.rotated && "Graphic rotated 90° before tiling. "}
        Tiles are listed left to right in assembly order. Each tile except the last carries overlap on its right edge.
      </p>
      <table className="w-full text-left text-xs">
        <thead><tr><th scope="col">Tile</th><th scope="col">Finished width (in)</th><th scope="col">Printed width (in)</th></tr></thead>
        <tbody>
          {resolved.widths.map((value, i) => <tr key={i}>
            <th scope="row">{i + 1}</th>
            <td><Input className="my-1 max-w-32" aria-label={"Tile " + (i + 1) + " finished width (in)"} type="number" min="0" step="any"
              value={value ?? ""} onChange={event => {
                const next = event.target.value === "" ? null : Number(event.target.value);
                change({ ...draft, edited: { rotated: resolved.rotated!, finishedWidthsIn: resolved.widths!.map((old, index) => index === i ? next : old) } });
              }} /></td>
            <td>{resolved.tiles ? format(resolved.tiles[i].w) : "—"}</td>
          </tr>)}
          <tr><th scope="row">{resolved.widths.length + 1} (last)</th>
            <td>{resolved.tiles ? format(resolved.tiles.at(-1)!.finishedWidthIn) : "—"} (remainder)</td>
            <td>{resolved.tiles ? format(resolved.tiles.at(-1)!.w) : "—"}</td></tr>
        </tbody>
      </table>
    </div>}
    {resolved.error && <p role="alert" className="text-xs text-destructive">{resolved.error}</p>}
  </fieldset>;
}

type NestResult = NonNullable<WrapPreview["result"]>;
type NestPanel = NestResult["runs"][number]["panels"][number];

function PanelDiagram({ panel, number, width, lead }: { panel: NestPanel; number: number; width: number; lead: number }) {
  const viewport = useRef<HTMLDivElement>(null);
  const illustration = useRef<SVGSVGElement>(null);
  const [inspected, setInspected] = useState<NestPanel["placements"][number]>();
  const [enlarged, setEnlarged] = useState(false);
  const [renderedWidth, setRenderedWidth] = useState(0);
  const mobile = useIsMobile();
  const length = panel.occupiedIn + panel.knownAllowanceIn;
  const long = length > width * 3;
  const horizontal = long && !mobile;
  const viewWidth = horizontal ? length : width;
  const viewHeight = horizontal ? width : length;
  const scale = renderedWidth / viewWidth;

  useLayoutEffect(() => {
    const svg = illustration.current;
    if (!svg) return;
    const measure = () => setRenderedWidth(svg.getBoundingClientRect().width);
    const observer = new ResizeObserver(measure);
    observer.observe(svg);
    measure();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const pane = viewport.current;
    const svg = illustration.current;
    if (!inspected || !long || !pane || !svg) return;
    const actualScale = svg.getBoundingClientRect().width / viewWidth;
    const start = (inspected.y + lead) * actualScale;
    if (horizontal) pane.scrollLeft = start - pane.clientWidth / 5;
    else pane.scrollTop = start - pane.clientHeight / 5;
  }, [inspected, enlarged, horizontal, long, lead, viewWidth]);

  const direction = horizontal ? "left to right" : "downward";
  return <figure className="min-w-0 max-w-full space-y-1"
    style={{ width: long ? "100%" : Math.min(5 * width, 400, 440 * width / length) }}>
    <figcaption className="text-xs">Panel {number} · {format(panel.occupiedIn)} in occupied{panel.productionIn != null ? " · " + format(panel.productionIn) + " in production" : ""} · {panel.placements.length} {panel.placements.some(piece => piece.tile) ? "printed pieces" : "copies"}</figcaption>
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span>Roll direction {horizontal ? "→" : "↓"} ({direction})</span>
      {horizontal && <button type="button" className="rounded-sm px-1 py-1 underline"
        onClick={() => setEnlarged(value => !value)}>{enlarged ? "Show whole roll" : "Enlarge layout"}</button>}
    </div>
    <details className="text-xs">
      <summary className="cursor-pointer rounded-sm underline">Inspect pieces ({panel.placements.length})</summary>
      <ul className="my-1 max-h-44 space-y-1 overflow-y-auto">
        {panel.placements.map(piece => {
          const label = wrapPieceLabel(piece);
          const name = "Line " + piece.number + ", copy " + piece.copy + (piece.tile ? ", tile " + piece.tile.index + " of " + piece.tile.count : "");
          return <li key={label}>
            <button type="button" aria-pressed={inspected === piece} className="w-full rounded-sm px-1 py-1 text-left hover:bg-muted aria-pressed:bg-muted"
              onClick={() => {
                setInspected(piece);
                if (horizontal) setEnlarged(true);
              }}>
              <span className="font-medium">{name}</span> · {format(piece.w)} × {format(piece.h)} in
              {piece.rotated && " · rotated 90°"}
            </button>
          </li>;
        })}
      </ul>
    </details>
    <div ref={viewport} role={long ? "region" : undefined} aria-label={long ? "Scroll panel " + number + " layout" : undefined}
      tabIndex={long ? 0 : undefined}
      className={long
        ? "max-h-[min(55dvh,32rem)] overflow-auto overscroll-contain border focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
        : "border"}>
      <svg ref={illustration} role="img" aria-label={"To-scale layout for panel " + number + ", roll direction " + direction}
        viewBox={[0, 0, viewWidth, viewHeight].join(" ")} width={viewWidth} height={viewHeight}
        style={horizontal && enlarged ? { minWidth: length * 128 / width } : undefined}
        className="block h-auto w-full bg-muted text-foreground">
        {panel.placements.map(piece => {
          const label = wrapPieceLabel(piece);
          const active = inspected === piece;
          // Turn the drawing while keeping the engine coordinates and artwork rotation intact.
          const drawX = horizontal ? piece.y + lead : piece.x;
          const drawY = horizontal ? width - piece.x - piece.w : piece.y + lead;
          const drawWidth = horizontal ? piece.h : piece.w;
          const drawHeight = horizontal ? piece.w : piece.h;
          const fontPixels = Math.min(13, drawWidth * scale / (label.length * 0.5), drawHeight * scale * 0.65);
          return <g key={label}>
            <title>{label}{piece.rotated ? " · rotated 90°" : ""}</title>
            <rect x={drawX} y={drawY} width={drawWidth} height={drawHeight}
              fill={active ? "hsl(var(--primary) / .45)" : "hsl(var(--primary) / .23)"}
              stroke={active ? "hsl(var(--primary))" : "currentColor"} strokeWidth={active ? 2 : 0.75} vectorEffect="non-scaling-stroke" />
            {fontPixels >= 10 && <text textAnchor="middle" dominantBaseline="middle" fontSize={fontPixels / scale}
              textLength={Math.min(drawWidth * 0.96, label.length * 0.54 * fontPixels / scale)} lengthAdjust="spacingAndGlyphs"
              x={drawX + drawWidth / 2} y={drawY + drawHeight / 2} fill="currentColor">{label}</text>}
          </g>;
        })}
      </svg>
    </div>
  </figure>;
}

const rotationMessages: Record<NonNullable<WrapLine["rotationLock"]> | "off" | "keep" | "insufficient", string> = {
  off: "Rotation is off for this line. Allow 90° rotation to try the other orientation.",
  keep: "This line is set to Keep roll direction.",
  explicit: "The saved line preference keeps the artwork orientation by default.",
  unverified: "The saved line has rotation off and its reason is unknown. The preview kept its saved orientation.",
  insufficient: "Neither orientation fits the current width and length limits.",
};

function NestDiagram({ result, assumptions, lines }: { result: NestResult; assumptions: WrapAssumptions; lines: WrapLine[] }) {
  const width = assumptions.usableWidthIn!;
  const lineById = new Map(lines.map(line => [line.id, line]));
  const partial = result.placedCopies < result.requestedCopies;
  return <div className="space-y-4">
    <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-3">
      <div><dt>Finished copies placed</dt><dd className="font-semibold">{result.placedCopies} of {result.requestedCopies}</dd></div>
      {result.placedTiles > 0 && <div><dt>Printed tiles placed</dt><dd className="font-semibold">{result.placedTiles}</dd></div>}
      <div><dt>Finished artwork</dt><dd className="font-semibold">{format(result.finishedAreaSqFt)} sq ft</dd></div>
      <div><dt>Occupied artwork length{partial && " (partial)"}</dt><dd className="font-semibold">{footage(result.occupiedIn)} ({format(result.occupiedIn)} in)</dd></div>
      <div><dt>Known production allowances</dt><dd className="font-semibold">{footage(result.knownAllowanceIn)}</dd></div>
      <div><dt>Production footage</dt><dd className="font-semibold">{partial ? "Incomplete nest" : footage(result.productionIn)}</dd></div>
      <div><dt>Billable footage</dt><dd className="font-semibold">{partial ? "Incomplete nest" : footage(result.billableIn)}</dd></div>
    </dl>
    <p className="text-sm text-muted-foreground">
      {assumptions.spacingIn == null && "Spacing is unspecified. The drawing uses 0 in. "}
      {assumptions.maxPanelLengthIn == null && "No maximum panel length was supplied. "}
      {!partial && result.productionIn == null && "Enter both panel allowances, using 0 if none, to calculate production footage. "}
      {!partial && result.billableIn == null && "Billable footage requires the production allowances and a rounding policy. "}
      {partial && "Occupied length covers placed copies only. Place all copies to calculate whole-job footage."}
    </p>
    {result.runs.map((run, index) => <section key={run.lineIds[0]} className="space-y-2">
      <h3 className="text-sm font-semibold">Run {index + 1} · {run.film?.label ?? "Film unknown"} · {laminateLabel(run.laminate)}</h3>
      {(!run.film || !run.laminate) && <p className="text-xs text-muted-foreground">This line is on its own run because material compatibility could not be verified.</p>}
      {run.unplaced.length > 0 && <ul aria-label="Skipped copies" className="space-y-1 text-sm text-destructive">
        {run.lineIds.map(id => {
          const pieces = run.unplaced.filter(piece => piece.lineId === id);
          const [piece] = pieces;
          if (!piece) return null;
          const line = lineById.get(id);
          const rotation = line && wrapLineAllowsRotation(line, assumptions.allowRotation) ? "insufficient"
            : line?.rotationOverride === "keep" ? "keep"
            : line?.rotationLocked ? line.rotationLock ?? "unverified" : "off";
          return <li key={id}>
            <span className="font-medium">{pieces.map(wrapPieceLabel).join(", ")}</span>
            {line && " · " + format(line.widthIn) + " × " + format(line.heightIn) + " in"}
            {" on " + format(width) + " in usable media. "}{rotationMessages[rotation]}
            {piece.reason === "length" ? " The graphic exceeds the maximum panel length after allowances."
              : " Use Tile to fit to split it across the roll."}
          </li>;
        })}
      </ul>}
      <div className="flex flex-wrap items-start gap-4">
        {run.panels.map((panel, index) => <PanelDiagram key={index} panel={panel} number={index + 1}
          width={width} lead={assumptions.leadIn ?? 0} />)}
      </div>
    </section>)}
  </div>;
}

export function WrapNestingDialog({ kind, recordId, applyPricing, pricingReason }: Pick<WrapPreviewInput, "kind" | "recordId"> & {
  applyPricing?: (changes: WrapChange[]) => Promise<void>;
  pricingReason?: string;
}) {
  const [applying, setApplying] = useState(false);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [rotationOverrides, setRotationOverrides] = useState<Record<string, WrapRotationOverride>>({});
  const [tileDrafts, setTileDrafts] = useState<Record<string, TileDraft>>({});
  const [sharedOverlapIn, setSharedOverlapIn] = useState<number | null>(null);
  const [settings, setSettings] = useState<WrapAssumptions>({});
  const [snapshot, setSnapshot] = useState<WrapPreview>();
  const mutation = useMutation({
    mutationFn: async (params: Pick<WrapPreviewInput, "lineIds" | "assumptions" | "tilePlans" | "rotationOverrides">) => {
      const response = await apiRequest("POST", wrapPreviewPath, { kind, recordId, ...params });
      const body: { data: WrapPreview } = await response.json();
      return body.data;
    },
    onSuccess: (data, params) => {
      setSnapshot(previous => params.lineIds && previous ? { ...data, lines: previous.lines.map(line =>
        data.lines.find(updated => updated.id === line.id) ?? line) } : data);
      if (!params.lineIds) {
        setSelected(data.lines.map(line => line.id));
        setSettings({ ...data.assumptions, spacingIn: data.assumptions.spacingIn ?? 0,
          leadIn: data.assumptions.leadIn ?? 0, trailIn: data.assumptions.trailIn ?? 0,
          billingIncrementIn: data.assumptions.billingIncrementIn ?? 12, billingScope: data.assumptions.billingScope ?? "run" });
      }
    },
  });
  const validation = wrapAssumptionsSchema.safeParse(settings);
  const sizedSettings = validation.success && settings.usableWidthIn != null ? { ...settings, usableWidthIn: settings.usableWidthIn } : null;
  const selectedLines = (snapshot?.lines ?? []).filter(line => selected.includes(line.id));
  const previewLines = selectedLines.map(line => ({ ...line, rotationOverride: rotationOverrides[line.id] }));
  const tilingOptions = previewLines.map(line => {
    const fit = sizedSettings ? wrapLineFit(line, sizedSettings) : undefined;
    const draft = tileDrafts[line.id];
    const resolved = draft && sizedSettings && fit?.kind === "tile" ? resolveTileDraft(line, sizedSettings, draft, sharedOverlapIn) : undefined;
    return { id: line.id, fit, resolved };
  });
  const oversizedOptions = tilingOptions.filter(({ fit }) => fit?.kind === "tile");
  const tilePlans = tilingOptions.flatMap(({ resolved }) => resolved?.plan ? [resolved.plan] : []);
  const invalidTiles = tilingOptions.some(({ resolved }) => resolved?.error);
  const clearResult = () => setSnapshot(prev => prev ? { ...prev, result: null } : prev);
  return <Dialog open={open} onOpenChange={next => {
    if (applying || mutation.isPending) return;
    setOpen(next);
    if (next) {
      setSelected([]);
      setRotationOverrides({});
      setTileDrafts({});
      setSharedOverlapIn(null);
      setSnapshot(undefined);
      mutation.mutate({});
    }
  }}>
    <DialogTrigger asChild><Button variant="outline" size="sm">Recalculate wrap footage</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] max-w-4xl grid-cols-1 overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Recalculate wrap footage</DialogTitle>
        <DialogDescription>{snapshot ? snapshot.label + ". " : ""}Preview from saved line dimensions and quantities. Save any line edits before recalculating. {kind === "order" ? "Prices change only when you apply them." : "Pricing preview only."}</DialogDescription>
      </DialogHeader>
      {mutation.isPending && <p role="status" className="text-sm">Calculating…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p>}
      {snapshot && (snapshot.lines.length === 0 ? <p>No saved, sized roll lines are available.</p> : <>
        <fieldset disabled={mutation.isPending || applying} className="space-y-2">
          <legend className="text-sm font-semibold">Lines to nest</legend>
          {sizedSettings && oversizedOptions.length > 0 && <fieldset className="rounded-md border p-3 text-sm">
            <legend className="px-1 font-medium">Shared tiling</legend>
            <div className="flex flex-wrap items-end gap-2">
              <label className="space-y-1 text-xs">
                <span>Seam overlap (in)</span>
                <Input type="number" min="0" step="any" className="w-40" value={sharedOverlapIn ?? ""} placeholder="0 for butt seam"
                  onChange={event => {
                    setSharedOverlapIn(event.target.value === "" ? null : Number(event.target.value));
                    clearResult();
                  }} />
              </label>
              <Button variant="outline" size="sm" disabled={!validOverlap(sharedOverlapIn, sizedSettings.usableWidthIn)} onClick={() => {
                setTileDrafts(old => {
                  const next = { ...old };
                  for (const { id } of oversizedOptions) next[id] ??= {};
                  return next;
                });
                clearResult();
              }}>Tile all oversized</Button>
              <span className="self-center pt-3 text-xs text-muted-foreground">
                {oversizedOptions.length} selected oversized {oversizedOptions.length === 1 ? "line" : "lines"}
              </span>
            </div>
            {sharedOverlapIn != null && !validOverlap(sharedOverlapIn, sizedSettings.usableWidthIn) &&
              <p role="alert" className="mt-2 text-xs text-destructive">Seam overlap must be zero or greater and less than the usable width.</p>}
          </fieldset>}
          {snapshot.lines.map(line => {
            const option = tilingOptions.find(candidate => candidate.id === line.id);
            const draft = tileDrafts[line.id];
            const changeTiling = (value?: TileDraft) => {
              setTileDrafts(old => {
                const next = { ...old };
                if (value) next[line.id] = value;
                else delete next[line.id];
                return next;
              });
              clearResult();
            };
            return <div data-bulk-selected={selected.includes(line.id)} key={line.id} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-1" checked={selected.includes(line.id)} onChange={event => {
                    setSelected(list => event.target.checked ? [...list, line.id] : list.filter(id => id !== line.id));
                    clearResult();
                  }} />
                  <span>{line.number}. {line.label} · {line.quantity} × {format(line.widthIn)} × {format(line.heightIn)} in
                    <span className="block text-xs text-muted-foreground">
                      {line.film?.label ?? "Film unknown"} · {laminateLabel(line.laminate)}{line.rotationLocked && (line.rotationLock === "explicit" ? " · Saved preference keeps roll direction" : " · Saved rotation off (reason unknown)")}
                    </span>
                  </span>
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  {snapshot.supportsLineRotationOverrides && <label className="flex items-center gap-2 text-xs">
                    Rotation
                    <select className="h-8 max-w-full rounded-md border bg-background px-2 text-xs"
                      aria-label={"Rotation for line " + line.number} disabled={!option}
                      value={rotationOverrides[line.id] ?? "default"} onChange={event => {
                        const value = event.target.value;
                        setRotationOverrides(old => {
                          const next = { ...old };
                          if (value === "allow" || value === "keep") next[line.id] = value;
                          else delete next[line.id];
                          return next;
                        });
                        clearResult();
                      }}>
                      <option value="default">Use default · rotation {wrapLineAllowsRotation(line, settings.allowRotation) ? "allowed" : "off"}</option>
                      <option value="allow">Allow 90° rotation</option>
                      <option value="keep">Keep roll direction</option>
                    </select>
                  </label>}
                  {option?.fit?.kind === "tile" && <>
                    <span className="text-xs text-muted-foreground">{format(sizedSettings!.usableWidthIn)} in usable width</span>
                    {!draft && <Button variant="outline" size="sm" aria-label={"Tile to fit line " + line.number}
                      onClick={() => changeTiling({})}>Tile to fit</Button>}
                  </>}
                </div>
              </div>
              {option?.fit?.kind === "length" && <p className="text-xs text-destructive">
                Exceeds the maximum panel length after allowances in every allowed orientation.
              </p>}
              {draft && option?.resolved && <TileEditor line={line} draft={draft} change={changeTiling} resolved={option.resolved} sharedOverlapIn={sharedOverlapIn} />}
            </div>;
          })}
        </fieldset>
        <fieldset disabled={mutation.isPending || applying} className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <legend className="text-sm font-semibold">Preview assumptions</legend>
          {fields.map(([key, label]) => <label key={key} className="space-y-1 text-xs">
            <span>{label}</span>
            <Input type="number" disabled={key === "billingIncrementIn" && settings.billingScope === "exact"} min="0" step="any" value={settings[key] ?? ""} placeholder="Unspecified"
              onChange={event => {
                const value = event.target.value;
                setSettings(old => ({ ...old, [key]: value === "" ? null : Number(value) }));
                clearResult();
              }} />
          </label>)}
          <label className="space-y-1 text-xs">
            <span>Round billable footage</span>
            <select className="block h-9 w-full rounded-md border bg-background px-2" value={settings.billingScope ?? ""} onChange={event => {
              setSettings(old => ({ ...old, billingScope: event.target.value === "exact" || event.target.value === "run" || event.target.value === "panel" ? event.target.value : null }));
              clearResult();
            }}>
              <option value="">Unspecified</option><option value="exact">Exact length</option><option value="run">Per compatible run</option><option value="panel">Per panel</option>
            </select>
          </label>
          <label className="col-span-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings.allowRotation ?? false} onChange={event => {
              setSettings(old => ({ ...old, allowRotation: event.target.checked }));
              clearResult();
            }} /> Allow 90° rotation for lines using their default
          </label>
        </fieldset>
        {!validation.success && <p role="alert" className="text-sm text-destructive">Check the preview assumptions. Usable width must be positive and cannot exceed physical width.</p>}
        <div className="flex items-center gap-3">
          <Button disabled={applying || !selected.length || !validation.success || invalidTiles || settings.usableWidthIn == null || mutation.isPending} onClick={() => {
            clearResult();
            const overrides = Object.entries(rotationOverrides).flatMap(([lineId, rotation]) =>
              selected.includes(lineId) ? [{ lineId, rotation }] : []);
            mutation.mutate({ lineIds: selected, assumptions: settings, ...(tilePlans.length ? { tilePlans } : {}),
              ...(overrides.length ? { rotationOverrides: overrides } : {}) });
          }}>Calculate nest</Button>
          {settings.usableWidthIn == null && <span className="text-sm text-muted-foreground">Enter the usable print width.</span>}
        </div>
        {snapshot.result && <>
          <p className="text-sm">{format(snapshot.assumptions.usableWidthIn!)} in usable · labels show line, copy{snapshot.result.placedTiles > 0 ? ", and tile sequence" : ""}.</p>
          <WrapPricePanel preview={snapshot} busy={applying} reason={pricingReason}
            apply={applyPricing && (async changes => {
              setApplying(true);
              try { await applyPricing(changes); setOpen(false); }
              finally { setApplying(false); }
            })} />
          <NestDiagram result={snapshot.result} assumptions={snapshot.assumptions} lines={previewLines} />
        </>}
      </>)}
    </DialogContent>
  </Dialog>;
}
