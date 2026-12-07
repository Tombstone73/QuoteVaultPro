import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { APP_IDLE_TIMEOUT_MS, useAutomaticPolling } from "./useAutomaticPolling";

let visible = true;
let roots: Root[] = [];
let hosts: HTMLElement[] = [];
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const version = (host: HTMLElement) => Number(host.textContent?.split(":")[1]);

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  hosts.push(host);
  act(() => root.render(<Probe />));
  return host;
}

function Probe() {
  const { allowed, wakeVersion } = useAutomaticPolling();
  return <span>{`${allowed}:${wakeVersion}`}</span>;
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-12-07T15:00:00Z"));
  visible = true;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" });
  roots = [];
  hosts = [];
});

afterEach(() => {
  act(() => roots.forEach(root => root.unmount()));
  hosts.forEach(host => host.remove());
  jest.useRealTimers();
});

test("three mounted views share one local timer and sleep after ten minutes", () => {
  const windows = [mount(), mount(), mount()];
  const initial = version(windows[0]);
  expect(jest.getTimerCount()).toBe(1);
  expect(windows.map(host => host.textContent)).toEqual(Array(3).fill(`true:${initial}`));
  act(() => jest.advanceTimersByTime(APP_IDLE_TIMEOUT_MS));
  expect(windows.map(host => host.textContent)).toEqual(Array(3).fill(`false:${initial}`));
  expect(jest.getTimerCount()).toBe(0);
});

test("real activity wakes once; background work cannot extend the deadline", () => {
  const host = mount();
  const initial = version(host);
  act(() => jest.advanceTimersByTime(APP_IDLE_TIMEOUT_MS - 2_000));
  act(() => document.dispatchEvent(new KeyboardEvent("keydown")));
  act(() => jest.advanceTimersByTime(3_000));
  expect(host.textContent).toBe(`true:${initial}`);
  act(() => jest.advanceTimersByTime(APP_IDLE_TIMEOUT_MS - 3_000));
  expect(host.textContent).toBe(`false:${initial}`);
  act(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(host.textContent).toBe(`true:${initial + 1}`);
});

test("hidden tabs sleep immediately and resume without a page reload", () => {
  const host = mount();
  const initial = version(host);
  visible = false;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(host.textContent).toBe(`false:${initial}`);
  expect(jest.getTimerCount()).toBe(0);
  visible = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(host.textContent).toBe(`true:${initial + 1}`);
});
