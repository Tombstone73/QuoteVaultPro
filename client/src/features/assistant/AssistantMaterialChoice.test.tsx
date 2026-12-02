import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import { AssistantMaterialChoice } from "./AssistantMaterialChoice";
import { ResultCards } from "./AssistantWorkspace";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { useVendorPurchasingInteraction } from "@/hooks/useAssistantApi";
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path }));
jest.mock("@/lib/queryClient", () => ({ ...jest.requireActual<typeof import("@/lib/queryClient")>("@/lib/queryClient"), apiRequest: jest.fn() }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
const film = { materialId: "opaque-A", label: "Matte adhesive vinyl (MV-54), 54 in x 150 ft, roll", dimensionConflict: false };
const choose = jest.fn<React.ComponentProps<typeof AssistantMaterialChoice>["onChoice"]>();
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); choose.mockReset().mockResolvedValue(undefined); });
afterEach(() => { act(() => root.unmount()); host.remove(); });
function show(overrides: Partial<React.ComponentProps<typeof AssistantMaterialChoice>> = {}) {
  act(() => root.render(<AssistantMaterialChoice line="Line 2: White vinyl" candidates={[film]} onChoice={choose} {...overrides} />));
}
const button = (label: string) => Array.from(host.querySelectorAll("button")).find(node => node.textContent === label)!;

test("compares the document line with only supplied catalog facts and selects the opaque choice once", async () => {
  let finish!: () => void;
  choose.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  show();
  for (const value of ["Line 2: White vinyl", film.label]) expect(host.textContent).toContain(value);
  expect(host.textContent).not.toContain(film.materialId);
  const yes = button("Yes, use this material");
  act(() => { yes.click(); yes.click(); });
  expect(choose.mock.calls).toEqual([[{ action: "select", materialId: film.materialId }]]);
  expect(yes.disabled).toBe(true);
  expect(host.querySelector('[role="status"]')?.textContent).toMatch(/Updating/);
  await act(async () => finish());
  expect(yes.disabled).toBe(true);
});

test("rejects the suggestion without selecting it; a stale response locks the old review", async () => {
  choose.mockRejectedValue({ status: 409 });
  show();
  await act(async () => button("No, show alternatives").click());
  expect(choose.mock.calls).toEqual([[{ action: "dismiss", materialId: film.materialId }]]);
  expect(host.textContent).toContain("review has changed");
  expect(button("Yes, use this material").disabled).toBe(true);
});

test("zero results provide a labeled search; Enter submits a query, not a material selection", async () => {
  show({ candidates: [] });
  expect(host.textContent).toMatch(/No matching materials/);
  const input = host.querySelector("input")!;
  expect(input.labels?.[0].textContent).toBe("Search for another material");
  expect(button("Search").disabled).toBe(true);
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "  film  ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(choose.mock.calls).toEqual([[{ action: "search", query: "film" }]]);
});

test("multiple choices require an explicit selection, omit unavailable facts and honor disabled controls", async () => {
  const candidates = [film, { materialId: "opaque-B", label: "Uncoated vinyl", dimensionConflict: false }];
  show({ candidates, disabledReason: "Read-only review" });
  const options = host.querySelectorAll<HTMLButtonElement>("li button");
  expect(options).toHaveLength(2);
  expect(options[1].closest("li")!.textContent).not.toMatch(/SKU|Dimensions|Purchase unit/);
  act(() => options[1].click());
  expect(choose).not.toHaveBeenCalled();
  show({ candidates });
  await act(async () => options[1].click());
  expect(choose.mock.calls).toEqual([[{ action: "select", materialId: "opaque-B" }]]);
});

test("a dimension conflict cannot be accepted", () => {
  show({ candidates: [{ ...film, dimensionConflict: true }] });
  expect(host.textContent).toContain("Dimensions conflict");
  expect(button("Yes, use this material").disabled).toBe(true);
  expect(button("No, show alternatives").disabled).toBe(false);
});

test("the workspace posts revision-bound search, refreshes only that conversation, and keeps focus at the new result", async () => {
  const sourceAttachmentId = "12400000-0000-4000-b000-000000000123";
  const client = new QueryClient();
  const invalidate = jest.spyOn(client, "invalidateQueries");
  jest.mocked(apiRequest).mockResolvedValue({ ok: true } as Response);
  function Review({ version, withSource }: { version: number; withSource: boolean }) {
    const mutation = useVendorPurchasingInteraction();
    const parameters = [{ label: "Original", value: "sample.pdf" }, ...(withSource ? [{ label: "Line 2", value: "SKU | source fields\nSource excerpt: White adhesive stock" }] : [])];
    const details = { reviewKind: "vendor_purchasing", sourceAttachmentId, parameters, materialSelection: { reviewId: "review-A", expectedVersion: version, sourceAttachmentId, lines: [{ lineIndex: 1, candidates: version === 1 ? [] : [film] }] } };
    return <article><ResultCards cards={[{kind: "missing_information", title: "Vendor document review", summary: "Choose a material", sourceLinks: [], details}]} context={{} as never} executionPlans={{}} conversationId="chat/A" onCancelPlan={async () => {}} onCreatePlan={async () => {}} onConfirmPlan={async () => {}} onMaterialChoice={interaction => mutation.mutateAsync({conversationId: "chat/A", interaction})} /></article>;
  }
  const renderVersion = (version: number, withSource: boolean) => act(() => root.render(<QueryClientProvider client={client}><Review version={version} withSource={withSource} /></QueryClientProvider>));
  renderVersion(1, false);
  expect(host.textContent).toContain("Source wording unavailable. Check the original document.");
  const input = host.querySelector("input")!;
  act(() => { input.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "white"); input.dispatchEvent(new Event("input", {bubbles:true})); });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", {bubbles:true, cancelable:true})); });
  expect(jest.mocked(apiRequest).mock.calls).toEqual([["POST", "/api/assistant/conversations/chat%2FA/vendor-purchasing-interactions", { action: "search", query: "white", reviewId: "review-A", expectedVersion: 1, lineIndex: 1, sourceAttachmentId }]]);
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ["/api/assistant/conversations", "chat/A"], exact: true });
  renderVersion(2, true);
  expect(document.activeElement).toBe(host.querySelector("h4"));
  expect(host.querySelector('[role="status"]')?.textContent).toContain("1 material match.");
  expect(host.querySelector("section > div")?.textContent).toContain("Document line 2: White adhesive stock");
  expect(host.querySelector("li")?.textContent).toContain(film.label);
  expect(host.querySelector("details")?.textContent).toContain("sample.pdf");
  expect(Array.from(host.querySelectorAll("button"), b => b.textContent)).not.toContain("GO");
  client.clear();
});
