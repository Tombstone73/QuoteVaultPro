import { useRef, useState } from "react";
import type { WrapPreview } from "@shared/wrapNesting";
import { allocateWrapRun } from "@shared/wrapPriceAllocation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type WrapChange = { id: string; expectedUpdatedAt: string; currentCents: number; totalCents: number };
type Props = {
  preview: WrapPreview;
  apply?: (lines: WrapChange[]) => Promise<void>;
  busy: boolean;
  reason?: string;
};

const money = (cents: number) => (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
const number = (value: number) => Number(value.toFixed(3)).toLocaleString("en-US");
const parseMoney = (value: string) => /^\d+(\.\d{0,2})?$/.test(value) ? Math.round(Number(value) * 100) : NaN;

export function WrapPricePanel({ preview, apply, busy, reason }: Props) {
  const [rates, setRates] = useState<Record<string, string>>({});
  const [extras, setExtras] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const pending = useRef(false);
  const { result, prices, lines, assumptions } = preview;
  const width = assumptions.physicalWidthIn;
  if (!result || result.placedCopies !== result.requestedCopies || !result.billableIn) return null;
  if (!width) return <p>Enter the physical roll width to calculate material pricing.</p>;
  const changes: WrapChange[] = [];
  let valid = true;
  let oldTotal = 0;
  let newTotal = 0;
  let adjusted = false;
  const groups = result.runs.map((run, index) => {
    const key = run.lineIds[0];
    const first = prices?.[key]?.rateCents;
    const common = first && run.lineIds.every(id => prices?.[id]?.rateCents === first);
    const value = rates[key] ?? (common ? (first / 100).toFixed(2) : "");
    const rate = parseMoney(value);
    const calculation = allocateWrapRun(run, lines, width, rate);
    if (!calculation) valid = false;
    return <div key={key} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong>Run {index + 1} · {run.film?.label ?? "Film unknown"}</strong>
        <label className="flex items-center gap-2">Sell $ / sq ft
          <Input type="number" min="0.01" step="0.01" className="h-8 w-28" value={value}
            placeholder="Enter rate" onChange={e => setRates({ ...rates, [key]: e.target.value })} />
        </label>
      </div>
      {!calculation ? <p>Enter a positive selling rate for this run in dollars and cents.</p> : <>
        <div className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-2">
          <span>Used {number(run.productionIn! / 12)} LF × {width}″ · {number(calculation.used)} sq ft</span>
          <span>Waste {number(Math.max(0, calculation.used - calculation.area))} sq ft · {number(100 * calculation.area / calculation.used)}% used</span>
          <span>Billed {number(run.billableIn! / 12)} LF · {number(calculation.billed)} sq ft × {money(rate)} = {money(calculation.cents)}</span>
          <span>Effective base ${(calculation.cents / 100 / calculation.area).toFixed(4)} / finished sq ft</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
            <thead><tr className="text-muted-foreground">{["Line", "Sq ft", "Share", "Base", "Options", "Current", "New", "Change"].map(h =>
              <th className="px-2 py-1 font-medium" key={h}>{h}</th>)}</tr></thead>
            <tbody>{calculation.shares.map(row => {
              const source = prices?.[row.id];
              const current = source?.currentCents;
              const options = source?.optionsCents ?? parseMoney(extras[row.id] ?? "");
              const total = row.baseCents + options;
              const ok = Number.isSafeInteger(total) && total > 0 && total <= 2147483647;
              if (source?.adjusted) adjusted = true;
              if (current == null || !ok) valid = false;
              else {
                oldTotal += current;
                newTotal += total;
                if (source?.version) changes.push({ id: row.id, expectedUpdatedAt: source.version, currentCents: current, totalCents: total });
              }
              return <tr key={row.id} className="border-t [&>td]:px-2 [&>td]:py-2">
                <td>{row.number}</td><td>{number(row.area)}</td><td>{(100 * row.area / calculation.area).toFixed(2)}%</td>
                <td>{money(row.baseCents)}</td>
                <td>{source?.optionsCents != null ? money(options) :
                  <Input type="number" aria-label={"Line " + row.number + " option total in dollars"} className="ml-auto h-7 w-24"
                    min="0" step="0.01" placeholder="Enter $" value={extras[row.id] ?? ""}
                    onChange={e => setExtras({ ...extras, [row.id]: e.target.value })} />}</td>
                <td>{current == null ? "—" : money(current)}</td><td className="font-semibold">{ok ? money(total) : "—"}</td>
                <td>{ok && current != null ? money(total - current) : "—"}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </>}
    </div>;
  });
  const count = result.runs.reduce((n, run) => n + run.lineIds.length, 0);
  const ready = valid && changes.length === count && changes.some(line => line.currentCents !== line.totalCents);
  return <fieldset disabled={busy} className="min-w-0 space-y-3 rounded-md border bg-muted/20 p-3 text-sm">
    <legend className="px-1 font-semibold">Material usage &amp; pricing</legend>
    {groups}
    {valid ? <p className="border-t pt-2 text-right tabular-nums">Selected lines before tax · {money(oldTotal)} → <strong>{money(newTotal)}</strong> ({money(newTotal - oldTotal)})</p>
      : <p role="status">Check the rate and line amounts. For missing option totals, enter the full line’s finishing charges or 0 for none.</p>}
    {adjusted && <p className="font-medium text-amber-600 dark:text-amber-400">Check the new totals. They replace existing overrides or customer adjustments on changed lines.</p>}
    {apply && <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-xs text-muted-foreground">Saves selected line totals as price overrides, including options.</span>
      <Button type="button" disabled={!ready || busy || !!error} onClick={async () => {
        if (pending.current || !ready) return;
        pending.current = true;
        try { await apply(changes); }
        catch (e) { setError((e instanceof Error ? e.message : "Unable to confirm prices.") + " Check the order and calculate again."); }
        finally { pending.current = false; }
      }}>{busy ? "Applying…" : "Apply recalculated pricing"}</Button>
    </div>}
    {apply && valid && changes.length !== count && <p>Refresh the order to load saved line versions.</p>}
    {reason && <p className="text-xs text-muted-foreground">{reason}</p>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </fieldset>;
}
