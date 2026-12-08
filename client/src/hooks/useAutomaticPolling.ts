import { useSyncExternalStore } from "react";

declare const __APP_IDLE_TIMEOUT_MS__: string;
const DEFAULT_IDLE_MS = 10 * 60_000;
const configuredIdleMs = Number(typeof __APP_IDLE_TIMEOUT_MS__ === "undefined" ? "" : __APP_IDLE_TIMEOUT_MS__);
export const APP_IDLE_TIMEOUT_MS = Number.isFinite(configuredIdleMs) && configuredIdleMs > 0
  ? configuredIdleMs : DEFAULT_IDLE_MS;

type PollingState = { allowed: boolean; wakeVersion: number };
const serverState: PollingState = { allowed: true, wakeVersion: 0 };
let state: PollingState = serverState;
let lastActivity = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let lastTrackedActivity = 0;
const subscribers = new Set<() => void>();

function publish(allowed: boolean) {
  if (state.allowed === allowed) return;
  state = { allowed, wakeVersion: state.wakeVersion + (allowed ? 1 : 0) };
  subscribers.forEach(listener => listener());
}

function scheduleIdle() {
  if (timer) clearTimeout(timer);
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  timer = setTimeout(() => {
    timer = undefined;
    if (Date.now() - lastActivity >= APP_IDLE_TIMEOUT_MS) publish(false);
    else scheduleIdle();
  }, Math.max(0, lastActivity + APP_IDLE_TIMEOUT_MS - Date.now()));
}

function recordActivity() {
  if (typeof document === "undefined" || document.visibilityState !== "visible") return;
  const now = Date.now();
  // Pointer movement and scrolling may fire many times per second. A wake is
  // immediate; subsequent activity updates only the local deadline.
  if (state.allowed && now - lastTrackedActivity < 1_000) return;
  lastTrackedActivity = now;
  lastActivity = now;
  publish(true);
  scheduleIdle();
}

function onVisibilityChange() {
  if (document.visibilityState === "visible") recordActivity();
  else {
    if (timer) clearTimeout(timer);
    timer = undefined;
    publish(false);
  }
}

function start() {
  lastActivity = Date.now();
  lastTrackedActivity = lastActivity;
  publish(document.visibilityState === "visible");
  if (state.allowed) scheduleIdle();
  document.addEventListener("pointerdown", recordActivity, { passive: true });
  document.addEventListener("pointermove", recordActivity, { passive: true });
  document.addEventListener("keydown", recordActivity);
  document.addEventListener("touchstart", recordActivity, { passive: true });
  document.addEventListener("scroll", recordActivity, { passive: true, capture: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("focus", recordActivity);
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = undefined;
  document.removeEventListener("pointerdown", recordActivity);
  document.removeEventListener("pointermove", recordActivity);
  document.removeEventListener("keydown", recordActivity);
  document.removeEventListener("touchstart", recordActivity);
  document.removeEventListener("scroll", recordActivity, true);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("focus", recordActivity);
}

function subscribe(listener: () => void) {
  if (subscribers.size === 0 && typeof document !== "undefined") start();
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
    if (subscribers.size === 0 && typeof document !== "undefined") stop();
  };
}

/** Shared, client-only activity signal. It never fetches or changes cached data. */
export function useAutomaticPolling(): PollingState {
  return useSyncExternalStore(subscribe, () => state, () => serverState);
}
