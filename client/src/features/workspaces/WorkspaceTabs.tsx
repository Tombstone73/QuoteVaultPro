import React, { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPath, resolvePath, useLocation, useNavigate, useNavigationType, useOutlet, UNSAFE_LocationContext, UNSAFE_NavigationContext, type Location, type NavigateOptions, type To } from "react-router-dom";
import { bindOrderTrace, navigationStep } from "@/lib/orderNavigationTrace";
import { Plus, X, FileText, ShoppingCart, Building2, ClipboardList, PanelTop } from "lucide-react";
import { WorkspaceBoundary, type WorkspaceRoute } from "@/contexts/WorkspaceContext";
import { NavigationGuardContext } from "@/contexts/navigationGuardRegistration";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { WorkspaceTitleContext } from "./WorkspaceTitle";
import { WorkspaceLegacyNavigation } from "./WorkspaceLegacyNavigation";
import { matchWorkspaceRoute, workspacePathname, type WorkspaceMatch } from "./workspaceRoutes";
import { isWorkspaceShellPath, readWorkspace, workspaceStorageKey, writeWorkspace, type WorkspaceScope } from './workspacePersistence';
import { workspaceRouteTitle } from "./workspaceTitles";
import { WorkspaceLinkActions, WorkspaceLinkPathContext } from "./WorkspaceLinkActions";

const HISTORY_KEY = "titanWorkspaceId";
type PageOwner = { id: string; pageKey: string };
type Entry = PageOwner & { savedFrom?: string; match: WorkspaceMatch | null; route: WorkspaceRoute; navigationType: ReturnType<typeof useNavigationType>; title: string; outlet: React.ReactNode };
type TabsContextValue = {
  entries: Entry[]; activeId: string | null;
  activate: (entry: Entry) => void; close: (entry: Entry) => void;
  openNew: (family: "order" | "quote" | "navigation") => void;
  navigateOwner: (entry: PageOwner, to: To | number, options?: NavigateOptions) => void;
  updateTitle: (entry: PageOwner, title: string) => void;
};
const TabsContext = createContext<TabsContextValue | null>(null);
const historyState = (state: unknown, id: string) => ({ ...(state && typeof state === "object" ? state : {}), [HISTORY_KEY]: id });
const historyId = (location: Location): string | undefined => {
  const id: unknown = location.state?.[HISTORY_KEY];
  return typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id) ? id : undefined;
};
const pathOf = createPath;
const noSubscription = () => () => {};
const samePage = (entry: Entry, pathname: string, match = matchWorkspaceRoute(pathname)) =>
  match && entry.match
    ? match.family === entry.match.family && match.recordKey === entry.match.recordKey
    : workspacePathname(entry.route.location.pathname) === workspacePathname(pathname);
const browserIndex = (location: Location) => {
  const state = window.history.state;
  return (state?.key ?? "default") === location.key && pathOf(window.location) === pathOf(location) &&
    Number.isInteger(state?.idx) ? state.idx as number : null;
};

