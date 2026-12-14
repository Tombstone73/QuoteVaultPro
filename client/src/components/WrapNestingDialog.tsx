import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { suggestWrapTilePlan, wrapAssumptionsSchema, wrapLineFit, wrapPieceLabel, wrapPreviewPath, wrapTileGeometry,
  type WrapAssumptions, type WrapLine, type WrapPreview, type WrapPreviewInput, type WrapTilePlan } from "@shared/wrapNesting";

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
  const [inspected, setInspected] = useState<string>();
  const height = panel.occupiedIn + panel.knownAllowanceIn;
  const long = height > width * 3;
  const previewWidth = long ? 360 : Math.min(5 * width, 400, 440 * width / height);

  const diagram = <svg ref={illustration}
    role="img" aria-label={"To-scale layout for panel " + number + ", roll direction downward"}
    viewBox={[0, 0, width, height].join(" ")} width={width} height={height}
    className="block h-auto w-full bg-muted text-foreground">
    {panel.placements.map(piece => {
      const label = wrapPieceLabel(piece);
      const active = inspected === label;
      const fontSize = Math.min(width * 0.055, piece.w / (label.length * 0.62), piece.h * 0.58);
      return <g key={label}>
        <title>{label}{piece.rotated ? " · rotated 90°" : ""}</title>
        <rect x={piece.x} y={piece.y + lead} width={piece.w} height={piece.h}
          fill={active ? "hsl(var(--primary) / .45)" : "hsl(var(--primary) / .23)"}
          stroke={active ? "hsl(var(--primary))" : "currentColor"} strokeWidth={active ? 2 : 0.75} vectorEffect="non-scaling-stroke" />
        {fontSize >= width * 0.038 && <text textAnchor="middle" dominantBaseline="middle" fontSize={fontSize}
          x={piece.x + piece.w / 2} y={piece.y + lead + piece.h / 2} fill="currentColor">{label}</text>}
      </g>;
    })}
  </svg>;

  return <figure className="max-w-full space-y-1" style={{ width: previewWidth }}>
    <figcaption className="text-xs">Panel {number} · {format(panel.occupiedIn)} in occupied{panel.productionIn != null ? " · " + format(panel.productionIn) + " in production" : ""} · {panel.placements.length} {panel.placements.some(piece => piece.tile) ? "printed pieces" : "copies"}</figcaption>
    <details className="text-xs">
      <summary className="cursor-pointer rounded-sm underline">Inspect pieces ({panel.placements.length})</summary>
      <ul className="my-1 max-h-44 space-y-1 overflow-y-auto">
        {panel.placements.map(piece => {
          const label = wrapPieceLabel(piece);
          const name = "Line " + piece.number + ", copy " + piece.copy + (piece.tile ? ", tile " + piece.tile.index + " of " + piece.tile.count : "");
          return <li key={label}>
            <button type="button" aria-pressed={inspected === label} className="w-full rounded-sm px-1 py-1 text-left hover:bg-muted aria-pressed:bg-muted"
              onClick={() => {
                setInspected(label);
                if (viewport.current && illustration.current) {
                  const scale = illustration.current.getBoundingClientRect().height / height;
                  viewport.current.scrollTop = (piece.y + lead) * scale - viewport.current.clientHeight / 5;
                }
              }}>
              <span className="font-medium">{name}</span> · {format(piece.w)} × {format(piece.h)} in
              {piece.rotated && " · rotated 90°"}
            </button>
          </li>;
        })}
      </ul>
    </details>
    {long ? <div ref={viewport} role="region" aria-label={"Scroll panel " + number + " layout"} tabIndex={0}
      className="max-h-[min(55dvh,32rem)] overflow-y-auto overscroll-y-contain border focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
      {diagram}
    </div> : <div className="border">{diagram}</div>}
  </figure>;
}

function NestDiagram({ result, assumptions }: { result: NonNullable<WrapPreview["result"]>; assumptions: WrapAssumptions }) {
  const width = assumptions.usableWidthIn!;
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
      {(["width", "length"] as const).map(reason => {
        const pieces = run.unplaced.filter(piece => piece.reason === reason);
        return pieces.length > 0 && <p key={reason} role="alert" className="text-sm text-destructive">
          {pieces.map(wrapPieceLabel).join(", ")} {reason === "width"
            ? "exceed the usable width. Use Tile to fit on those lines."
            : "exceed the maximum panel length after allowances in every allowed orientation."}
        </p>;
      })}
      <div className="flex flex-wrap items-start gap-4">
        {run.panels.map((panel, index) => <PanelDiagram key={index} panel={panel} number={index + 1}
          width={width} lead={assumptions.leadIn ?? 0} />)}
      </div>
    </section>)}
  </div>;
}

