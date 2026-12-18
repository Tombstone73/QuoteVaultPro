import { useEffect, useId, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Archive,
  ArchiveRestore,
  Copy,
  FilePlus2,
  History,
  LayoutGrid,
  List,
  PenLine,
  Search,
  SlidersHorizontal,
  Star,
  Upload,
  FolderOpen,
  RotateCcw,
} from "lucide-react";
import {
  display,
  inches,
  styles,
  styleLabel,
  isJoint,
  type Style,
  type Row,
  type Design,
  type Unit,
} from "@shared/cartonStudio/shared";
import { Failure, Loading, Modal } from "./controls";
import type { Api } from "./api";

export type LibraryAction =
  "open" | "history" | "rename" | "duplicate" | "archive" | "favorite";
interface Props {
  api: Api;
  readOnly: boolean;
  boards: string[];
  recent: boolean;
  favorites: boolean;
  prefix: readonly string[];
  unit: Unit;
  onAction: (action: LibraryAction, row: Row) => void;
  onNew: () => void;
  onImport: (file: File) => void;
}

const time = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
const axes = ["length", "width", "height"] as const;
const dimensions = (d: Design, unit: Unit) =>
  axes.map((axis) => display(d[axis], unit)).join(" × ") + " " + unit;

function Status({ design: d }: { design: Design }) {
  return (
    <span className="ui-tags">
      {!d.approved && !d.tested && <span>{d.stage}</span>}
      {d.tested && <span className="ui-tested">Physically tested</span>}
      {d.approved && <span className="ui-verified">Approved</span>}
    </span>
  );
}

const defaults = {
  search: "",
  style: "",
  material: "",
  customer: "",
  job: "",
  status: "",
  length: "",
  width: "",
  height: "",
};