/** Editors remain in memory; only user/tenant-scoped route identities survive refresh. */
export function WorkspaceTabsProvider({ children, scope, landingPath }: {
  children: React.ReactNode;
  scope?: WorkspaceScope;
  landingPath?: string;
}) {
  const location = useLocation(), navigate = useNavigate();
  const navigationType = useNavigationType(), outlet = useOutlet();
  const outletRef = useRef(outlet); outletRef.current = outlet;
  const guards = useContext(NavigationGuardContext);
  const staff = scope?.kind !== "portal";
  const matchesWorkspace = useContext(WorkspaceLinkPathContext);
  const [restored] = useState(() => { try { return scope ? readWorkspace(localStorage, scope) : null; } catch { return null; } });
  const [entries, setEntries] = useState<Entry[]>(() => restored?.tabs.map((tab,index) => {
    const match = matchWorkspaceRoute(tab.pathname);
    const key = `restored-${tab.id}`;
    return {
      id: tab.id, pageKey: key, match, route: { location: { pathname: tab.pathname, search: "", hash: "", state: historyState(null, tab.id), key }, params: match?.params },
      navigationType: "POP" as ReturnType<typeof useNavigationType>,
      title: workspaceRouteTitle(tab.pathname, match, () => restored.tabs.slice(0, index + 1).filter(item => {
        const candidate = matchWorkspaceRoute(item.pathname);
        return candidate?.family === match?.family && candidate?.isNew;
      }).length),
      outlet: null,
    };
  }) ?? []);
  const entriesRef = useRef(entries); entriesRef.current = entries;
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeRef = useRef(activeId); activeRef.current = activeId;
  const sequence = useRef({order:restored?.tabs.filter(tab=>matchWorkspaceRoute(tab.pathname)?.family === "order" && matchWorkspaceRoute(tab.pathname)?.isNew).length ?? 0,quote:restored?.tabs.filter(tab=>matchWorkspaceRoute(tab.pathname)?.family === "quote" && matchWorkspaceRoute(tab.pathname)?.isNew).length ?? 0});
  const historyOwners = useRef(new Map<string, string>());
  const initialRoute = useRef(true);
  const committedIndex = useRef<number | null>(null);
  const departurePop = useRef<{ key: string; restoredKey: string; allowed: boolean; restored: boolean; resume: () => void } | null>(null);
  const storageKey = scope ? workspaceStorageKey(scope) : undefined;
  useLayoutEffect(() => staff && storageKey ? bindOrderTrace(storageKey) : undefined, [staff, storageKey]);
  useLayoutEffect(() => { navigationStep("route"); }, [location.pathname, activeId]);
  const write = useCallback((update: (previous: Entry[]) => Entry[]) => {
    const next = update(entriesRef.current);
    entriesRef.current = next;
    setEntries(next);
  }, []);

  useLayoutEffect(() => {
    const pathname = workspacePathname(location.pathname);
    const match = matchWorkspaceRoute(pathname);
    const requested = historyId(location);
    const previous = entriesRef.current;
    const active = previous.find(entry => entry.id === activeRef.current);
    const ownerId = requested ?? historyOwners.current.get(location.key);
    const owner = previous.find(entry => entry.id === ownerId);
    const ownsPage = (entry: Entry) => samePage(entry, pathname, match);
    const restoredMatch = initialRoute.current
      ? previous.find(entry => entry.id === restored?.activeId && ownsPage(entry)) ?? previous.find(ownsPage) : undefined;
    const explicitNew = navigationType !== "POP" && requested && !owner;
    const existing = explicitNew ? undefined : owner ?? restoredMatch ??
      (staff ? active : previous.find(ownsPage));
    const keepPage = existing && ownsPage(existing);
    const index = browserIndex(location);

    // A departure dialog is asynchronous. Restore the current history entry
    // before showing it, and replay the requested POP once if staff proceed.
    const pendingPop = departurePop.current;
    const approvedPop = pendingPop?.allowed && location.key === pendingPop.key;
    if (approvedPop) departurePop.current = null;
    if (pendingPop && location.key === pendingPop.restoredKey) {
      pendingPop.restored = true;
      if (pendingPop.allowed) pendingPop.resume();
    }
    if (staff && navigationType === "POP" && active && (existing?.id !== active.id || !keepPage) && !approvedPop
      && guards?.hasDepartureGuard?.(active.id) && guards.requestExit && !departurePop.current) {
      const previousIndex = committedIndex.current;
      const delta = index !== null && previousIndex !== null && index !== previousIndex ? index - previousIndex : null;
      const target = pathOf(location);
      const targetState = location.state;
      const departure = { key: location.key, restoredKey: active.route.location.key, allowed: false, restored: false,
        resume: () => delta === null ? navigate(target, { replace: true, state: targetState }) : navigate(delta) };
      departurePop.current = departure;
      if (delta !== null) navigate(-delta);
      else navigate(pathOf(active.route.location), { replace: true, state: historyState(active.route.location.state, active.id) });
      void Promise.resolve(guards.requestExit(active.id, target)).then(allowed => {
        if (departurePop.current !== departure) return;
        if (!allowed) { departurePop.current = null; return; }
        if (delta === null) { departurePop.current = null; departure.resume(); return; }
        departure.allowed = true;
        if (departure.restored) departure.resume();
      });
      return;
    }

    // BrowserRouter receives POP after the browser moves. Keep the mounted
    // editor and return to its history entry if the user cancels the exit.
    if (staff && navigationType === "POP" && existing && !keepPage && !approvedPop && guards?.isGuardActive(existing.id)) {
      let allowed = false;
      guards.guardedNavigate(pathOf(location), undefined, existing.id, () => { allowed = true; });
      if (!allowed) {
        const previousIndex = committedIndex.current;
        if (index !== null && previousIndex !== null && index !== previousIndex) navigate(previousIndex - index);
        else if (active) navigate(pathOf(active.route.location), { replace: true, state: historyState(active.route.location.state, active.id) });
        return;
      }
    }
    committedIndex.current = index;
    initialRoute.current = false;
    const id = existing?.id ?? (explicitNew ? requested : crypto.randomUUID());
    const continuesEditor = existing?.match?.isNew && existing.match.family === match?.family && location.state?.titanWorkspaceSaved === true;
    historyOwners.current.set(location.key, id);
    const route = { location, params: match?.params };
    const title = keepPage ? existing.title
      : continuesEditor && typeof location.state?.titanWorkspaceTitle === "string" ? location.state.titanWorkspaceTitle
      : workspaceRouteTitle(pathname, match, () => ++sequence.current[match?.family === "quote" ? "quote" : "order"]);
    const next = { id, pageKey: keepPage || continuesEditor ? existing.pageKey : crypto.randomUUID(),
      savedFrom: keepPage ? existing.savedFrom : location.state?.titanWorkspaceSaved === true ? existing?.pageKey : undefined,
      match, route, navigationType, outlet: match ? null : outletRef.current, title };
    // Keep the synchronous owner current while child redirects and layout effects run.
    activeRef.current = id;
    write(entries => existing ? entries.map(entry => entry.id === id ? next : entry) : [...entries, next]);
    setActiveId(id);
  }, [location, navigationType, write, guards, restored?.activeId, navigate, staff]);

  useEffect(() => {
    // Stamp direct URLs as well as in-app navigation so history can identify
    // its owner after a refresh, even when multiple tabs share a destination.
    const owner = entriesRef.current.find(entry =>
      entry.id === activeId && entry.route.location.key === location.key);
    if (owner && historyId(location) !== owner.id && browserIndex(location) !== null) {
      // Amend the current entry without firing navigation that can race a route redirect.
      const state = window.history.state;
      window.history.replaceState({ ...state, usr: historyState(state.usr, owner.id) }, "");
    }
  }, [activeId, location]);

  useLayoutEffect(() => {
    // The persisted general flag allows the same destination in independent staff tabs.
    try {
      if (scope) writeWorkspace(localStorage, scope, entries.map(entry => ({ id: entry.id, pathname: entry.route.location.pathname, general: staff })), activeId);
    } catch { /* Browser storage may be disabled. */ }
  }, [entries, activeId, storageKey]);

  const activate = useCallback((entry: Entry) => {
    if (activeRef.current === entry.id) return;
    navigationStep("navigate");
    navigate(pathOf(entry.route.location), { state: historyState(entry.route.location.state, entry.id), preventScrollReset: true });
  }, [navigate]);
  const afterExit = useCallback((entry: Entry, proceed: () => void, target?: string) => {
    navigationStep("guard");
    const allowed = guards?.requestExit?.(entry.id, target) ?? (!guards?.isGuardActive(entry.id) || window.confirm(`Leave ${entry.title}? Unsaved changes will be lost.`));
    const finish = (ok: boolean) => {
      navigationStep(ok ? "allowed" : "blocked");
      if (ok) proceed();
    };
    if (typeof allowed === "boolean") finish(allowed);
    else void Promise.resolve(allowed).then(finish);
  }, [guards]);
  const afterActiveDeparture = useCallback((proceed: () => void) => {
    const active = entriesRef.current.find(entry => entry.id === activeRef.current);
    if (active && guards?.hasDepartureGuard?.(active.id)) afterExit(active, proceed);
    else proceed();
  }, [afterExit, guards]);
  const switchTab = useCallback((entry: Entry) => {
    navigationStep("tab-handler", entriesRef.current.indexOf(entry));
    if (activeRef.current !== entry.id) afterActiveDeparture(() => activate(entry));
  }, [activate, afterActiveDeparture]);
  const close = useCallback((entry: Entry) => {
    const proceed = () => {
      const before = entriesRef.current, index = before.findIndex(candidate => candidate.id === entry.id);
      if (index < 0) return;
      const remaining = before.filter(candidate => candidate.id !== entry.id);
      write(() => remaining);
      if (activeRef.current === entry.id) {
        const next = remaining[Math.min(index, remaining.length - 1)];
        if (next) activate(next);
        else navigate(landingPath ?? (entry.match?.family === "customer" ? "/customers" : entry.match?.family === "quote" ? "/quotes" :
          entry.match?.family === "purchase-order" ? "/purchase-orders" : "/orders"), { replace: true });
      }
    };
    afterExit(entry, proceed);
  }, [afterExit, activate, landingPath, navigate, write]);
  const openNew = useCallback((family: "order" | "quote" | "navigation") => {
    afterActiveDeparture(() => navigate(family === "navigation" ? landingPath ?? "/orders" :
      `/${family === "order" ? "orders" : "quotes"}/new`, { state: historyState(null, crypto.randomUUID()) }));
  }, [afterActiveDeparture, landingPath, navigate]);
  const openLink = useCallback((path: To) => {
    const destination = resolvePath(path);
    const match = matchWorkspaceRoute(destination.pathname);
    // The originating tab remains available. Repeated requests select a
    // matching separate tab, except when explicitly creating a new draft.
    const existing = !match?.isNew && entriesRef.current.find(entry =>
      entry.id !== activeRef.current &&
      workspacePathname(entry.route.location.pathname) === workspacePathname(destination.pathname) &&
      entry.route.location.search === destination.search && entry.route.location.hash === destination.hash);
    if (existing) switchTab(existing);
    else afterActiveDeparture(() => navigate(path, { state: historyState(null, crypto.randomUUID()) }));
  }, [switchTab, navigate, afterActiveDeparture]);
  const navigateOwner = useCallback((entry: PageOwner, to: To | number, options?: NavigateOptions) => {
    const { id, pageKey } = entry;
    const currentOwner = () => entriesRef.current.find(candidate => candidate.id === id && candidate.pageKey === pageKey);
    const owner = currentOwner();
    if (!owner) return; // Ignore late navigation from a page that has been replaced or closed.
    if (typeof to === "number") { if (activeRef.current === id) navigate(to); return; }
    const path = resolvePath(to, owner.route.location.pathname);
    const match = matchWorkspaceRoute(path.pathname);
    const same = samePage(owner, path.pathname, match);
    const saved = options?.state?.titanWorkspaceSaved === true;
    const remainsInShell = staff ? matchesWorkspace(path.pathname) : isWorkspaceShellPath(path.pathname, "portal");
    const state = historyState(options?.state, id);
    if (activeRef.current === id) {
      const proceed = () => {
        const latest = entriesRef.current.find(candidate => candidate.id === id);
        if (activeRef.current === id && (currentOwner() || latest?.savedFrom === pageKey)) {
          navigationStep("navigate");
          navigate(createPath(path), { ...options, state: remainsInShell && (staff || same) ? state : options?.state });
        }
      };
      if (staff && !same && !saved && remainsInShell) afterExit(owner, proceed, createPath(path));
      else if (!remainsInShell && guards) guards.guardedNavigate(createPath(path), options, undefined, proceed);
      else proceed();
    } else if (saved && remainsInShell) {
      const continuesEditor = owner.match?.isNew && match?.family === owner.match.family;
      const title = options?.state?.titanWorkspaceTitle;
      const next = { ...owner, pageKey: continuesEditor ? pageKey : crypto.randomUUID(), match,
        title: typeof title === "string" ? title : workspaceRouteTitle(path.pathname, match, () => ++sequence.current[match?.family === "quote" ? "quote" : "order"]),
        route: { location: { ...path, state, key: owner.route.location.key }, params: match?.params }, outlet: null };
      // Background saves follow their own workspace without moving the foreground.
      write(previous => previous.map(candidate => candidate.id === id ? next : candidate));
    }
  }, [afterExit, guards, matchesWorkspace, navigate, staff, write]);
  const updateTitle = useCallback(({ id, pageKey }: PageOwner, title: string) => {
    if (entriesRef.current.some(entry => entry.id === id && entry.pageKey === pageKey && entry.title !== title)) {
      write(previous => previous.map(entry => entry.id === id ? { ...entry, title } : entry));
    }
  }, [write]);
  const navigateShell = useCallback((to: To | number, options?: NavigateOptions) => {
    const owner = entriesRef.current.find(entry => entry.id === activeRef.current);
    if (owner) navigateOwner(owner, to, options);
    else if (typeof to === "number") navigate(to);
    else navigate(to, options);
  }, [navigate, navigateOwner]);
  const guardedNavigation = useMemo(() => guards ? { ...guards, guardedNavigate: (
    to: string | number, options?: NavigateOptions, workspaceId?: string, navigation?: import("@/contexts/WorkspaceContext").WorkspaceNavigation,
  ) => {
    if (typeof to === "string" && /^[a-z]+:|^\/\//i.test(to)) {
      guards.guardedNavigate(to, options, workspaceId, navigation);
    } else if (navigation) void navigation(to, options);
    else if (staff || typeof to === "number" || isWorkspaceShellPath(resolvePath(to).pathname, scope?.kind)) navigateShell(to, options);
    else guards.guardedNavigate(to, options, workspaceId);
  } } : null, [guards, navigateShell, staff, scope?.kind]);
  return <TabsContext.Provider value={{ entries, activeId, activate: switchTab, close, openNew, navigateOwner, updateTitle }}>
    <NavigationGuardContext.Provider value={guardedNavigation}>
      {staff ? <WorkspaceNavigator navigate={navigateShell}>
        <WorkspaceLinkActions openInNewTab={openLink} navigate={navigateShell}>{children}</WorkspaceLinkActions>
      </WorkspaceNavigator> : children}
    </NavigationGuardContext.Provider>
  </TabsContext.Provider>;
}