export function WrapNestingDialog({ kind, recordId }: Pick<WrapPreviewInput, "kind" | "recordId">) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [tileDrafts, setTileDrafts] = useState<Record<string, TileDraft>>({});
  const [sharedOverlapIn, setSharedOverlapIn] = useState<number | null>(null);
  const [settings, setSettings] = useState<WrapAssumptions>({});
  const [snapshot, setSnapshot] = useState<WrapPreview>();
  const mutation = useMutation({
    mutationFn: async (params: Pick<WrapPreviewInput, "lineIds" | "assumptions" | "tilePlans">) => {
      const response = await apiRequest("POST", wrapPreviewPath, { kind, recordId, ...params });
      const body: { data: WrapPreview } = await response.json();
      return body.data;
    },
    onSuccess: (data, params) => {
      setSnapshot(previous => params.lineIds && previous ? { ...data, lines: previous.lines.map(line =>
        data.lines.find(updated => updated.id === line.id) ?? line) } : data);
      if (!params.lineIds) {
        setSelected(data.lines.map(line => line.id));
        setSettings(data.assumptions);
      }
    },
  });
  const validation = wrapAssumptionsSchema.safeParse(settings);
  const sizedSettings = validation.success && settings.usableWidthIn != null ? { ...settings, usableWidthIn: settings.usableWidthIn } : null;
  const tilingOptions = (snapshot?.lines ?? []).filter(line => selected.includes(line.id)).map(line => {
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
    setOpen(next);
    if (next) {
      setSelected([]);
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
        <DialogDescription>{snapshot ? snapshot.label + ". " : ""}Preview from saved line dimensions and quantities. Save any line edits before recalculating. Pricing stays as saved.</DialogDescription>
      </DialogHeader>
      {mutation.isPending && <p role="status" className="text-sm">Calculating…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p>}
      {snapshot && (snapshot.lines.length === 0 ? <p>No saved, sized roll lines are available.</p> : <>
        <fieldset disabled={mutation.isPending} className="space-y-2">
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
            return <div key={line.id} className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-1" checked={selected.includes(line.id)} onChange={event => {
                    setSelected(list => event.target.checked ? [...list, line.id] : list.filter(id => id !== line.id));
                    clearResult();
                  }} />
                  <span>{line.number}. {line.label} · {line.quantity} × {format(line.widthIn)} × {format(line.heightIn)} in
                    <span className="block text-xs text-muted-foreground">
                      {line.film?.label ?? "Film unknown"} · {laminateLabel(line.laminate)}{line.rotationLocked ? " · Rotation locked" : ""}
                    </span>
                  </span>
                </label>
                {option?.fit?.kind === "tile" && <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">{format(sizedSettings!.usableWidthIn)} in usable width</span>
                  {!draft && <Button variant="outline" size="sm" aria-label={"Tile to fit line " + line.number}
                    onClick={() => changeTiling({})}>Tile to fit</Button>}
                </div>}
              </div>
              {option?.fit?.kind === "length" && <p className="text-xs text-destructive">
                Exceeds the maximum panel length after allowances in every allowed orientation.
              </p>}
              {draft && option?.resolved && <TileEditor line={line} draft={draft} change={changeTiling} resolved={option.resolved} sharedOverlapIn={sharedOverlapIn} />}
            </div>;
          })}
        </fieldset>
        <fieldset disabled={mutation.isPending} className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          <legend className="text-sm font-semibold">Preview assumptions</legend>
          {fields.map(([key, label]) => <label key={key} className="space-y-1 text-xs">
            <span>{label}</span>
            <Input type="number" min="0" step="any" value={settings[key] ?? ""} placeholder="Unspecified"
              onChange={event => {
                const value = event.target.value;
                setSettings(old => ({ ...old, [key]: value === "" ? null : Number(value) }));
                clearResult();
              }} />
          </label>)}
          <label className="space-y-1 text-xs">
            <span>Round billable footage</span>
            <select className="block h-9 w-full rounded-md border bg-background px-2" value={settings.billingScope ?? ""} onChange={event => {
              setSettings(old => ({ ...old, billingScope: event.target.value === "run" || event.target.value === "panel" ? event.target.value : null }));
              clearResult();
            }}>
              <option value="">Unspecified</option><option value="run">Per compatible run</option><option value="panel">Per panel</option>
            </select>
          </label>
          <label className="col-span-2 flex items-center gap-2 text-sm">
            <input type="checkbox" checked={settings.allowRotation ?? false} onChange={event => {
              setSettings(old => ({ ...old, allowRotation: event.target.checked }));
              clearResult();
            }} /> Allow 90° rotation on unlocked lines
          </label>
        </fieldset>
        {!validation.success && <p role="alert" className="text-sm text-destructive">Check the preview assumptions. Usable width must be positive and cannot exceed physical width.</p>}
        <div className="flex items-center gap-3">
          <Button disabled={!selected.length || !validation.success || invalidTiles || settings.usableWidthIn == null || mutation.isPending} onClick={() => {
            clearResult();
            mutation.mutate({ lineIds: selected, assumptions: settings, ...(tilePlans.length ? { tilePlans } : {}) });
          }}>Calculate nest</Button>
          {settings.usableWidthIn == null && <span className="text-sm text-muted-foreground">Enter the usable print width.</span>}
        </div>
        {snapshot.result && <>
          <p className="text-sm">Roll direction ↓ · {format(snapshot.assumptions.usableWidthIn!)} in usable · labels show line, copy{snapshot.result.placedTiles > 0 ? ", and tile sequence" : ""}.</p>
          <NestDiagram result={snapshot.result} assumptions={snapshot.assumptions} />
        </>}
      </>)}
    </DialogContent>
  </Dialog>;
}
