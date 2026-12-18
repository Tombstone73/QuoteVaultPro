import { useEffect, useMemo, useRef, useState } from "react";
import { Scale, ScanLine, X } from "lucide-react";
import { reprice } from "@shared/cartonStudio/baseline";
import {
  structural,
  strategies,
  type Optimization,
  type Design,
  type Snapshot,
  type Page,
} from "@shared/cartonStudio/shared";
import { estimate, timing } from "@shared/cartonStudio/optimizer/score";
import type { Comparison } from "@shared/cartonStudio/optimizer/plan";
import "./optimization.css";

type Output = { result?: Comparison; message?: string; ms?: number };
const defaults: Optimization = { strategy: "Balanced", deep: false };
export function useNesting(
  design: Design,
  grid: Snapshot | undefined,
  recalculate: boolean,
  revision: string,
) {
  const [manual, rerun] = useState({ serial: 0, revision: "" });
  const active = recalculate || manual.revision === revision;
  // Metadata and price changes never discard an explicit layout choice.
  const key =
    grid && active
      ? JSON.stringify([
          structural(design),
          Math.ceil(design.quantity / design.pieces),
          revision,
          manual.serial,
        ])
      : "";
  const job = useMemo(
    () => (key ? { design, settings: design.optimization ?? defaults } : null),
    [key],
  );
  const [finished, setFinished] = useState<Output & { job: typeof job }>();
  const [choice, choose] = useState<"baseline" | "best">("best");
  const cancel = useRef(() => {});
  useEffect(() => {
    if (!job) return;
    let worker: Worker | undefined;
    let stopped = false;
    let deadline: number;
    function stop() {
      stopped = true;
      worker?.terminate();
      clearTimeout(deadline);
      clearTimeout(start);
    }
    function done(output: Output) {
      if (stopped) return;
      stop();
      choose("best");
      setFinished({ ...output, job });
    }
    const start = window.setTimeout(
      () => {
        try {
          worker = new Worker(new URL("./nesting.worker.ts", import.meta.url), {
            type: "module",
          });
          worker.onmessage = (e) => done(e.data);
          worker.onerror = (e) => {
            e.preventDefault();
            done({ message: "Search unavailable" });
          };
          worker.postMessage({ design: job!.design, settings: job!.settings });
          deadline = window.setTimeout(
            () => done({ message: "Search time limit reached" }),
            job!.settings.deep ? 6000 : 2500,
          );
        } catch {
          done({ message: "Worker unavailable" });
        }
      },
      job.settings.deep ? 0 : 170,
    );
    cancel.current = () => done({ message: "Search canceled" });
    return stop;
  }, [job]);
  const output = job && finished?.job === job ? finished : undefined;
  const result = useMemo(() => {
    const original = output?.result;
    if (!original) return;
    const { optimization: _ignored, ...plain } = design;
    return {
      ...original,
      baseline: reprice(original.baseline, plain),
      best: reprice(original.best, {
        ...plain,
        optimization: original.best.design.optimization,
      }),
    };
  }, [output, design]);
  const snapshot = result?.[choice] ?? grid;
  return {
    snapshot,
    working: !!job && !output,
    cancel: () => cancel.current(),
    result,
    choice,
    choose,
    ms: output?.ms,
    message: output?.message,
    retry: () => rerun((n) => ({ serial: n.serial + 1, revision })),
  };
}
function Mini({ page }: { page: Page }) {
  const paths = { Cut: "", Crease: "" };
  for (const [op, x, y, u, v] of page.lines)
    paths[op] += "M" + x + " " + y + "L" + u + " " + v;
  for (const [op, x, y, ...rest] of page.cubics ?? [])
    paths[op] += "M" + x + " " + y + "C" + rest.join(" ");
  return (
    <svg
      viewBox={"0 0 " + page.width + " " + page.height}
      aria-label="Sheet layout"
      role="img"
    >
      <g transform={"translate(0 " + page.height + ") scale(1 -1)"} fill="none">
        <path
          d={paths.Cut}
          stroke="var(--cs-accent)"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d={paths.Crease}
          stroke="var(--cs-orange)"
          vectorEffect="non-scaling-stroke"
        />
      </g>
    </svg>
  );
}
function values(s: Snapshot) {
  const v = estimate(s);
  return {
    "Yield / sheet": v.units.toFixed(2),
    "Complete cartons": v.sets,
    "Surplus parts": v.surplus,
    Sheets: v.sheets,
    "Net utilization": v.utilization.toFixed(1) + "%",
    "Board cost": "$" + v.total.toFixed(2),
    Cut: (v.cut / 12).toFixed(2) + " ft",
    Crease: (v.crease / 12).toFixed(2) + " ft",
    "Estimated lifts": v.lifts,
    "Estimated run": (v.seconds / 60).toFixed(2) + " min",
    "Edge strips": (v.remnant / 144).toFixed(2) + " ft²",
  };
}
type Nest = ReturnType<typeof useNesting>;
function Compare({ nest, close }: { nest: Nest; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const result = nest.result!;
  return (
    <dialog ref={ref} className="nest-dialog" onCancel={close}>
      <header>
        <h2>Compare sheet layouts</h2>
        <button aria-label="Close comparison" onClick={close}>
          <X size={16} />
        </button>
      </header>
      <div className="nest-pair">
        {(["baseline", "best"] as const).map((k) => {
          const s = result[k];
          return (
            <section key={k}>
              <h3>
                {k === "best"
                  ? s.design.optimization?.strategy
                  : "Original grid"}{" "}
                · {s.plan?.type ?? "Single part"}
              </h3>
              <div className="nest-mini">
                {s.sheet ? <Mini page={s.sheet} /> : "No fit"}
                {s.lidSheet && <Mini page={s.lidSheet} />}
              </div>
              <dl>
                {Object.entries(values(s)).map(([name, value]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
              </dl>
              <button
                disabled={!s.sheet}
                aria-pressed={nest.choice === k}
                onClick={() => {
                  nest.choose(k);
                  close();
                }}
              >
                {k === "best" ? "Use recommendation" : "Use original grid"}
              </button>
            </section>
          );
        })}
      </div>
      <p>
        {result.checked} candidates checked in {nest.ms?.toFixed(0)} ms.
        Distances and cost cover the whole order. Separate sheets use the
        combined production rate.
      </p>
      <p>
        Estimates use {timing.cut} in/s cut, {timing.crease} in/s crease,{" "}
        {timing.lift} s per path and {timing.sheet} s per sheet. Actual machine
        times vary.
      </p>
    </dialog>
  );
}
export function NestBar({
  nest,
  design,
  edit,
}: {
  nest: Nest;
  design: Design;
  edit: (d: Design) => void;
}) {
  const [open, setOpen] = useState(false);
  const options = design.optimization ?? defaults;
  const run = (settings: Optimization) => {
    edit({ ...design, optimization: settings });
    nest.retry();
  };
  const r = nest.result;
  const text = useMemo(() => {
    if (nest.message)
      return (
        nest.message +
        (nest.snapshot?.design.optimization
          ? " · saved layout retained"
          : " · using grid")
      );
    if (nest.working) return "Checking layouts…";
    if (!r) return design.optimization ? "Saved layout" : "Saved grid";
    if (nest.choice === "baseline") return "Original grid selected";
    if (r.note) return r.note;
    if (!r.best.sheet) return "No layout";
    const a = estimate(r.baseline),
      b = estimate(r.best);
    if (!a.sheets) return "New fit";
    if (r.best.engineVersion === r.baseline.engineVersion)
      return "Grid retained · no better layout found";
    const delta = a.sheets - b.sheets;
    if (delta)
      return (
        (delta > 0 ? delta + " fewer" : "+" + -delta) +
        (Math.abs(delta) === 1 ? " sheet · " : " sheets · ") +
        (delta > 0 ? "save " : "extra ") +
        "$" +
        Math.abs(a.total - b.total).toFixed(2)
      );
    if (b.units > a.units)
      return "+" + (b.units - a.units).toFixed(2) + " per sheet";
    if (b.remnant > a.remnant && options.strategy === "Preserve remnant")
      return "+" + ((b.remnant - a.remnant) / 144).toFixed(2) + " ft² remnant";
    if (b.surplus < a.surplus)
      return a.surplus - b.surplus + " fewer surplus parts";
    return (a.seconds - b.seconds).toFixed(1) + " s saved";
  }, [
    r,
    nest.message,
    nest.snapshot,
    nest.working,
    nest.choice,
    options.strategy,
    design.optimization,
  ]);
  return (
    <div className="nest-bar">
      <select
        aria-label="Nesting strategy"
        value={options.strategy}
        onChange={(e) =>
          run({
            strategy: e.target.value as Optimization["strategy"],
            deep: false,
          })
        }
      >
        {strategies.map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      {nest.working ? (
        <button onClick={nest.cancel}>Cancel search</button>
      ) : (
        <button onClick={() => run({ ...options, deep: true })}>
          <ScanLine size={15} />
          Optimize
        </button>
      )}
      {r && (
        <button onClick={() => setOpen(true)}>
          <Scale size={15} />
          Compare
        </button>
      )}
      <span role="status">{text}</span>
      {open && r && <Compare nest={nest} close={() => setOpen(false)} />}
    </div>
  );
}