function WorkspaceTab({ entry, active, activate, close }: { entry: Entry; active: boolean; activate: () => void; close: () => void }) {
  const guards = useContext(NavigationGuardContext);
  const dirty = useSyncExternalStore(guards?.subscribeGuards ?? noSubscription, () => guards?.isGuardActive(entry.id) ?? false);
  const Icon = entry.match?.family === "order" ? ShoppingCart : entry.match?.family === "quote" ? FileText :
    entry.match?.family === "customer" ? Building2 : entry.match?.family === "purchase-order" ? ClipboardList : PanelTop;
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const tab = button.current?.parentElement, list = tab?.parentElement;
    if (!active || !tab || !list) return;
    const bounds = tab.getBoundingClientRect(), viewport = list.getBoundingClientRect();
    if (bounds.left < viewport.left) list.scrollLeft += bounds.left - viewport.left;
    else if (bounds.right > viewport.right) list.scrollLeft += bounds.right - viewport.right;
  }, [active, entry.title]);
  return <div className={cn("flex h-9 min-w-0 shrink-0 items-center border-r border-border",
    active ? "border-b-2 border-b-primary bg-accent text-accent-foreground" : "bg-muted/40 text-muted-foreground")}>
    <button ref={button} type="button" role="tab" id={`tab-${entry.id}`} aria-selected={active} aria-controls={`panel-${entry.id}`}
      onClick={activate} title={`${entry.title}${dirty ? " — unsaved changes" : ""}`}
      className={cn("flex h-full min-w-0 max-w-60 items-center gap-1.5 px-3 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring", active && "font-semibold")}>
      <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true"/><span className="truncate">{entry.title}</span>
      {dirty && <span aria-label="Unsaved changes" className="shrink-0">●</span>}
    </button>
    <button type="button" aria-label={`Close ${entry.title}`} onClick={close} className="mr-1 rounded p-1 hover:bg-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"><X className="h-3.5 w-3.5" aria-hidden="true"/></button>
  </div>;
}

