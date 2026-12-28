import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { apiFetch } from "@/lib/queryClient";
import { PrintBridgeRecovery, printAgentConnected } from "./PrintBridgeRecovery";

jest.mock("@/lib/queryClient", () => ({ apiFetch: jest.fn() }));
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path }));

const target = { id: "ship-1", name: "Shipping", machineLabel: "SHIPPING-PC", status: "active" };
const at = Date.parse("2026-01-30T12:00:00Z");
const connected = (id: string, reportedAt: number) => ({
  ...target, id, connectionHealth: { state: "connected" as const, error: null, reportedAt: new Date(reportedAt).toISOString() },
});

let host: HTMLDivElement, root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  jest.useFakeTimers().setSystemTime(at);
  jest.mocked(apiFetch).mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); jest.useRealTimers(); });

function open() {
  act(() => root.render(<PrintBridgeRecovery agent={target} />));
  act(() => host.querySelector("button")!.click());
  return document.querySelector('[role="dialog"]')!;
}
function reply(agents: unknown[]) {
  return { ok: true, json: async () => ({ data: agents }) } as Response;
}
async function launch(dialog: Element) {
  const link = dialog.querySelector<HTMLAnchorElement>('a[href="printershero-print://start"]')!;
  expect(link.textContent).toBe("Start Print Agent");
  link.addEventListener("click", event => event.preventDefault());
  await act(async () => { link.click(); });
}

test("start is local and confirms only a fresh connection from the intended workstation", async () => {
  jest.mocked(apiFetch)
    .mockResolvedValueOnce(reply([connected("other", at), connected(target.id, at - 30_000)]))
    .mockResolvedValueOnce(reply([connected(target.id, at + 3_000)]));
  const dialog = open();
  expect(dialog.textContent).toContain("SHIPPING-PC");
  expect(dialog.textContent).not.toMatch(/PowerShell|scheduled task/i);
  await launch(dialog);
  expect(dialog.textContent).toContain("Windows may ask");
  expect(dialog.textContent).not.toContain("Your workstation is ready to print.");
  await act(async () => { await jest.advanceTimersByTimeAsync(3_000); });
  expect(dialog.textContent).toContain("Print Agent Connected");
  expect(apiFetch).toHaveBeenLastCalledWith("/api/local-bridge/admin/agents", expect.objectContaining({ cache: "no-store" }));
});

test("a declined or unavailable local launch times out with Start menu help", async () => {
  jest.mocked(apiFetch).mockResolvedValue(reply([connected("other", at)]));
  const dialog = open();
  await launch(dialog);
  await act(async () => { await jest.advanceTimersByTimeAsync(51_000); });
  expect(dialog.textContent).toContain("Windows Start menu");
  expect(dialog.textContent).toContain("Try Again");
  expect(dialog.textContent).not.toContain("Your workstation is ready to print.");
  const count = jest.mocked(apiFetch).mock.calls.length;
  await act(async () => { await jest.advanceTimersByTimeAsync(10_000); });
  expect(apiFetch).toHaveBeenCalledTimes(count);
});

test("connection rejects stale, revoked and legacy agents without current status", () => {
  expect(printAgentConnected(connected(target.id, at - 91_000), 0, at)).toBe(false);
  expect(printAgentConnected({ ...connected(target.id, at), status: "revoked" }, 0, at)).toBe(false);
  expect(printAgentConnected(target, 0, at)).toBe(false);
});
