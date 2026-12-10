import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { apiRequest } from "@/lib/queryClient";
import { wrapAssumptionsSchema, wrapPreviewPath, type WrapAssumptions, type WrapPreview, type WrapPreviewInput } from "@shared/wrapNesting";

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

function NestDiagram({ result, assumptions }: { result: NonNullable<WrapPreview["result"]>; assumptions: WrapAssumptions }) {
  const width = assumptions.usableWidthIn!;
  return <div className="space-y-4">
    <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-3">
      <div><dt>Copies placed</dt><dd className="font-semibold">{result.placedCopies} of {result.requestedCopies}</dd></div>
      <div><dt>Finished artwork</dt><dd className="font-semibold">{format(result.finishedAreaSqFt)} sq ft</dd></div>
      <div><dt>Occupied artwork length</dt><dd className="font-semibold">{footage(result.occupiedIn)} ({format(result.occupiedIn)} in)</dd></div>
      <div><dt>Known production allowances</dt><dd className="font-semibold">{footage(result.knownAllowanceIn)}</dd></div>
      <div><dt>Production footage</dt><dd className="font-semibold">{footage(result.productionIn)}</dd></div>
      <div><dt>Billable footage</dt><dd className="font-semibold">{footage(result.billableIn)}</dd></div>
    </dl>
    <p className="text-sm text-muted-foreground">
      {assumptions.spacingIn == null && "Spacing is unspecified. The drawing uses 0 in. "}
      {assumptions.maxPanelLengthIn == null && "No maximum panel length was supplied. "}
      {result.productionIn == null && "Enter both panel allowances, using 0 if none, to calculate production footage. "}
      {result.billableIn == null && "Billable footage requires the production allowances and a rounding policy. "}
      {result.placedCopies < result.requestedCopies && "Footage covers placed copies only."}
    </p>
    {result.runs.map((run, index) => <section key={run.lineIds[0]} className="space-y-2">
      <h3 className="text-sm font-semibold">Run {index + 1} · {run.film?.label ?? "Film unknown"} · {laminateLabel(run.laminate)}</h3>
      {(!run.film || !run.laminate) && <p className="text-xs text-muted-foreground">This line is on its own run because material compatibility could not be verified.</p>}
      {run.unplaced.length > 0 && <p role="alert" className="text-sm text-destructive">
        Cannot fit {run.unplaced.map(piece => piece.number + "." + piece.copy).join(", ")} within the usable width and panel length in an allowed orientation.
      </p>}
      <div className="flex flex-wrap items-start gap-4">
        {run.panels.map((panel, index) => {
          const lead = assumptions.leadIn ?? 0;
          const height = panel.occupiedIn + panel.knownAllowanceIn;
          const units = Math.min(5, 400 / width, 440 / height);
          return <figure key={index} className="space-y-1">
            <figcaption className="text-xs">Panel {index + 1} · {format(panel.occupiedIn)} in occupied{panel.productionIn != null ? " · " + format(panel.productionIn) + " in production" : ""} · {panel.placements.length} copies</figcaption>
            <svg
              role="img" aria-label={"To-scale layout for panel " + (index + 1) + ", roll direction downward"}
              viewBox={["0", "0", width, height].join(" ")} width={width * units} height={height * units}
              className="max-w-full border bg-muted text-foreground"
            >
              {panel.placements.map(piece => <g key={piece.lineId + ":" + piece.copy}>
                <rect x={piece.x} y={piece.y + lead} width={piece.w} height={piece.h} fill="hsl(var(--primary) / .23)" stroke="currentColor" strokeWidth={0.12} />
                <title>{piece.number}.{piece.copy}{piece.rotated ? " · rotated 90°" : ""}</title>
                {Math.min(piece.w, piece.h) >= 2 && <text textAnchor="middle" dominantBaseline="middle" fontSize={Math.min(2.2, piece.w / 3.7, piece.h / 1.6)}
                  x={piece.x + piece.w / 2} y={piece.y + lead + piece.h / 2} fill="currentColor">{piece.number}.{piece.copy}</text>}
              </g>)}
            </svg>
          </figure>;
        })}
      </div>
    </section>)}
  </div>;
}

export function WrapNestingDialog({ kind, recordId }: Pick<WrapPreviewInput, "kind" | "recordId">) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [settings, setSettings] = useState<WrapAssumptions>({});
  const [snapshot, setSnapshot] = useState<WrapPreview>();
  const mutation = useMutation({
    mutationFn: async (params: Pick<WrapPreviewInput, "lineIds" | "assumptions">) => {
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
  const clearResult = () => setSnapshot(prev => prev ? { ...prev, result: null } : prev);
  return <Dialog open={open} onOpenChange={next => {
    setOpen(next);
    if (next) {
      setSelected([]);
      setSnapshot(undefined);
      mutation.mutate({});
    }
  }}>
    <DialogTrigger asChild><Button variant="outline" size="sm">Recalculate wrap footage</Button></DialogTrigger>
    <DialogContent className="max-h-[90dvh] max-w-4xl overflow-y-auto">
      <DialogHeader>
        <DialogTitle>Recalculate wrap footage</DialogTitle>
        <DialogDescription>{snapshot ? snapshot.label + ". " : ""}Preview from saved line dimensions and quantities. Save any line edits before recalculating. Pricing stays as saved.</DialogDescription>
      </DialogHeader>
      {mutation.isPending && <p role="status" className="text-sm">Calculating…</p>}
      {mutation.isError && <p role="alert" className="text-sm text-destructive">{mutation.error.message}</p>}
      {snapshot && (snapshot.lines.length === 0 ? <p>No saved, sized roll lines are available.</p> : <>
        <fieldset disabled={mutation.isPending} className="space-y-2">
          <legend className="text-sm font-semibold">Lines to nest</legend>
          {snapshot.lines.map(line => <label key={line.id} className="flex items-start gap-2 text-sm">
            <input type="checkbox" className="mt-1" checked={selected.includes(line.id)} onChange={event => {
              setSelected(list => event.target.checked ? [...list, line.id] : list.filter(id => id !== line.id));
              clearResult();
            }} />
            <span>{line.number}. {line.label} · {line.quantity} × {format(line.widthIn)} × {format(line.heightIn)} in
              <span className="block text-xs text-muted-foreground">
                {line.film?.label ?? "Film unknown"} · {laminateLabel(line.laminate)}{line.rotationLocked ? " · Rotation locked" : ""}
              </span>
            </span>
          </label>)}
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
          <Button disabled={!selected.length || !validation.success || settings.usableWidthIn == null || mutation.isPending} onClick={() => {
            clearResult();
            mutation.mutate({ lineIds: selected, assumptions: settings });
          }}>Calculate nest</Button>
          {settings.usableWidthIn == null && <span className="text-sm text-muted-foreground">Enter the usable print width.</span>}
        </div>
        {snapshot.result && <>
          <p className="text-sm">Roll direction ↓ · {format(snapshot.assumptions.usableWidthIn!)} in usable · labels show line and copy.</p>
          <NestDiagram result={snapshot.result} assumptions={snapshot.assumptions} />
        </>}
      </>)}
    </DialogContent>
  </Dialog>;
}