export function WorkspaceTabBar({ navigationOnly = false }: { navigationOnly?: boolean }) {
  const tabs = useContext(TabsContext);
  if (!tabs) return null;
  return <div className="flex h-9 min-h-9 min-w-0 items-center border-b border-border bg-muted/30" data-testid="workspace-tab-bar">
    <div role="tablist" aria-label="Open workspaces" className="flex min-w-0 flex-1 flex-nowrap overflow-x-auto overscroll-x-contain"
      onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        if (!(event.target instanceof HTMLElement) || event.target.getAttribute("role") !== "tab") return;
        const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
        event.preventDefault(); buttons[next]?.focus(); buttons[next]?.click();
      }}>
      {tabs.entries.map(entry => <WorkspaceTab key={entry.id} entry={entry} active={tabs.activeId === entry.id} activate={() => tabs.activate(entry)} close={() => tabs.close(entry)}/>)}
    </div>
    {!navigationOnly && <div role="group" aria-label="New workspaces" className="flex shrink-0 items-center gap-1 px-1">
      {([ ["order", "Order"], ["quote", "Quote"], ["navigation", "Tab"] ] as const).map(([family, label]) =>
        <Button key={family} type="button" size="sm" className="h-8 gap-1 px-2 text-xs" aria-label={`New ${label === "Tab" ? "navigation tab" : label}`} onClick={() => tabs.openNew(family)}>
          <Plus className="h-3.5 w-3.5" aria-hidden="true"/>{label}
        </Button>)}
    </div>}
  </div>;
}