export default function Library({
  api,
  readOnly,
  recent,
  boards,
  favorites,
  prefix,
  unit,
  onAction,
  onNew,
  onImport,
}: Props) {
  const choices = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const [section, setSection] = useState(favorites ? "Favorites" : "Active");
  const [offset, setOffset] = useState(0);
  const limit = recent ? 20 : 60;
  const [grid, setGrid] = useState(true);
  const [more, setMore] = useState(false);
  const [filter, setFilter] = useState(defaults);
  function field(key: keyof typeof defaults) {
    return {
      value: filter[key],
      onChange: (e: { target: { value: string } }) =>
        setFilter({ ...filter, [key]: e.target.value }),
    };
  }
  const filtered = JSON.stringify(filter) !== JSON.stringify(defaults);
  const [applied, setApplied] = useState(defaults);
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setApplied(filter);
      setOffset(0);
    }, 250);
    return () => clearTimeout(timer);
  }, [filter]);
  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
    archived: String(section === "Archived"),
    favorite: String(section === "Favorites"),
  });
  for (const [key, value] of Object.entries(applied)) {
    if (!value.trim()) continue;
    params.set(
      key === "search" ? "q" : key,
      axes.some((axis) => axis === key)
        ? String(inches(Number(value), unit))
        : value.trim(),
    );
  }
  const { data, error, isPending, refetch } = useQuery({
    queryKey: [...prefix, "designs", params.toString()],
    staleTime: 15_000,
    queryFn: () => api<{ items: Row[]; total: number }>("designs?" + params),
  });
  const rows = data?.items ?? [];
  const total = data?.total ?? 0;
  return (
    <section className="ui-page ui-surface">
      <section className="ui-body">
        <div className="ui-heading">
          <h1>
            {recent
              ? "Recent Designs"
              : favorites
                ? "Favorites"
                : "Design Library"}
          </h1>
          {recent && <span className="ui-muted">Last 20 modified</span>}
          <div className="ui-fill" />
          {!readOnly && (
            <>
              <button
                className="ui-btn"
                onClick={() => fileInput.current?.click()}
              >
                <Upload />
                Import JSON
              </button>
              <input
                ref={fileInput}
                hidden
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) onImport(file);
                  e.target.value = "";
                }}
              />
            </>
          )}
          <button className="ui-btn ui-primary" onClick={onNew}>
            <FilePlus2 />
            New Design
          </button>
        </div>
        <div className="ui-tools">
          {!recent && !favorites && (
            <div className="ui-segment">
              {["Active", "Archived"].map((s) => (
                <button
                  key={s}
                  aria-pressed={section === s}
                  onClick={() => {
                    setSection(s);
                    setOffset(0);
                  }}
                >
                  {s}
                </button>
              ))}
            </div>
          )}
          <label className="ui-search">
            <Search />
            <input
              type="search"
              aria-label="Search designs"
              placeholder="Search name, number, size, tags or reference"
              {...field("search")}
            />
          </label>
          <button
            className="ui-btn"
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            <SlidersHorizontal />
            Filters
          </button>
          {filtered && (
            <button className="ui-btn" onClick={() => setFilter(defaults)}>
              Clear
            </button>
          )}
          <div className="ui-fill" />
          <div className="ui-segment">
            <button
              title="Grid view"
              aria-label="Grid view"
              aria-pressed={grid}
              onClick={() => setGrid(true)}
            >
              <LayoutGrid />
            </button>
            <button
              title="List view"
              aria-label="List view"
              aria-pressed={!grid}
              onClick={() => setGrid(false)}
            >
              <List />
            </button>
          </div>
        </div>
        {more && (
          <div className="ui-filters ui-panel">
            <label>
              Style
              <select {...field("style")}>
                <option value="">All styles</option>
                {Object.entries(styles).map(([code, s]) => (
                  <option key={code} value={code}>
                    {isJoint(code as Style)
                      ? styleLabel(code as Style)
                      : code + " · " + s.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Material
              <input
                {...field("material")}
                list={choices}
                placeholder="Exact board name"
              />
              <datalist id={choices}>
                {Array.from(
                  new Set([
                    ...boards,
                    ...rows.map((r) => r.design.material.name),
                  ]),
                ).map((name) => (
                  <option key={name} value={name} />
                ))}
              </datalist>
            </label>
            <label>
              Status
              <select {...field("status")}>
                <option value="">All statuses</option>
                {[
                  "Draft",
                  "Prototype",
                  "Physically tested",
                  "Approved",
                  "Not approved",
                ].map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
            <label>
              Customer
              <input {...field("customer")} />
            </label>
            <label>
              Job reference
              <input {...field("job")} />
            </label>
            {axes.map((key) => (
              <label key={key}>
                {key[0].toUpperCase() + key.slice(1)} ({unit})
                <input type="number" step="any" {...field(key)} />
              </label>
            ))}
          </div>
        )}
        {!recent && (total > limit || offset > 0) && (
          <div className="ui-tools">
            <button
              className="ui-btn"
              disabled={!offset}
              onClick={() => setOffset(offset - limit)}
            >
              Previous
            </button>
            {offset + 1}–{offset + rows.length} of {total}
            <button
              className="ui-btn"
              disabled={offset + limit >= total}
              onClick={() => setOffset(offset + limit)}
            >
              Next
            </button>
          </div>
        )}
        {isPending ? (
          <Loading />
        ) : error ? (
          <div className="ui-centered">
            <Failure message={error.message} />
            <button className="ui-btn" onClick={() => refetch()}>
              Retry
            </button>
          </div>
        ) : !rows.length ? (
          <div className="ui-empty ui-panel">
            <FolderOpen size={34} />
            <h2>
              {filtered
                ? "No matching designs"
                : section === "Active"
                  ? "Your first design starts here"
                  : section === "Archived"
                    ? "No archived designs"
                    : "No favorites yet"}
            </h2>
            <p>
              {filtered
                ? "Try different dimensions or clear your filters."
                : section === "Active"
                  ? "Choose a packaging style and save it to build your library."
                  : section === "Favorites"
                    ? "Star a design to keep it here."
                    : "Designs you archive can be restored here."}
            </p>
            {section === "Active" && !filtered && (
              <button className="ui-btn ui-primary" onClick={onNew}>
                <FilePlus2 />
                Choose a style
              </button>
            )}
          </div>
        ) : (
          <div className={grid ? "ui-cards" : "ui-list"}>
            {rows.map((row) => {
              const d = row.design;
              function action(
                kind: LibraryAction,
                label: string,
                Icon: typeof Star,
                selected?: boolean,
              ) {
                return (
                  <button
                    className="ui-icon"
                    title={label}
                    aria-label={label}
                    aria-pressed={selected}
                    onClick={() => onAction(kind, row)}
                  >
                    <Icon />
                  </button>
                );
              }
              return (
                <article className="ui-design ui-panel" key={row.id}>
                  <button
                    className="ui-thumb"
                    aria-label={"Open " + d.name}
                    onClick={() => onAction("open", row)}
                  >
                    <img loading="lazy" src={row.thumbnail} alt="" />
                  </button>
                  <div className="ui-title">
                    <small>
                      {row.number} · Rev {row.revision} · {styleLabel(d.style)}
                    </small>
                    <button
                      className="ui-link"
                      onClick={() => onAction("open", row)}
                    >
                      {d.name}
                    </button>
                  </div>
                  <div className="ui-spec">
                    <strong>{dimensions(d, unit)}</strong>
                    <small>{d.material.name}</small>
                  </div>
                  <div className="ui-meta">
                    <Status design={d} />
                    {(d.customer || d.job) && (
                      <small>
                        {[d.customer, d.job].filter(Boolean).join(" · ")}
                      </small>
                    )}
                  </div>
                  <small
                    className="ui-date"
                    title={
                      "Created by " +
                      row.createdBy +
                      " · " +
                      time(row.createdAt)
                    }
                  >
                    {time(row.modifiedAt)} · {row.modifiedBy}
                  </small>
                  <div className="ui-actions">
                    {action(
                      "favorite",
                      row.favorite ? "Remove favorite" : "Add favorite",
                      Star,
                      row.favorite,
                    )}
                    {action("history", "Revision history", History)}
                    {!readOnly && (
                      <>
                        {!row.archived && action("rename", "Rename", PenLine)}
                        {action("duplicate", "Duplicate", Copy)}
                        {action(
                          "archive",
                          row.archived ? "Restore design" : "Archive",
                          row.archived ? ArchiveRestore : Archive,
                        )}
                      </>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </section>
  );
}

export function HistoryDialog({
  prefix,
  id,
  api,
  unit,
  readOnly,
  onClose,
  onOpen,
  onRestore,
}: {
  prefix: readonly string[];
  id: string;
  api: Api;
  unit: Unit;
  readOnly: boolean;
  onClose: () => void;
  onOpen: (rev: number) => void;
  onRestore: (source: number, latest: number) => void;
}) {
  const { data, error, isPending, refetch } = useQuery({
    queryKey: [...prefix, "history", id],
    staleTime: 10_000,
    queryFn: () => api<Row[]>("designs/" + id + "/history"),
  });
  const rows = data?.slice().sort((a, b) => b.revision - a.revision) ?? [];
  return (
    <Modal wide title="Revision history" close={onClose}>
      {isPending ? (
        <Loading />
      ) : error ? (
        <>
          <Failure message={error.message} />
          <button className="ui-btn" onClick={() => refetch()}>
            Retry
          </button>
        </>
      ) : (
        <>
          <p className="ui-muted">
            {rows[0]?.number} · Open a revision to export its original geometry.
            Restoring creates a new revision with testing and approval cleared.
          </p>
          {rows.map((row, i) => (
            <article key={row.revision} className="ui-history">
              <img src={row.thumbnail} alt="" />
              <div className="ui-fill">
                <strong>
                  Rev {row.revision} · {row.design.name}
                </strong>
                <small>
                  {dimensions(row.design, unit)} · {row.design.material.name}
                </small>
                <small>
                  {row.modifiedBy} · {time(row.modifiedAt)} · Engine{" "}
                  {row.engineVersion}
                </small>
                <Status design={row.design} />
              </div>
              <button className="ui-btn" onClick={() => onOpen(row.revision)}>
                Open
              </button>
              {!readOnly && !rows[0].archived && i > 0 && (
                <button
                  className="ui-btn"
                  onClick={() => onRestore(row.revision, rows[0].revision)}
                >
                  <RotateCcw />
                  Restore
                </button>
              )}
            </article>
          ))}
        </>
      )}
    </Modal>
  );
}
