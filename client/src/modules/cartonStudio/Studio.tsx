import {
  useEffect,
  useState,
  useRef,
  lazy,
  Suspense,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Maximize2,
  PackageSearch,
  Minimize2,
  Star,
  Clock3,
  FilePlus2,
  Folder,
  Layers,
  Settings as Gear,
  Undo2,
  X,
  RefreshCw,
} from "lucide-react";
import {
  newDesign,
  type Design,
  type Material,
  type Row,
  type Saved,
  type Settings,
  type Style,
  type Unit,
  type User,
} from "@shared/cartonStudio/shared";
import { api, scope } from "./api";
import { useDrafts, type Session, type Recovery } from "./drafts";
import Catalog from "./Catalog";
import { useQuickStyles } from "./useQuickStyles";
import Library, { HistoryDialog, type LibraryAction } from "./Library";
import { Materials, Preferences } from "./Profiles";
import { Failure, Loading, Modal, messageOf } from "./controls";

import type { FinderMemory } from "./finder/Finder";
const Finder = lazy(() => import("./finder/Finder"));
const Designer = lazy(() => import("./Designer"));

const nav = {
  catalog: ["New Design", FilePlus2],
  finder: ["Find a Box", PackageSearch],
  library: ["Design Library", Folder],
  recent: ["Recent Designs", Clock3],
  favorites: ["Favorites", Star],
  materials: ["Material Profiles", Layers],
  settings: ["Settings", Gear],
} as const;
type Route = keyof typeof nav | "designer";

function TopBar({
  route,
  navigate,
  resume,
  recover,
  focus,
  onFocus,
}: {
  route: Route;
  navigate: (route: Route) => void;
  resume: boolean;
  recover?: () => void;
  focus: boolean;
  onFocus: () => void;
}) {
  const View = focus ? Minimize2 : Maximize2;
  return (
    <div className="ui-top">
      <nav aria-label="Carton Studio">
        {(Object.keys(nav) as (keyof typeof nav)[]).map((key) => {
          const [label, Icon] = nav[key];
          return (
            <button
              key={key}
              aria-current={
                route === key || (route === "designer" && key === "catalog")
                  ? "page"
                  : undefined
              }
              onClick={() => navigate(key)}
            >
              <Icon />
              {label}
            </button>
          );
        })}
        {resume && (
          <button onClick={() => navigate("designer")}>
            <Undo2 />
            Resume
          </button>
        )}
        {recover && <button onClick={recover}>Recover draft</button>}
      </nav>
      <button
        onClick={onFocus}
        title={focus ? "Exit focus mode (Esc)" : "Focus mode"}
        aria-label={focus ? "Exit focus mode" : "Focus mode"}
      >
        <View />
        {focus ? "Exit focus" : "Focus"}
      </button>
    </div>
  );
}
type Naming = {
  title: string;
  initial: string;
  apply: (name: string) => Promise<void>;
};

function NameDialog({ naming, close }: { naming: Naming; close: () => void }) {
  const [name, setName] = useState(naming.initial);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  return (
    <Modal
      title={naming.title}
      close={() => {
        if (!pending) close();
      }}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setPending(true);
          try {
            await naming.apply(name.trim());
            close();
          } catch (reason) {
            setError(messageOf(reason));
            setPending(false);
          }
        }}
      >
        <label>
          Design name
          <input
            autoFocus
            required
            maxLength={160}
            value={name}
            onFocus={(e) => e.target.select()}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {error && <Failure message={error} />}
        <div className="ui-foot">
          <button
            className="ui-btn ui-primary"
            disabled={!name.trim() || pending}
          >
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}