export function WorkspacePanels({ renderEditor, wrapOutlet, scrollMode = "contained", children }: {
  renderEditor?: () => React.ReactNode;
  wrapOutlet?: (outlet: React.ReactNode, pathname: string) => React.ReactNode;
  scrollMode?: "document" | "contained";
  children?: React.ReactNode;
}) {
  const tabs = useContext(TabsContext);
  if (!tabs) return null;
  return <>
    {tabs.entries.map(entry => {
      const active = tabs.activeId === entry.id;
      const outlet = entry.outlet ?? (active ? children : null);
      return <WorkspaceBoundary key={entry.id} workspaceId={entry.id} active={active}
        id={"panel-" + entry.id} role="tabpanel" aria-labelledby={"tab-" + entry.id} tabIndex={0}
        route={entry.route} onNavigate={(to, options) => tabs.navigateOwner(entry, to, options)} scrollMode={scrollMode}
        className="min-h-0 min-w-0 flex-1 overscroll-contain outline-none">
        <WorkspaceRouteScope key={entry.pageKey} entry={entry} navigateOwner={tabs.navigateOwner} updateTitle={tabs.updateTitle}>
          {entry.match && renderEditor ? renderEditor() : wrapOutlet && outlet ? wrapOutlet(outlet, workspacePathname(entry.route.location.pathname)) : outlet}
        </WorkspaceRouteScope>
      </WorkspaceBoundary>;
    })}
  </>;
}

