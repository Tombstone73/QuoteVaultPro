import { useEffect, useState, useRef, type MutableRefObject } from "react";
import { PackageSearch, Import } from "lucide-react";
import {
  display,
  type Design,
  type Unit,
  type User,
  type Settings,
  type Material,
  type Style,
} from "@shared/cartonStudio/shared";
import {
  codes,
  heading,
  toInches,
  trialSeconds,
  requestSchema,
  type Request,
} from "@shared/cartonStudio/finder/inputs";
import type { Plans } from "@shared/cartonStudio/finder/compare";
import {
  packedProduct,
  packingNames,
  type PackingMode,
} from "@shared/cartonStudio/packing";
import { PlanComparison } from "./PlanComparison";
import { type PackInfo } from "@shared/cartonStudio/shipping";
import { closures, modes, titan } from "@shared/cartonStudio/policy";
import { ProductFields, useProduct, type Source } from "./ProductFields";
import { PackageArt } from "../PackageArt";
import { ImportLine, type Line } from "./ImportLine";
import { Recommendations } from "./Recommendations";
import "./finder.css";

type Fields = Record<string, string>;
export type FinderMemory = {
  source: Source;
  line?: Line;
  mode: NonNullable<Request["mode"]>;
  corners: boolean;
  enclosed: boolean;
  closures: NonNullable<Request["closures"]>;
  boardId: string;
  unit: Unit;
  values: Fields;
  allowed: Style[];
  orientation: Request["orientation"];
  stacks: number;
  packing: PackingMode;
  confirmed: boolean;
  compare: boolean;
  result?: Plans;
  elapsed: number;
  fingerprint: string;
};
type Props = {
  cache: MutableRefObject<FinderMemory | null>;
  boards: Material[];
  user: User;
  orderId: string | null;
  settings: Settings;
  readOnly: boolean;
  open: (d: Design, unit: Unit, info: PackInfo) => void;
};
const distances = [
  "length",
  "width",
  "thickness",
  "measured",
  "clearX",
  "clearY",
  "clearZ",
  "sheetWidth",
  "sheetHeight",
  "maxHeight",
  "maxLength",
  "maxWidth",
  "maxCartonHeight",
  "customLength",
  "customWidth",
  "packedThickness",
  "extraHeight",
];
const shown = (n: number, unit: Unit) => String(display(n, unit));
function stock(board: Material, unit: Unit) {
  return {
    ...Object.fromEntries(
      codes.map((s) => [
        "seconds" + s,
        String(board.assembly?.[s] ?? trialSeconds[s]),
      ]),
    ),
    sheetWidth: shown(board.sheetWidth, unit),
    sheetHeight: shown(board.sheetHeight, unit),
    sheetPrice: String(board.cost),
    sheetWeight: board.weight == null ? "" : String(board.weight),
  };
}
const flat = { packing: "flat" as const, confirmed: false, compare: false };
const emptyStack = {
  prepCost: "",
  measured: "",
  sample: "",
  customLength: "",
  customWidth: "",
  packedThickness: "",
  extraHeight: "",
};
function initial(
  board: Material,
  unit: Unit,
  fingerprint: string,
  settings: Settings,
): FinderMemory {
  const extra = shown(0.25, unit);
  return {
    ...flat,
    source: {},
    mode: (settings.shipping ?? titan).mode,
    corners: false,
    enclosed: false,
    closures: [...closures],
    boardId: board.id,
    unit,
    orientation: "Either",
    stacks: 1,
    allowed: codes,
    elapsed: 0,
    fingerprint,
    values: {
      ...stock(board, unit),
      clearX: extra,
      clearY: extra,
      clearZ: extra,
      preferredWeight: String((settings.shipping ?? titan).preferred),
    },
  };
}
export default function Finder(props: Props) {
  const first =
    props.boards.find((m) => m.name === "Kemi/Milk White B-flute") ??
    props.boards[0];
  if (!first)
    return (
      <p className="ui-centered">
        Activate a material profile before searching.
      </p>
    );
  const fingerprint = JSON.stringify([props.settings, props.boards]);
  return (
    <Search
      key={fingerprint}
      {...props}
      first={first}
      fingerprint={fingerprint}
    />
  );
}
function Search({
  cache,
  boards,
  first,
  fingerprint,
  settings,
  user,
  orderId,
  readOnly,
  open,
}: Props & { first: Material; fingerprint: string }) {
  const [form, setForm] = useState(() =>
    cache.current?.fingerprint === fingerprint
      ? cache.current
      : initial(first, settings.unit, fingerprint, settings),
  );
  const {
    boardId,
    unit,
    values,
    allowed,
    stacks,
    orientation,
    result,
    elapsed,
  } = form;
  const board = boards.find((m) => m.id === boardId)!;
  const [error, setError] = useState(""),
    [status, setStatus] = useState("");
  const [importing, setImporting] = useState(false);
  const product = useProduct(user, form);
  const { line, packing, confirmed } = form;
  const [showFlat, setShowFlat] = useState(false);
  const custom = packing === "custom";
  const configured = packing !== "flat";
  const configuration = (v: Record<string, number | undefined>) =>
    packing === "flat"
      ? undefined
      : {
          mode: packing,
          confirmed,
          ...(custom
            ? { customLength: v.customLength, customWidth: v.customWidth }
            : {}),
          packedThickness: v.packedThickness,
          extraHeight: v.extraHeight,
        };
  const numeric = (key: string) =>
    values[key] ? Number(values[key]) : undefined;
  const preview = packedProduct({
    length: +values.length,
    width: +values.width,
    thickness:
      numeric("thickness") ??
      (product.thickness ? display(product.thickness, unit) : undefined),
    measured: numeric("measured"),
    sample: numeric("sample"),
    configuration: configuration({
      customLength: numeric("customLength"),
      customWidth: numeric("customWidth"),
      packedThickness: numeric("packedThickness"),
      extraHeight: numeric("extraHeight"),
    }),
  });
  const formatSpan = (value?: number) =>
    value && value > 0 ? Number(value.toFixed(5)) : "—";
  const each = numeric("pieceWeight") ?? product.derived;
  const payload =
    each && values.pack && values.quantity
      ? each * Math.min(+values.pack, +values.quantity)
      : 0;
  const task = useRef<Worker | null>(null),
    timer = useRef<number>(),
    panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    cache.current = form;
  }, [cache, form]);
  function stop() {
    window.clearTimeout(timer.current);
    task.current?.terminate();
    task.current = null;
  }
  useEffect(() => stop, []);
  function change(patch: Partial<FinderMemory>, fields: Fields = {}) {
    stop();
    setStatus("");
    setError("");
    setShowFlat(false);
    const next = { ...values, ...fields };
    if (next.pieceWeight === "") delete next.pieceWeight;
    if (next.thickness === "") delete next.thickness;
    setForm({
      ...form,
      ...patch,
      values: next,
      result: undefined,
    });
  }
  function selectBoard(m: Material) {
    change({ boardId: m.id }, stock(m, unit));
  }
  function convert(to: Unit) {
    if (to === unit) return;
    change(
      { unit: to },
      Object.fromEntries(
        distances
          .filter((k) => values[k])
          .map((k) => [
            k,
            String(
              Number(
                (unit === "in"
                  ? +values[k] * 25.4
                  : +values[k] / 25.4
                ).toPrecision(15),
              ),
            ),
          ]),
      ),
    );
  }
  function apply(l: Line) {
    setImporting(false);

    change(
      {
        ...flat,
        line: l,
        source: l.materialId ? { key: { id: l.materialId } } : {},
      },
      {
        ...emptyStack,
        length: l.width ? shown(l.width, unit) : "",
        width: l.height ? shown(l.height, unit) : "",
        quantity: String(l.quantity),
        pack: "",
        thickness: "",
        pieceWeight: "",
      },
    );
  }
  function search() {
    if (task.current) return;
    const raw: Record<string, number | undefined> = {};
    const seconds: Record<string, number | undefined> = {};
    for (const [k, s] of Object.entries(values)) {
      if (s == null) continue;
      const n = s === "" ? undefined : Number(s);
      if (k.startsWith("seconds")) {
        if (n != null) seconds[k.slice(7)] = n;
      } else
        raw[k] = n != null && distances.includes(k) ? toInches(n, unit) : n;
    }
    if (product.pending) return;
    if (product.invalid) {
      setError("Check product weight, sample count or full sheet dimensions.");
      return;
    }
    if (raw.thickness == null && product.thickness)
      raw.thickness = product.thickness;
    if (raw.pieceWeight == null) raw.pieceWeight = product.derived;
    if (!values.sheetPrice) raw.sheetPrice = 0;
    const config = configuration(raw);
    for (const k of [
      "customLength",
      "customWidth",
      "packedThickness",
      "extraHeight",
    ])
      delete raw[k];
    const parsed = requestSchema.safeParse({
      ...raw,
      configuration: config,
      mode: form.mode,
      corners: form.corners,
      enclosed: form.enclosed,
      closures: form.closures,
      board,
      settings,
      stacks,
      orientation,
      allowed,
      seconds,
    });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      setError(
        [issue.path.join(" ").replace(/([A-Z])/g, " $1"), issue.message]
          .filter(Boolean)
          .join(" · "),
      );
      return;
    }
    function fail(message: string) {
      stop();
      setStatus("");
      setError(message);
    }
    setError("");
    setShowFlat(false);
    setStatus("Screening pack sizes and sheet fit…");
    setForm({ ...form, result: undefined });
    try {
      const worker = new Worker(
        new URL("./finder.worker.ts", import.meta.url),
        { type: "module" },
      );
      task.current = worker;
      timer.current = window.setTimeout(
        () =>
          fail(
            "Search time limit reached. Narrow the styles or specify a pack size.",
          ),
        30000,
      );
      worker.onerror = () => {
        if (task.current === worker)
          fail("Search unavailable. Reload and try again.");
      };
      worker.onmessage = ({ data }) => {
        if (task.current !== worker) return;
        if (data.status) {
          setStatus(data.status);
          return;
        }
        if (data.error) {
          fail(data.error);
          return;
        }
        stop();
        setStatus("");
        setForm({ ...form, result: data.result, elapsed: data.elapsed });
        panel.current?.scrollTo(0, 0);
        panel.current?.scrollIntoView({ block: "nearest" });
      };
      worker.postMessage({ input: parsed.data, compare: form.compare });
    } catch {
      fail("Could not start the local search worker.");
    }
  }
  const field = (
    key: string,
    title: string,
    placeholder = "",
    locked = false,
  ) => (
    <label>
      {title}
      <input
        type="number"
        step="any"
        readOnly={locked}
        placeholder={placeholder}
        value={
          values[key] ??
          (key === "thickness"
            ? product.label
            : key === "pieceWeight" && product.derived
              ? String(+product.derived.toPrecision(10))
              : "")
        }
        onChange={(e) => {
          const fields: Fields = { [key]: e.target.value };
          if (
            (key === "sheetWidth" || key === "sheetHeight") &&
            !board.inventoryId
          )
            fields.sheetPrice = "";
          const affectsJob = [
            "length",
            "width",
            "quantity",
            "thickness",
            "customLength",
            "customWidth",
          ].includes(key);
          change(
            affectsJob ? { confirmed: false, compare: false } : {},
            fields,
          );
        }}
      />
    </label>
  );
  return (
    <div className="bf-root ui-surface">
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <div className="bf-fields">
          <header>
            <h2>Find a Box</h2>
            <button
              type="button"
              className="ui-btn"
              onClick={() => setImporting(true)}
            >
              <Import />
              Import order line
            </button>
          </header>
          {line && (
            <div className="bf-imported">
              Imported {line.description}{" "}
              {line.materialName && " · " + line.materialName}
            </div>
          )}
          <header>
            <h3>Finished product</h3>
            <div className="ui-segment">
              {(["in", "mm"] as const).map((u) => (
                <button
                  key={u}
                  type="button"
                  aria-pressed={unit === u}
                  onClick={() => convert(u)}
                >
                  {u}
                </button>
              ))}
            </div>
          </header>
          <div className="bf-pair">
            {field("length", "Length (" + unit + ")", "Required")}
            {field("width", "Width (" + unit + ")", "Required")}
            {field("thickness", "Thickness (" + unit + ")", "Or measure below")}
            {field("quantity", "Total pieces", "Required")}
            {field("pack", "Pieces per carton", "Automatic")}
            {field("pieceWeight", "Weight / piece (lb)", "Optional")}
          </div>
          <ProductFields
            form={form}
            state={product}
            select={(source, reset) =>
              change(
                { source, ...(reset ? { ...flat, line: undefined } : {}) },
                reset ? { ...emptyStack, pieceWeight: "", thickness: "" } : {},
              )
            }
          />
          <label>
            Packing configuration
            <select
              aria-label="Packing configuration"
              value={packing}
              onChange={(e) =>
                change(
                  { ...flat, packing: e.target.value as PackingMode },
                  emptyStack,
                )
              }
            >
              {Object.entries(packingNames).map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {configured && (
            <>
              {custom && (
                <div className="bf-pair">
                  {field(
                    "customLength",
                    "Packed length (" + unit + ")",
                    "Required",
                  )}
                  {field(
                    "customWidth",
                    "Packed width (" + unit + ")",
                    "Required",
                  )}
                </div>
              )}
              <div className="bf-pair">
                {field(
                  "packedThickness",
                  "Packed thickness (" + unit + ")",
                  custom ? "Or measure below" : "Automatic",
                )}
                {field("extraHeight", "Bulge / stack (" + unit + ")", "0")}
              </div>
              <small>
                Bulge adds height once per stack. Leave it blank if already
                measured. Add horizontal bulge using custom dimensions or
                clearance.
              </small>
              <div className="fit-checks">
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) =>
                      change({ confirmed: e.target.checked, compare: false })
                    }
                  />
                  {custom
                    ? "Customer permits this packing configuration, including any folds, for this job."
                    : "Customer permits this fold for this job."}
                </label>
                {confirmed && (
                  <label>
                    <input
                      type="checkbox"
                      checked={form.compare}
                      onChange={(e) => change({ compare: e.target.checked })}
                    />
                    Compare with ship flat
                  </label>
                )}
              </div>
            </>
          )}
          <h3>{configured ? "Measured packed stack" : "Measured stack"}</h3>
          <div className="bf-pair">
            {field("measured", "Stack height (" + unit + ")", "Optional")}
            {field("sample", "Sample pieces", "Optional")}
          </div>
          <small>
            Measured height per piece overrides product thickness. Enter a pack
            size to lock it.
          </small>
          {configured && (
            <div className="fit-material">
              <strong>
                Packed · {formatSpan(preview.length)} ×{" "}
                {formatSpan(preview.width)} {unit}
              </strong>
              {preview.theoretical != null && (
                <span>
                  Theoretical · {formatSpan(preview.theoretical)} {unit}/pc
                </span>
              )}
              <span>
                Effective · {formatSpan(preview.thickness)} {unit}/pc{" "}
                {values.measured && values.sample
                  ? "· measured"
                  : values.packedThickness
                    ? "· override"
                    : ""}
              </span>
              <span>
                Finished weight ·{" "}
                {each ? each.toFixed(5) + " lb/pc" : "unknown"}
              </span>
            </div>
          )}
          {payload > 0 && (
            <small
              className={
                payload > +(values.maxWeight || values.preferredWeight)
                  ? "bf-alert"
                  : ""
              }
            >
              Fixed pack · {payload.toFixed(2)} lb before packaging
              {values.maxWeight && payload > +values.maxWeight
                ? " · exceeds packed limit"
                : ""}
            </small>
          )}
          <h3>Corrugated stock</h3>
          <label>
            Board profile
            <select
              value={boardId}
              onChange={(e) =>
                selectBoard(boards.find((m) => m.id === e.target.value)!)
              }
            >
              {boards.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          </label>
          <small>
            Board caliper {shown(board.caliper, unit)} {unit} · Flute along{" "}
            {board.orientation}
          </small>
          <div className="bf-pair">
            {field("sheetWidth", "Sheet X (" + unit + ")")}
            {field("sheetHeight", "Sheet Y (" + unit + ")")}
          </div>
          <label>
            Fulfillment
            <select
              value={form.mode}
              onChange={(e) =>
                change({ mode: e.target.value as FinderMemory["mode"] })
              }
            >
              {modes.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          </label>
          <details>
            <summary>Clearance &amp; packing limits</summary>
            <small>Preferences · ranking only</small>
            <div className="bf-pair">
              {field("preferredWeight", "Preferred lb")}
              {field("preferredPack", "Preferred pieces")}
            </div>
            <small>
              Required · total inside clearance per axis ({unit}). Only reduce
              after confirming protection.
            </small>
            <div className="bf-triple">
              {field("clearX", "Length extra")}
              {field("clearY", "Width extra")}
              {field("clearZ", "Height extra")}
            </div>
            <div className="bf-pair">
              {field("maxHeight", "Stack limit (" + unit + ")", "Unlimited")}
              {field("maxWeight", "Packed limit (lb)", "Unlimited")}
              <label>
                Max stacks
                <select
                  value={stacks}
                  onChange={(e) => change({ stacks: +e.target.value })}
                >
                  {[1, 2, 3, 4].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
              <label>
                Product orientation
                <select
                  value={orientation}
                  onChange={(e) =>
                    change({
                      orientation: e.target.value as Request["orientation"],
                    })
                  }
                >
                  {["Either", "As entered", "Quarter turn"].map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              </label>
            </div>
            <small>
              Required · estimated outside limits ({unit}), in carton axis
              order. Verify on a folded sample.
            </small>
            <div className="bf-triple">
              {field("maxLength", "Max length")}
              {field("maxWidth", "Max width")}
              {field("maxCartonHeight", "Max height")}
            </div>
            <div className="fit-checks">
              <label>
                <input
                  type="checkbox"
                  checked={form.corners}
                  onChange={(e) => change({ corners: e.target.checked })}
                />
                Reinforced corners required
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={form.enclosed}
                  onChange={(e) => change({ enclosed: e.target.checked })}
                />
                Enclosed sides required
              </label>
              <small>Permitted primary closures</small>
              {closures.map((c) => (
                <label key={c}>
                  <input
                    type="checkbox"
                    checked={form.closures.includes(c)}
                    onChange={(e) =>
                      change({
                        closures: e.target.checked
                          ? [...form.closures, c]
                          : form.closures.filter((x) => x !== c),
                      })
                    }
                  />
                  {c}
                </label>
              ))}
            </div>
          </details>
          <details>
            <summary>Costs &amp; packed weight</summary>
            <small>
              Enter hourly rates and supplies per carton. Use 0 for none. Blank
              values stay unknown.
            </small>
            <div className="bf-pair">
              {field(
                "sheetPrice",
                "Price / sheet ($)",
                "",
                !!board.inventoryId,
              )}
              {field(
                "sheetWeight",
                "Profile sheet (lb)",
                "Unknown",
                board.weight != null,
              )}
              {field("labor", "Assembly ($/hr)")}
              {field("machine", "Machine ($/hr)")}
              {field("supplies", "Supplies ($)")}
              {configured &&
                field("prepCost", "Score / prep ($/pc)", "0 if none")}
              {field("extraWeight", "Supplies (lb)")}
            </div>
            <small>
              Weight refers to the full {shown(board.sheetWidth, unit)} ×{" "}
              {shown(board.sheetHeight, unit)} {unit} profile sheet.{" "}
              {board.inventoryId
                ? "Linked stock uses its inventory price."
                : "Re-enter the sheet price after a size change."}
            </small>
            {board.costWarning && <small>{board.costWarning}</small>}
          </details>
          <details>
            <summary>
              Styles &amp; assembly ({allowed.length}/{codes.length})
            </summary>
            <small>
              Assembly seconds per carton · board measurements where marked,
              otherwise provisional or manually edited.
            </small>
            <button
              type="button"
              className="ui-btn"
              onClick={() =>
                change({
                  allowed: allowed.length === codes.length ? [] : codes,
                })
              }
            >
              {allowed.length === codes.length ? "Clear styles" : "All styles"}
            </button>
            {codes.map((s) => (
              <div className="bf-style" key={s}>
                <label>
                  <input
                    type="checkbox"
                    checked={allowed.includes(s)}
                    onChange={(e) =>
                      change({
                        allowed: e.target.checked
                          ? [...allowed, s]
                          : allowed.filter((k) => k !== s),
                      })
                    }
                  />
                  {heading(s)}{" "}
                  {board.assembly?.[s] != null &&
                  +values["seconds" + s] === board.assembly[s]
                    ? " · Profile"
                    : ""}
                </label>
                <input
                  type="number"
                  step="any"
                  aria-label={s + " assembly seconds"}
                  value={values["seconds" + s]}
                  onChange={(e) =>
                    change({}, { ["seconds" + s]: e.target.value })
                  }
                />
              </div>
            ))}
          </details>
        </div>
        <footer>
          {error && (
            <div role="alert" className="bf-alert">
              {error}
            </div>
          )}
          {status ? (
            <button
              type="button"
              className="ui-btn"
              onClick={(e) => {
                e.preventDefault();
                stop();
                setStatus("");
              }}
            >
              Cancel search
            </button>
          ) : (
            <button className="ui-btn ui-primary" disabled={product.pending}>
              <PackageSearch />
              Find boxes
            </button>
          )}
        </footer>
      </form>
      <div className="bf-panel" ref={panel} aria-live="polite">
        {result ? (
          <>
            {result.flatWarning && (
              <p className="bf-alert">{result.flatWarning}</p>
            )}
            {result.flat && (
              <PlanComparison
                selected={result.selected}
                flat={result.flat}
                unit={unit}
                packing={packing}
                showFlat={showFlat}
                choose={setShowFlat}
                readOnly={readOnly}
              />
            )}
            <Recommendations
              key={showFlat ? "flat" : "selected"}
              result={showFlat && result.flat ? result.flat : result.selected}
              comparing={
                !!(
                  result.selected.primary.length && result.flat?.primary.length
                )
              }
              elapsed={elapsed}
              unit={unit}
              open={(o) =>
                open(o.design, unit, {
                  load: o.load,
                  preferences: {
                    ...(settings.shipping ?? titan),
                    mode: form.mode,
                    preferred: o.shipping.preferred,
                  },
                })
              }
              readOnly={readOnly}
            />
          </>
        ) : (
          <div className="bf-empty">
            <div>
              <PackageArt kind="0427" />
              <PackageArt kind="0201" />
              <PackageArt kind="0300" />
            </div>
            <h2>{status || "What are you packing?"}</h2>
            <p>
              {status
                ? "Comparing real dielines and sheet layouts. You can cancel or edit your inputs."
                : "Enter the finished size, quantity and thickness or measured stack. Leave pieces per carton blank to compare pack sizes across the selected styles."}
            </p>
          </div>
        )}
      </div>
      {importing && (
        <ImportLine
          user={user}
          orderId={orderId}
          close={() => setImporting(false)}
          apply={apply}
        />
      )}
    </div>
  );
}