export default function Studio({
  user,
  orderId,
  designId,
  revision,
  focus,
  onFocus,
  accessControl,
}: {
  user: User;
  orderId: string | null;
  designId: string | null;
  revision: string | null;
  focus: boolean;
  onFocus: () => void;
  accessControl: ReactNode;
}) {
  const prefix = scope(user);
  const cache = useQueryClient();
  const [route, setRoute] = useState<Route>("catalog");
  const needsBoards = route !== "catalog" && route !== "settings";
  const materials = useQuery({
    enabled: needsBoards,
    queryKey: [...prefix, "materials"],
    staleTime: 30_000,
    queryFn: () => api<Material[]>("materials"),
  });
  const settings = useQuery({
    queryKey: [...prefix, "settings"],
    staleTime: 60_000,
    queryFn: () => api<Settings>("settings"),
  });

  const finder = useRef<FinderMemory | null>(null);
  const [catalogId, setCatalogId] = useState(0);
  const [work, setWork] = useState<Session>();
  const quick = useQuickStyles(
    prefix,
    route === "designer" ? work?.design.style : undefined,
  );
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState("");
  const [history, setHistory] = useState("");
  const [naming, setNaming] = useState<Naming>();
  const [replace, setReplace] = useState<() => void>();
  const viewer = user.role === "viewer";
  const drafts = useDrafts(user, work);
  const { draft, storageIssue } = drafts;

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3500);
    return () => clearTimeout(timer);
  }, [notice]);

  const opened = useRef(false);
  useEffect(() => {
    if (!settings.data || !designId || opened.current) return;
    opened.current = true;
    drafts.setShow(false);
    run(async () => {
      if (
        !/^[\w-]+$/.test(designId) ||
        (revision !== null && !/^[1-9]\d*$/.test(revision))
      )
        throw new Error("Invalid design link.");
      const row = await api<Saved>(
        "designs/" +
          designId +
          (revision !== null ? "/history/" + revision : ""),
      );
      setWork({
        saved: row,
        history: revision !== null,
        design: row.design,
        dirty: false,
        unit: settings.data!.unit,
      });
      setRoute("designer");
    });
  }, [designId, revision, settings.data]);
  if ((needsBoards && materials.error) || settings.error)
    return (
      <div className="ui-centered">
        <Failure
          message={failure || messageOf(materials.error ?? settings.error)}
        />
        <button
          className="ui-btn"
          onClick={() => {
            if (needsBoards) materials.refetch();
            settings.refetch();
          }}
        >
          <RefreshCw />
          Retry
        </button>
      </div>
    );
  if ((needsBoards && !materials.data) || !settings.data) return <Loading />;
  const boardList = materials.data ?? [];
  const defaults = settings.data;

  function navigate(to: Route) {
    setNotice("");
    if (to === "catalog") setCatalogId((id) => id + 1);
    setRoute(to);
  }
  async function run(task: () => Promise<void>) {
    setBusy(true);
    try {
      await task();
    } catch (e) {
      setFailure(messageOf(e));
    } finally {
      setBusy(false);
    }
  }
  function open(
    saved: Saved,
    history = false,
    unit: Unit = defaults.unit,
    packInfo?: Session["packInfo"],
  ) {
    setWork({
      saved,
      history,
      design: saved.design,
      dirty: false,
      unit,
      packInfo,
    });
    setRoute("designer");
    drafts.clear();
  }
  function guard(next: () => void) {
    if (work?.dirty) setReplace(() => next);
    else next();
  }
  function start(style: Style) {
    guard(() =>
      run(async () => {
        // Recheck linked purchasing costs on a new estimate, never while typing.
        const current =
          !materials.data ||
          materials.isStale ||
          boardList.some((m) => m.inventoryId)
            ? (await materials.refetch({ throwOnError: true })).data
            : boardList;
        const stock = (current ?? []).filter((m) => m.active);
        const board =
          stock.find((m) => m.name === "Kemi/Milk White B-flute") ?? stock[0];
        if (!board) {
          setFailure(
            "An administrator must activate a material before starting a design.",
          );
          return;
        }
        drafts.clear();
        setWork({
          saved: null,
          design: newDesign(style, board, defaults),
          unit: defaults.unit,
          dirty: false,
        });
        setRoute("designer");
      }),
    );
  }
  function recover(data: Recovery) {
    run(async () => {
      const saved = data.id
        ? await api<Saved>(
            "designs/" +
              encodeURIComponent(data.id) +
              "/history/" +
              data.revision,
          )
        : null;
      if (saved?.archived) {
        setWork({
          saved: null,
          design: {
            ...data.design,
            stage: "Draft",
            approved: false,
            tested: false,
          },
          unit: data.unit,
          dirty: true,
        });
        setNotice("The original was archived. Recovered as a new draft.");
      } else
        setWork({ saved, design: data.design, unit: data.unit, dirty: true });
      drafts.remove(data, true);
      setRoute("designer");
    });
  }
  function refreshLibrary() {
    cache.invalidateQueries({ queryKey: [...prefix, "designs"] });
    cache.invalidateQueries({ queryKey: [...prefix, "history"] });
  }
  function savedNotice(row: Saved) {
    refreshLibrary();
    setNotice("Saved " + row.number + " · Rev " + row.revision);
  }
  async function saveDesign(design: Design, saved?: Saved | null) {
    const row = saved
      ? await api<Saved>("designs/" + saved.id, "PUT", {
          design,
          revision: saved.revision,
        })
      : await api<Saved>("designs", "POST", { design });
    // The editor shows the new revision and save state beside the design name.
    refreshLibrary();
    setNotice("");
    open(row, false, work?.unit, work?.packInfo);
  }
  function onSave(asNew: boolean, design: Design) {
    if (!work || viewer) return;
    const { saved } = work;
    if (asNew)
      setNaming({
        title: "Save as",
        initial: design.name + " copy",
        apply: (name) =>
          saveDesign({
            ...design,
            name,
            stage: "Draft",
            approved: false,
            tested: false,
          }),
      });
    else run(() => saveDesign(design, saved));
  }
  function libraryAction(action: LibraryAction, row: Row) {
    const path = "designs/" + row.id;
    const selected = work?.saved?.id === row.id;
    switch (action) {
      case "open":
        guard(() => run(async () => open(await api<Saved>(path))));
        break;
      case "history":
        setHistory(row.id);
        break;
      case "rename":
      case "duplicate": {
        const copy = action === "duplicate";
        if (!copy && selected && work.dirty) {
          setFailure("Save the open changes before renaming this design.");
          return;
        }
        setNaming({
          title: copy ? "Duplicate" : "Rename",
          initial: row.design.name + (copy ? " copy" : ""),
          apply: async (name) => {
            const design = { ...row.design, name };
            const result = copy
              ? await api<Saved>(path + "/duplicate", "POST", {
                  revision: row.revision,
                  name,
                })
              : await api<Saved>(path, "PUT", {
                  design,
                  revision: row.revision,
                });
            savedNotice(result);
            if (!copy && selected && !work.history)
              setWork({ ...work, saved: result, design: result.design });
          },
        });
        break;
      }
      case "archive":
      case "favorite": {
        const archive = action === "archive";
        if (archive && selected && work.dirty) {
          setFailure("Save the open changes before archiving this design.");
          return;
        }
        run(async () => {
          await api(
            archive ? path : path + "/favorite",
            "PATCH",
            archive
              ? { archived: !row.archived, revision: row.revision }
              : { favorite: !row.favorite },
          );
          refreshLibrary();
          if (archive) {
            if (selected) setWork(undefined);
            setNotice(row.archived ? "Design restored" : "Design archived");
          }
        });
      }
    }
  }
  function importFile(file: File) {
    guard(() =>
      run(async () => {
        if (file.size > 8 * 1024 * 1024)
          throw new Error("Choose a JSON file up to 8 MB.");
        let payload: unknown;
        try {
          payload = JSON.parse(await file.text());
        } catch {
          throw new Error("Choose a valid Carton Studio JSON file.");
        }
        if (new Blob([JSON.stringify(payload)]).size > 2_800_299)
          throw new Error(
            "This design exceeds the PrintersHero JSON import limit (2.8 MB).",
          );
        const row = await api<Saved>("import", "POST", payload);
        refreshLibrary();
        open(row);
      }),
    );
  }
  const readOnly = viewer || !!work?.history || !!work?.saved?.archived;
  return (
    <>
      <div
        className="ui-frame"
        aria-busy={busy}
        ref={(node) => {
          if (node) node.inert = busy;
        }}
      >
        <TopBar
          route={route}
          focus={focus}
          onFocus={onFocus}
          navigate={navigate}
          resume={!!work && route !== "designer"}
          recover={
            drafts.pending ? () => guard(() => drafts.setShow(true)) : undefined
          }
        />
        <div className="ui-route">
          {route === "finder" && (
            <Suspense fallback={<Loading />}>
              <Finder
                cache={finder}
                user={user}
                orderId={orderId}
                settings={defaults}
                boards={boardList.filter((m) => m.active)}
                readOnly={viewer}
                open={(design, unit, packInfo) =>
                  guard(() => {
                    drafts.clear();
                    setWork({
                      saved: null,
                      design,
                      unit,
                      dirty: true,
                      packInfo,
                      initialGrid: design.optimization ? undefined : design,
                    });
                    setRoute("designer");
                  })
                }
              />
            </Suspense>
          )}
          {route === "catalog" && (
            <Catalog
              key={catalogId}
              quick={quick}
              readOnly={viewer}
              onSelect={start}
              onResume={work ? () => navigate("designer") : undefined}
            />
          )}
          {route === "designer" && work && (
            <Suspense fallback={<Loading />}>
              <Designer
                key={work.history ? work.saved?.revision : "edit"}
                {...work}
                shippingDefaults={defaults.shipping}
                orderId={orderId}
                canLink={!viewer}
                readOnly={readOnly}
                busy={busy}
                onChange={(design) => {
                  const old = work.design.material,
                    b = design.material;
                  const changed =
                    old.id !== b.id ||
                    old.sheetWidth !== b.sheetWidth ||
                    old.sheetHeight !== b.sheetHeight ||
                    old.caliper !== b.caliper ||
                    old.weight !== b.weight;
                  const packInfo =
                    work.design.packing && !design.packing
                      ? undefined
                      : changed && work.packInfo
                        ? {
                            ...work.packInfo,
                            load: {
                              ...work.packInfo.load,
                              sheetWeight: undefined,
                            },
                          }
                        : work.packInfo;
                  setWork({ ...work, design, packInfo, dirty: true });
                }}
                onUnit={(unit) => setWork({ ...work, unit })}
                materials={boardList}
                onSave={onSave}
                onHistory={() => setHistory(work.saved?.id ?? "")}
                onCatalog={() => navigate("catalog")}
              />
            </Suspense>
          )}
          {(route === "library" ||
            route === "recent" ||
            route === "favorites") && (
            <Library
              key={route}
              api={api}
              readOnly={viewer}
              boards={boardList.map((m) => m.name)}
              recent={route === "recent"}
              favorites={route === "favorites"}
              prefix={prefix}
              unit={defaults.unit}
              onAction={libraryAction}
              onNew={() => navigate("catalog")}
              onImport={importFile}
            />
          )}
          {route === "materials" && (
            <Materials
              prefix={prefix}
              materials={boardList}
              readOnly={user.role !== "admin"}
              unit={defaults.unit}
              save={async (material, create) => {
                await api(
                  create ? "materials" : "materials/" + material.id,
                  create ? "POST" : "PUT",
                  material,
                );
                await materials.refetch();
                setNotice("Material saved");
              }}
            />
          )}
          {route === "settings" && (
            <Preferences
              accessControl={accessControl}
              key={JSON.stringify(defaults)}
              readOnly={user.role !== "admin"}
              organization={user.organization}
              settings={defaults}
              save={async (value) => {
                await api("settings", "PUT", value);
                await settings.refetch();
                setNotice("Settings saved");
              }}
            />
          )}
        </div>
      </div>
      {draft && (!designId || opened.current) && (
        <Modal
          title="Recover unsaved work?"
          close={() => drafts.setShow(false)}
        >
          <p>
            This browser has unsaved changes to <b>{draft.design.name}</b> from{" "}
            {new Date(draft.timestamp).toLocaleString()}.
          </p>
          <div className="ui-foot">
            <button
              className="ui-btn"
              disabled={busy}
              onClick={() => drafts.remove(draft)}
            >
              Discard
            </button>
            <button
              className="ui-btn ui-primary"
              disabled={busy}
              onClick={() => recover(draft)}
            >
              Recover
            </button>
          </div>
        </Modal>
      )}
      {replace && (
        <Modal
          title="Replace unsaved design?"
          close={() => setReplace(undefined)}
        >
          <p>
            There are unsaved changes to {work?.design.name}. Opening another
            design will discard them.
          </p>
          <div className="ui-foot">
            <button
              className="ui-btn"
              onClick={() => {
                setReplace(undefined);
                setRoute("designer");
              }}
            >
              Return to design
            </button>
            <button
              className="ui-btn ui-primary"
              onClick={() => {
                setReplace(undefined);
                replace();
              }}
            >
              Discard changes
            </button>
          </div>
        </Modal>
      )}
      {history && (
        <HistoryDialog
          prefix={prefix}
          id={history}
          api={api}
          unit={defaults.unit}
          readOnly={viewer}
          onClose={() => setHistory("")}
          onOpen={(revision) => {
            setHistory("");
            guard(() =>
              run(async () =>
                open(
                  await api<Saved>(
                    "designs/" + history + "/history/" + revision,
                  ),
                  true,
                ),
              ),
            );
          }}
          onRestore={(source, revision) => {
            setHistory("");
            guard(() =>
              run(async () => {
                const row = await api<Saved>(
                  "designs/" + history + "/restore",
                  "POST",
                  { revision, source },
                );
                refreshLibrary();
                open(row);
              }),
            );
          }}
        />
      )}
      {naming && (
        <NameDialog naming={naming} close={() => setNaming(undefined)} />
      )}
      {failure && (
        <Modal title="Unable to complete action" close={() => setFailure("")}>
          <Failure message={failure} />
        </Modal>
      )}
      {(notice || storageIssue || busy) && (
        <div className="ui-toast" role="status">
          {busy
            ? "Working…"
            : storageIssue
              ? "Draft recovery is unavailable. Save changes before leaving."
              : notice}
          {!busy && (
            <button
              aria-label="Dismiss"
              onClick={() => {
                drafts.dismiss();
                setNotice("");
              }}
            >
              <X size={15} />
            </button>
          )}
        </div>
      )}
    </>
  );
}