/** Reuse the application's matched outlet, with its own location and navigator.
 * No second route table/router, and inactive pages cannot navigate another tab. */
function WorkspaceRouteScope({ entry, navigateOwner, updateTitle, children }: {
  entry: Entry; navigateOwner: TabsContextValue["navigateOwner"]; updateTitle: TabsContextValue["updateTitle"]; children: React.ReactNode;
}) {
  const { id, pageKey } = entry;
  const navigate = useCallback((to: To | number, options?: NavigateOptions) => navigateOwner({ id, pageKey }, to, options), [id, pageKey, navigateOwner]);
  const publishTitle = useCallback((ownerId: string, title: string) => {
    if (ownerId === id) updateTitle({ id, pageKey }, title);
  }, [id, pageKey, updateTitle]);
  return <WorkspaceNavigator navigate={navigate}>
    <UNSAFE_LocationContext.Provider value={{ navigationType: entry.navigationType, location: entry.route.location }}>
      <WorkspaceTitleContext.Provider value={publishTitle}>
        <WorkspaceLegacyNavigation>{children}</WorkspaceLegacyNavigation>
      </WorkspaceTitleContext.Provider>
    </UNSAFE_LocationContext.Provider>
  </WorkspaceNavigator>;
}

function WorkspaceNavigator({ navigate, children }: { navigate: (to: To | number, options?: NavigateOptions) => void; children: React.ReactNode }) {
  const navigation = useContext(UNSAFE_NavigationContext);
  const navigator = useMemo(() => ({ ...navigation.navigator,
    push: (to: To, state?: unknown, options?: NavigateOptions) => navigate(to, { ...options, state }),
    replace: (to: To, state?: unknown, options?: NavigateOptions) => navigate(to, { ...options, state, replace: true }),
    go: (delta: number) => navigate(delta),
  }), [navigation.navigator, navigate]);
  return <UNSAFE_NavigationContext.Provider value={{ ...navigation, navigator }}>{children}</UNSAFE_NavigationContext.Provider>;
}
