import { useState, useRef, useEffect, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api";
type Stock = {
  id: string;
  name: string;
  sku: string;
  supplier: string;
  cost: number | null;
  costWarning?: string;
  width: number | null;
  height: number | null;
};

import { useForm } from "react-hook-form";
import { Copy, Layers, PenLine, Plus, Save, Settings2 } from "lucide-react";
import {
  display,
  styleLabel,
  styles,
  type Style,
  inches,
  materialSchema,
  folderProfile,
  jointStyles,
  jointProfile,
  type JointStyle,
  settingsSchema,
  type Material,
  type Settings,
  type Unit,
} from "@shared/cartonStudio/shared";
import { Failure, Modal, messageOf } from "./controls";

import { titan, modes } from "@shared/cartonStudio/policy";
import { TrayAllowances } from "./TrayFields";
import { titanSample } from "@shared/cartonStudio/reference";
import { FoldAllowances } from "./FolderFields";
import { JointFields } from "./JointFields";
const fields = {
  caliper: "Actual caliper",
  panel: "Panel allowance",
  body: "Body allowance",
  slot: "Slot width",
  sheetWidth: "Sheet width",
  sheetHeight: "Sheet height",
};
const dimensions = Object.keys(fields) as Array<keyof typeof fields>;

type SaveMaterial = (m: Material, create: boolean) => Promise<void>;
function MaterialEditor({
  prefix,
  initial,
  unit,
  close,
  save,
  readOnly,
}: {
  prefix: readonly string[];
  initial?: Material;
  unit: Unit;
  close: () => void;
  save: SaveMaterial;
  readOnly: boolean;
}) {
  const [assembly, setAssembly] = useState(initial?.assembly ?? {});
  const [error, setError] = useState("");
  const [folderStock, setFolderStock] = useState(initial?.folderStock);
  const [tray0300, setTray] = useState(initial?.tray0300);
  const [profiles, setProfiles] = useState<Material["jointProfiles"]>(
    initial?.jointProfiles,
  );
  const defaults: Partial<Material> = initial
    ? { ...initial, id: initial.id || crypto.randomUUID() }
    : {
        id: crypto.randomUUID(),
        active: true,
        orientation: "Y",
        calibration: "Provisional",
      };
  if (initial)
    for (const key of dimensions) defaults[key] = display(initial[key], unit);
  const {
    register,
    setValue,
    watch,
    handleSubmit,
    formState: { isSubmitting },
  } = useForm<Material>({ defaultValues: defaults });
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [selecting, setSelecting] = useState(false);
  const linked = watch("inventoryId");
  const warning = watch("costWarning");
  const [stockName, setStockName] = useState(
    initial?.sku || initial?.name || "",
  );
  useEffect(() => {
    const timer = window.setTimeout(() => setTerm(search.trim()), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const stock = useQuery({
    queryKey: [...prefix, "stock", term],
    queryFn: () => api<Stock[]>("inventory?q=" + encodeURIComponent(term)),
    enabled: selecting && term.length >= 2 && term === search.trim(),
    staleTime: 30_000,
  });
  function selectStock(item: Stock) {
    setStockName(item.name);
    setValue("inventoryId", item.id);
    setValue("sku", item.sku);
    setValue("supplier", item.supplier);
    setValue("costWarning", item.costWarning);
    if (item.cost != null) setValue("cost", item.cost);
    if (item.width && item.height) {
      setValue("sheetWidth", display(item.width, unit));
      setValue("sheetHeight", display(item.height, unit));
    }
    setSelecting(false);
  }
  const submit = handleSubmit(async (data) => {
    try {
      const next = {
        ...data,
        assembly: Object.keys(assembly).length ? assembly : undefined,
        folderStock,
        tray0300,
        jointProfiles: profiles,
      };
      if (
        profiles &&
        (!initial?.id ||
          initial.inventoryId !== data.inventoryId ||
          display(initial.caliper, unit) !== data.caliper)
      ) {
        next.jointProfiles = Object.fromEntries(
          Object.entries(profiles).map(([key, p]) => [
            key,
            { ...p, calibration: "Provisional" },
          ]),
        );
      }
      for (const key of dimensions) next[key] = inches(data[key], unit);
      if (!Number.isFinite(next.weight)) next.weight = null;
      const result = materialSchema.safeParse(next);
      if (!result.success) {
        const issue = result.error.issues[0];
        setError(
          issue.path.join(" ") + " · " + issue.message + " (limits in inches)",
        );
        return;
      }
      await save(result.data, !initial?.id);
      close();
    } catch (e) {
      setError(messageOf(e));
    }
  });
  const title = readOnly
    ? "Material profile"
    : initial?.id
      ? "Edit material"
      : initial
        ? "New profile from copy"
        : "New material";
  return (
    <Modal
      wide
      title={title}
      close={() => {
        if (!isSubmitting) close();
      }}
    >
      <form onSubmit={submit}>
        <fieldset disabled={readOnly || isSubmitting} className="ui-form">
          <div className="ui-all">
            <div className="ui-row">
              <strong>
                {linked ? "Linked stock · " + stockName : "Unlinked profile"}
              </strong>
              {!readOnly && (
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => setSelecting(!selecting)}
                >
                  {selecting ? "Cancel selection" : "Choose inventory"}
                </button>
              )}
              {linked && !readOnly && (
                <button
                  type="button"
                  className="ui-btn"
                  onClick={() => {
                    setValue("inventoryId", null);
                    setValue("costWarning", undefined);
                  }}
                >
                  Unlink
                </button>
              )}
            </div>
            {selecting && (
              <>
                <label>
                  Search sheet stock
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </label>
                <div className="cs-stock">
                  {search.trim().length < 2 ? (
                    "Enter at least two characters."
                  ) : stock.isPending ? (
                    "Searching…"
                  ) : stock.error ? (
                    <Failure message={messageOf(stock.error)} />
                  ) : stock.data.length ? (
                    stock.data.map((item) => (
                      <button
                        key={item.id}
                        disabled={item.cost === null}
                        type="button"
                        onClick={() => selectStock(item)}
                      >
                        {item.name} · {item.sku} ·{" "}
                        {item.cost === null
                          ? item.costWarning ||
                            "Check purchase cost in Inventory"
                          : "$" + item.cost.toFixed(2) + "/sheet"}
                      </button>
                    ))
                  ) : (
                    "No matching sheets"
                  )}
                </div>
              </>
            )}
            {warning && <Failure message={warning} />}
          </div>
          <label className="ui-span">
            Material name
            <input required maxLength={160} {...register("name")} />
          </label>
          <label>
            Flute type
            <input required placeholder="e.g. B" {...register("flute")} />
          </label>
          <label>
            Supplier
            <input readOnly={!!linked} {...register("supplier")} />
          </label>
          <label>
            Manufacturer
            <input {...register("manufacturer")} />
          </label>
          <label>
            Material SKU
            <input readOnly={!!linked} {...register("sku")} />
          </label>
          <h3>Structure &amp; stock · {unit}</h3>
          {dimensions.map((key) => (
            <label key={key}>
              {fields[key]}
              <input
                type="number"
                required
                min={0}
                step="any"
                {...register(key, { valueAsNumber: true })}
              />
            </label>
          ))}
          <label>
            Flute direction
            <select {...register("orientation")}>
              <option value="X">Sheet X</option>
              <option value="Y">Sheet Y</option>
            </select>
          </label>
          <label>
            Cost ($/sheet)
            <input
              type="number"
              min={0}
              required
              step="any"
              readOnly={!!linked && !warning}
              {...register("cost", { valueAsNumber: true })}
            />
          </label>
          <label>
            Weight (lb/sheet)
            <input
              type="number"
              step="any"
              min={0}
              {...register("weight", { valueAsNumber: true })}
            />
          </label>
          <label>
            Calibration
            <select {...register("calibration")}>
              <option>Provisional</option>
              <option>Prototype</option>
              <option>Verified</option>
            </select>
          </label>
          <label className="ui-check">
            <input type="checkbox" {...register("active")} />
            Active
          </label>
          <details className="ui-all tray-profile">
            <summary>Measured assembly seconds per carton</summary>
            <small>Blank styles use provisional estimates in Find a Box.</small>
            <div className="ui-form">
              {(Object.keys(styles) as Style[]).map((s) => (
                <label key={s}>
                  {styleLabel(s)}
                  <input
                    type="number"
                    min={0}
                    step="any"
                    value={assembly[s] ?? ""}
                    onChange={(e) => {
                      const next = { ...assembly };
                      if (e.target.value) next[s] = +e.target.value;
                      else delete next[s];
                      setAssembly(next);
                    }}
                  />
                </label>
              ))}
            </div>
          </details>
          <details className="ui-all tray-profile">
            <summary>FEFCO 0300 · Provisional · {unit}</summary>
            <TrayAllowances
              profile={tray0300 ?? titanSample}
              unit={unit}
              change={setTray}
            />
          </details>
          <details className="ui-all tray-profile">
            <summary>04 series · Folders and mailers · {unit}</summary>
            <label className="ui-check">
              <input
                type="checkbox"
                checked={!!folderStock}
                onChange={(e) =>
                  setFolderStock(
                    e.target.checked
                      ? folderProfile({
                          panel: inches(watch("panel") || 0, unit),
                          body: inches(watch("body") || 0, unit),
                          slot: inches(watch("slot") || 0, unit),
                          caliper: inches(watch("caliper") || 0, unit),
                        })
                      : undefined,
                  )
                }
              />
              Override board defaults for folders
            </label>
            {folderStock ? (
              <FoldAllowances
                profile={folderStock}
                unit={unit}
                change={setFolderStock}
              />
            ) : (
              <p>
                Uses panel allowance, half the body allowance, slot width and
                caliper-based fit clearance.
              </p>
            )}
          </details>
          <h3>Center Joint allowances · {unit}</h3>
          {(Object.keys(jointStyles) as JointStyle[]).map((style) => {
            const p = jointProfile(style, { jointProfiles: profiles });
            return (
              <details key={style} className="ui-all cj-profile">
                <summary>
                  {jointStyles[style].name} · {p.calibration}
                </summary>
                <JointFields
                  unit={unit}
                  profile={p}
                  board
                  change={(value) =>
                    setProfiles((prev) => ({ ...prev, [style]: value }))
                  }
                />
              </details>
            );
          })}
          <label className="ui-all">
            Notes
            <textarea rows={2} {...register("notes")} />
          </label>
        </fieldset>
        {error && <Failure message={error} />}
        {!readOnly && (
          <div className="ui-foot">
            <button className="ui-btn ui-primary" disabled={isSubmitting}>
              <Save />
              Save material
            </button>
          </div>
        )}
      </form>
    </Modal>
  );
}

export function Materials({
  prefix,
  materials,
  unit,
  readOnly,
  save,
}: {
  prefix: readonly string[];
  materials: Material[];
  unit: Unit;
  readOnly: boolean;
  save: SaveMaterial;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [importError, setImportError] = useState("");
  async function importProfile(file: File) {
    try {
      if (file.size > 8 * 1024 * 1024) throw new Error();
      const source = JSON.parse(await file.text());
      const profile = materialSchema.parse(
        source?.design?.material ?? source?.material ?? source,
      );
      setEdit({
        initial: {
          ...profile,
          id: "",
          inventoryId: null,
          costWarning: undefined,
          calibration: "Provisional",
        },
      });
      setImportError("");
    } catch {
      setImportError(
        "Select a Carton Studio material profile or design JSON file.",
      );
    }
  }
  const [edit, setEdit] = useState<{ initial?: Material }>();
  return (
    <section className="ui-page ui-surface">
      <section className="ui-body ui-bounded">
        <div className="ui-heading">
          <h1>Material Profiles</h1>
          <div className="ui-fill" />
          {!readOnly && (
            <>
              <button className="ui-btn" onClick={() => input.current?.click()}>
                Import profile
              </button>
              <input
                ref={input}
                type="file"
                hidden
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) importProfile(file);
                  e.target.value = "";
                }}
              />
            </>
          )}
          {!readOnly && (
            <button className="ui-btn ui-primary" onClick={() => setEdit({})}>
              <Plus />
              New material
            </button>
          )}
        </div>
        <p className="ui-muted">
          Designs keep their saved board settings. Check provisional values
          before production.
        </p>
        {importError && <Failure message={importError} />}
        <div className="ui-table ui-panel">
          <table>
            <thead>
              <tr>
                <th>Board profile</th>
                <th>Flute</th>
                <th>Caliper ({unit})</th>
                <th>Sheet ({unit})</th>
                <th>Cost / sheet</th>
                <th>Calibration</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {materials.map((m) => (
                <tr key={m.id}>
                  <td>
                    <div className="ui-material">
                      <Layers />
                      <div>
                        <strong>{m.name}</strong>
                        <small>
                          {[
                            m.inventoryId ? "Linked" : "Unlinked",
                            m.supplier,
                            m.sku,
                            !m.active && "Inactive",
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </div>
                    </div>
                  </td>
                  <td>{m.flute}</td>
                  <td>{display(m.caliper, unit)}</td>
                  <td>
                    {display(m.sheetWidth, unit)} ×{" "}
                    {display(m.sheetHeight, unit)} · {m.orientation}
                  </td>
                  <td>
                    ${m.cost.toFixed(2)}
                    {m.costWarning && <small>{m.costWarning}</small>}
                  </td>
                  <td>
                    <span className="ui-tags">
                      <span className={"ui-" + m.calibration.toLowerCase()}>
                        {m.calibration}
                      </span>
                    </span>
                  </td>
                  <td>
                    <div className="ui-row">
                      <button
                        className="ui-btn"
                        onClick={() => setEdit({ initial: m })}
                      >
                        <PenLine />
                        {readOnly ? "View" : "Edit"}
                      </button>
                      {!readOnly && (
                        <button
                          className="ui-icon"
                          title="Duplicate material"
                          aria-label="Duplicate material"
                          onClick={() =>
                            setEdit({
                              initial: {
                                ...m,
                                id: "",
                                name: m.name + " copy",
                                calibration: "Provisional",
                              },
                            })
                          }
                        >
                          <Copy />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!materials.length && (
            <div className="ui-empty">No materials yet.</div>
          )}
        </div>
        {edit && (
          <MaterialEditor
            prefix={prefix}
            initial={edit.initial}
            readOnly={readOnly}
            close={() => setEdit(undefined)}
            unit={unit}
            save={save}
          />
        )}
      </section>
    </section>
  );
}

export function Preferences({
  accessControl,
  settings,
  save,
  readOnly,
  organization,
}: {
  accessControl: ReactNode;
  settings: Settings;
  save: (v: Settings) => Promise<void>;
  readOnly: boolean;
  organization: string;
}) {
  const {
    register,
    handleSubmit,
    formState: { isSubmitting, isDirty },
  } = useForm<Settings>({
    defaultValues: { ...settings, shipping: settings.shipping ?? titan },
  });
  const [error, setError] = useState("");
  const submit = handleSubmit(async (data) => {
    try {
      setError("");
      const result = settingsSchema.safeParse(data);
      if (!result.success) {
        setError(
          result.error.issues[0].path.join(" ") +
            " · " +
            result.error.issues[0].message,
        );
        return;
      }
      await save(result.data);
    } catch (e) {
      setError(messageOf(e));
    }
  });
  return (
    <section className="ui-page ui-surface">
      <section className="ui-body ui-narrow">
        <div className="ui-heading">
          <h1>Settings</h1>
        </div>
        <form className="ui-panel ui-settings" onSubmit={submit}>
          <h2>
            <Settings2 size={20} />
            {organization}
          </h2>
          <p className="ui-muted">
            Organization defaults apply to new designs. Saved designs keep their
            original machine settings.
          </p>
          <fieldset disabled={readOnly || isSubmitting} className="ui-form">
            <label className="ui-span">
              Machine name
              <input required {...register("machine.name")} />
            </label>
            <label>
              Display units
              <select {...register("unit")}>
                <option value="in">Inches</option>
                <option value="mm">Millimeters</option>
              </select>
            </label>
            <label>
              Edge margin (in)
              <input
                type="number"
                step="any"
                min={0}
                max={10}
                required
                {...register("machine.margin", { valueAsNumber: true })}
              />
            </label>
            <label className="ui-span">
              Minimum panel remaining after slot (in)
              <input
                type="number"
                step="any"
                min={0.00001}
                max={1}
                required
                {...register("machine.tolerance", { valueAsNumber: true })}
              />
            </label>
            <details className="ui-all tray-profile">
              <summary>Shipping defaults · US domestic</summary>
              <p>
                Earlier alerts are optional. They never disable UPS limits or
                surcharges.
              </p>
              <div className="ui-form">
                <label>
                  Fulfillment
                  <select {...register("shipping.mode")}>
                    {modes.map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                {(
                  [
                    "preferred",
                    "divisor",
                    "weight",
                    "length",
                    "second",
                  ] as const
                ).map((k, i) => (
                  <label key={k}>
                    {
                      [
                        "Preferred packed lb",
                        "Account DIM divisor",
                        "Weight alert (lb)",
                        "Longest alert (in)",
                        "Second alert (in)",
                      ][i]
                    }
                    <input
                      type="number"
                      step="any"
                      {...register(
                        ("shipping." + k) as `shipping.${typeof k}`,
                        { valueAsNumber: true },
                      )}
                    />
                  </label>
                ))}
              </div>
            </details>
          </fieldset>
          {error && <Failure message={error} />}
          {readOnly ? (
            <small>Administrators can change these defaults.</small>
          ) : (
            <div className="ui-foot">
              <button
                className="ui-btn ui-primary"
                disabled={!isDirty || isSubmitting}
              >
                <Save />
                Save settings
              </button>
            </div>
          )}
        </form>
        {accessControl}
      </section>
    </section>
  );
}
