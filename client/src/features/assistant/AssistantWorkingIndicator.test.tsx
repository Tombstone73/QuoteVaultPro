import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, jest, test } from "@jest/globals";
import { AssistantWorkingIndicator, formatAssistantWorkingElapsed, formatTurnDuration, resolveAssistantWorkingState, TurnElapsed } from "./AssistantWorkingIndicator";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function render(active: boolean, label?: string) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(<AssistantWorkingIndicator active={active} label={label} />));
  return { container, root };
}

describe("AssistantWorkingIndicator", () => {
  afterEach(() => { jest.useRealTimers(); document.body.innerHTML = ""; });

  test("formats seconds and minutes", () => {
    expect(formatAssistantWorkingElapsed(0)).toBe("00:00");
    expect(formatAssistantWorkingElapsed(8_900)).toBe("00:08");
    expect(formatAssistantWorkingElapsed(72_000)).toBe("01:12");
  });

  test("uses generic thinking unless a real plan request is active", () => {
    expect(resolveAssistantWorkingState({ turnPending: true, planPreparationPending: false, planExecutionPending: false })).toEqual({ active: true, label: "Thinking…" });
    expect(resolveAssistantWorkingState({ turnPending: false, planPreparationPending: true, planExecutionPending: false })).toEqual({ active: true, label: "Preparing changes…" });
    expect(resolveAssistantWorkingState({ turnPending: false, planPreparationPending: false, planExecutionPending: true })).toEqual({ active: true, label: "Applying changes…" });
    expect(resolveAssistantWorkingState({ turnPending: false, planPreparationPending: false, planExecutionPending: false })).toEqual({ active: false, label: "Thinking…" });
  });

  test("appears immediately and advances its client-side elapsed timer", () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date("2026-08-07T12:00:00.000Z"));
    const view = render(true);
    expect(view.container.textContent).toContain("Thinking…00:00");
    act(() => { jest.advanceTimersByTime(8_000); });
    expect(view.container.textContent).toContain("Thinking…00:08");
    expect(view.container.querySelector("[role=status]")?.getAttribute("aria-label")).toBe("AI is working");
    expect(view.container.querySelector("svg")?.getAttribute("class")).toContain("motion-reduce:animate-none");
    act(() => view.root.unmount());
  });

  test("disappears when the active request settles and resets for the next turn", () => {
    jest.useFakeTimers();
    const view = render(true);
    act(() => { jest.advanceTimersByTime(3_000); });
    expect(view.container.textContent).toContain("00:03");
    act(() => view.root.render(<AssistantWorkingIndicator active={false} />));
    expect(view.container.querySelector("[data-testid=assistant-working-indicator]")).toBeNull();
    expect(jest.getTimerCount()).toBe(0);
    act(() => view.root.render(<AssistantWorkingIndicator active label="Applying changes…" />));
    expect(view.container.textContent).toContain("Applying changes…00:00");
    act(() => view.root.unmount());
    expect(jest.getTimerCount()).toBe(0);
  });

  test("formats final durations and omits the label for an untimed historical reply", () => {
    expect(formatTurnDuration(1_250)).toBe("1.3s");
    expect(formatTurnDuration(12_000)).toBe("12s");
    expect(formatTurnDuration(72_000)).toBe("1m 12s");
    const container = document.createElement("div");
    const root = createRoot(container);
    try {
      act(() => root.render(<TurnElapsed timing={{ elapsedMs: 12_000, status: "success" }} />));
      expect(container.textContent).toBe("Worked for 12s");
      act(() => root.render(<TurnElapsed />));
      expect(container.childElementCount).toBe(0);
    } finally { act(() => root.unmount()); }
  });

  test("uses the turn's start time when mounted mid-turn", () => {
    jest.useFakeTimers();
    const startedAt = performance.now();
    jest.advanceTimersByTime(59_000);
    const view = render(false);
    act(() => view.root.render(<AssistantWorkingIndicator active startedAt={startedAt} />));
    expect(view.container.textContent).toContain("00:59");
    act(() => { jest.advanceTimersByTime(1_000); });
    expect(view.container.textContent).toContain("01:00");
    act(() => view.root.unmount());
  });
});
