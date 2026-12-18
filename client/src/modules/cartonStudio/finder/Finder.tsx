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
import type { Result } from "@shared/cartonStudio/finder/search";
import { PackageArt } from "../PackageArt";
import { ImportLine, type Line } from "./ImportLine";
import { Recommendations } from "./Recommendations";
import "./finder.css";

type Fields = Record<string, string>;
export type FinderMemory = {
  boardId: string;
  unit: Unit;
  values: Fields;
  allowed: Style[];
  orientation: Request["orientation"];
  stacks: number;
  result?: Result;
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
  open: (d: Design, unit: Unit) => void;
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
];
const shown = (n: number, unit: Unit) => String(display(n, unit));
function stock(board: Material, unit: Unit) {
  return {
    sheetWidth: shown(board.sheetWidth, unit),
    sheetHeight: shown(board.sheetHeight, unit),
    sheetPrice: String(board.cost),
    sheetWeight: board.weight == null ? "" : String(board.weight),
  };
}
function initial(
  board: Material,
  unit: Unit,
  fingerprint: string,
): FinderMemory {
  const extra = shown(0.25, unit);
  return {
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
      ...Object.fromEntries(
        codes.map((s) => ["seconds" + s, String(trialSeconds[s])]),
      ),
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
      : initial(first, settings.unit, fingerprint),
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
  const [importing, setImporting] = useState(false),
    [line, setLine] = useState<Line>();
  const linked = boards.filter(
    (m) => line?.materialId && m.inventoryId === line.materialId,
  );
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
    setForm({
      ...form,
      ...patch,
      values: { ...values, ...fields },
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
    setLine(l);
    change(
      { stacks: 1, orientation: "Either" },
      {
        length: l.width ? shown(l.width, unit) : "",
        width: l.height ? shown(l.height, unit) : "",
        quantity: String(l.quantity),
        pack: "",
        measured: "",
        sample: "",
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
      const n = s === "" ? undefined : Number(s);
      if (k.startsWith("seconds")) {
        if (n != null) seconds[k.slice(7)] = n;
      } else
        raw[k] = n != null && distances.includes(k) ? toInches(n, unit) : n;
    }
    if (!values.sheetPrice) raw.sheetPrice = 0;
    const parsed = requestSchema.safeParse({
      ...raw,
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
      worker.postMessage(parsed.data);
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
        value={values[key] ?? ""}
        onChange={(e) => {
          const fields: Fields = { [key]: e.target.value };
          if (
            (key === "sheetWidth" || key === "sheetHeight") &&
            !board.inventoryId
          )
            fields.sheetPrice = "";
          change({}, fields);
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
              {linked.length === 1 && linked[0].id !== board.id && (
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => selectBoard(linked[0])}
                >
                  Apply {linked[0].name}
                </button>
              )}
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
          <h3>Measured stack</h3>
          <div className="bf-pair">
            {field("measured", "Stack height (" + unit + ")", "Optional")}
            {field("sample", "Sample pieces", "Optional")}
          </div>
          <small>
            Measured height per piece overrides product thickness. Enter a pack
            size to lock it.
          </small>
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
          <details>
            <summary>Clearance &amp; packing limits</summary>
            <small>Total inside clearance per axis ({unit})</small>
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
              Allowed constructions and provisional assembly seconds per carton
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
                  {heading(s)}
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
            <button className="ui-btn ui-primary">
              <PackageSearch />
              Find boxes
            </button>
          )}
        </footer>
      </form>
      <div className="bf-panel" ref={panel} aria-live="polite">
        {result ? (
          <Recommendations
            result={result}
            elapsed={elapsed}
            unit={unit}
            open={(d) => open(d, unit)}
            readOnly={readOnly}
          />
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
