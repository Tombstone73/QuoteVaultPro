import type { OrderNavigationBatch } from "@shared/orderNavigationDiagnostics";

type Step = OrderNavigationBatch["events"][number];
type Phase = Step["phase"];
type RecordStep = (phase: Phase, control?: Step["control"], targetTab?: number) => void;
declare const __PH_FRONTEND_SHA__: string;
const tabs = '[role="tablist"][aria-label="Open workspaces"] [role="tab"]';
const noop: RecordStep = () => {};
let record: RecordStep = noop;
let scopeKey = "";
let stop = () => {};

function route(): Step["path"] {
  const path = window.location.pathname.replace(/\/+$/, "");
  if (path === "/orders" || path === "/quotes" || path === "/customers") return path;
  if (/^\/orders\/[^/]+/.test(path)) return "/orders/:id";
  if (/^\/quotes\/[^/]+/.test(path)) return "/quotes/:id";
  if (/^\/customers\/[^/]+/.test(path)) return "/customers/:id";
  return "other";
}

function build() {
  if (typeof __PH_FRONTEND_SHA__ === "string" && /^[a-f0-9]{7,40}$/.test(__PH_FRONTEND_SHA__)) return __PH_FRONTEND_SHA__;
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  return script?.src.match(/\/(index-[\w-]{6,24})\.js(?:\?|$)/)?.[1] ?? "local";
}

// A single staff shell owns the trace. Unmount or tenant change disarms it.
export function bindOrderTrace(key: string) {
  scopeKey = key;
  return () => { stop(); scopeKey = ""; };
}

export function navigationStep(phase: Phase, targetTab?: number) {
  record(phase, undefined, targetTab !== undefined && targetTab >= 0 ? targetTab : undefined);
}

export function startOrderTrace(operation: OrderNavigationBatch["operation"]): RecordStep {
  if (!scopeKey || route() !== "/orders/:id") return noop;
  try {
    stop();
    const key = "ph.order-navigation.v1:" + scopeKey;
    const batch: OrderNavigationBatch = { operation, build: build(), correlationId: crypto.randomUUID(), startedAt: Date.now(), events: [] };
    let timer: number | undefined;
    let after: number | undefined;
    let delivered = 0;
    let sends = 0;
    const flush = () => {
      try {
        if (delivered === batch.events.length || sends >= 8) return;
        sends++;
        delivered = batch.events.length;
        const body = JSON.stringify(batch);
        void import("@/lib/queryClient").then(({ apiFetch }) => apiFetch("/api/orders/navigation-diagnostics", {
          method: "POST", keepalive: true, headers: { "Content-Type": "application/json" },
          body,
        })).catch(() => {});
      } catch { /* Diagnostics must never affect the operation. */ }
    };
    const append: RecordStep = (phase, control, targetTab) => {
      try {
        const ms = Date.now() - batch.startedAt;
        if (record !== append || ms < 0 || ms > 120000 || batch.events.length >= 32) return;
        const buttons = Array.from(document.querySelectorAll<HTMLElement>(tabs));
        const selectedTab = buttons.findIndex(el => el.getAttribute("aria-selected") === "true");
        const dialogs = Array.from(document.querySelectorAll('dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]'));
        const visible = dialogs.some(el => el.getClientRects().length && getComputedStyle(el).visibility !== "hidden" && !el.closest('[inert],[aria-hidden="true"]'));
        batch.events.push({ ms, phase, control, targetTab, selectedTab, path: route(),
          dialog: visible ? "visible" : dialogs.length ? "hidden" : "none",
          pointerLock: getComputedStyle(document.body).pointerEvents === "none",
          inert: !!buttons[targetTab ?? selectedTab]?.closest("[inert]"),
          dirty: !!buttons[selectedTab]?.title.endsWith("unsaved changes"),
        });
        // Synchronous backup survives termination even before pagehide or a network flush.
        try {
          const saved = JSON.parse(localStorage.getItem(key) ?? "[]") as OrderNavigationBatch[];
          const prior = Array.isArray(saved) ? saved.filter(s => s?.correlationId !== batch.correlationId && Date.now() - s?.startedAt < 86400000) : [];
          localStorage.setItem(key, JSON.stringify([batch, ...prior.slice(0, 4)]));
        } catch { /* Storage can be disabled. */ }
        if (phase === "hide") flush();
        else if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; flush(); }, 200);
      } catch { /* Best effort only. */ }
    };
    const capture = (event: MouseEvent | KeyboardEvent) => {
      try {
        if (event instanceof KeyboardEvent && !["Enter", " "].includes(event.key)) return;
        const el = event.target instanceof Element ? event.target : null;
        const tab = el?.closest(tabs);
        const buttons = Array.from(document.querySelectorAll(tabs));
        // Also identify the intended tab underneath an overlay, without storing coordinates.
        const index = tab ? buttons.indexOf(tab) : event instanceof MouseEvent ? buttons.findIndex(button => {
          const r = button.getBoundingClientRect();
          return event.clientX >= r.left && event.clientX < r.right && event.clientY >= r.top && event.clientY < r.bottom;
        }) : -1;
        const sidebar = el?.closest("aside a");
        if (index < 0 && !sidebar) return;
        const control = tab ? "tab" : sidebar ? "sidebar" : el?.closest('[role="dialog"],[role="alertdialog"]') ? "dialog" : el?.closest("button") ? "button" : "other";
        append(event.type === "pointerdown" ? "pointer" : event.type === "keydown" ? "keyboard" : "click", control, index < 0 ? undefined : index);
        window.clearTimeout(after);
        after = window.setTimeout(() => append("after"), 800);
      } catch { /* Never prevent or modify input. */ }
    };
    const hide = () => append("hide");
    record = append;
    const expiry = window.setTimeout(() => dispose(), 120000);
    const dispose = () => {
      window.clearTimeout(timer);
      window.clearTimeout(after);
      window.clearTimeout(expiry);
      window.removeEventListener("pointerdown", capture, true);
      window.removeEventListener("click", capture, true);
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("pagehide", hide);
      record = noop;
      stop = () => {};
    };
    stop = dispose;
    window.addEventListener("pointerdown", capture, true);
    window.addEventListener("click", capture, true);
    window.addEventListener("keydown", capture, true);
    window.addEventListener("pagehide", hide);
    append("start");
    return append;
  } catch { return noop; }
}
