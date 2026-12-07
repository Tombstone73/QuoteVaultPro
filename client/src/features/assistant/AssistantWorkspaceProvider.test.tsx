import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, jest, test, expect } from "@jest/globals";

const mockSendTurn = jest.fn<(input: { signal: AbortSignal; clientRequestId: string; message: string }) => Promise<unknown>>();
let mockCapabilitiesData: Record<string, unknown> | undefined;
let mockPathname = "/products";
jest.mock("react-router-dom", () => ({ useLocation: () => ({ pathname: mockPathname }) }));
jest.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ isAuthenticated: true, isPortalCustomer: false }) }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path, resolveCanonicalApiRequestUrl: (path: string) => path }));
jest.mock("@/lib/queryClient", () => ({ ApiRequestError: class ApiRequestError extends Error { code?: string; constructor(message: string, code?: string) { super(message); this.code = code; } } }));
jest.mock("@/hooks/useAssistantApi", () => ({
  assistantTurnFailureMessage: () => "Turn failed",
  useAssistantCapabilities: () => ({ data: mockCapabilitiesData, error: null, isLoading: false }),
  useCreateAssistantConversation: () => ({ mutateAsync: async () => ({ id: "conversation_1" }) }),
  useSendAssistantTurn: () => ({ mutateAsync: mockSendTurn }),
}));

import { AssistantWorkspaceProvider, useAssistantWorkspace } from "./AssistantWorkspaceProvider";
import { useConversationSelection } from "./useConversationSelection";
import { ASSISTANT_MESSAGE_MAX_CONTENT_CHARS } from "@shared/assistantContracts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("latest floating bounds persist immediately and remain reachable after viewport resize", async () => {
  mockCapabilitiesData = { enabled: true, conversationsEnabled: true, actorScope: { userId: "layout_user", organizationId: "layout_org" } };
  const key = "printershero:assistant:layout:layout_user:layout_org";
  window.localStorage.removeItem(key);
  const originalWidth = window.innerWidth;
  const originalHeight = window.innerHeight;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return null; }
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>));
    await act(async () => {
      workspace.setFloatingBounds({ x: 300, y: 200, width: 500, height: 400 });
      workspace.persistLayout();
    });
    expect(JSON.parse(window.localStorage.getItem(key) || "null").floatingBounds).toEqual({ x: 300, y: 200, width: 500, height: 400 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 420 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 480 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(workspace.layout.floatingBounds).toEqual({ x: 12, y: 68, width: 396, height: 400 });
    mockCapabilitiesData = { ...mockCapabilitiesData, actorScope: { userId: "another_user", organizationId: "layout_org" } };
    await act(async () => root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>));
    expect(workspace.layout.floatingBounds).toEqual({ x: 12, y: 12, width: 396, height: 456 });
  } finally {
    await act(async () => root.unmount());
    window.localStorage.removeItem(key);
    mockCapabilitiesData = undefined;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: originalHeight });
  }
});

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

test("returning to the staff shell restores the selected active conversation, not the newest chat", async () => {
  const root = createRoot(document.createElement("div"));
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  let organizationId = "orgA";
  let list = [{id:"newest"}, {id:"review"}];
  function Harness() {
    workspace = useAssistantWorkspace();
    useConversationSelection({userId:"staff", organizationId}, list, workspace.activeConversationId, workspace.setActiveConversationId);
    return null;
  }
  const render = (key: string) => act(async () => root.render(<AssistantWorkspaceProvider key={key}><Harness /></AssistantWorkspaceProvider>));
  try {
    await render("staff");
    await act(async () => workspace.setActiveConversationId("review"));
    mockPathname = "/materials";
    await render("staff");
    expect(workspace.context.route).toBe("/materials");
    expect(workspace.activeConversationId).toBe("review");
    await render("return-to-staff");
    expect(workspace.activeConversationId).toBe("review");
    organizationId = "orgB";
    await render("other-org");
    expect(workspace.activeConversationId).toBe("newest");
    organizationId = "orgA";
    list = [{id:"remaining"}];
    await render("after-archive");
    expect(workspace.activeConversationId).toBe("remaining");
  } finally {
    mockPathname = "/products";
    window.sessionStorage.clear();
    await act(async () => root.unmount());
  }
});

afterEach(() => { jest.restoreAllMocks(); });

function turnResponse(messageId: string, status: "responded" | "failed" = "responded") {
  return { data: { status, correlationId: "turn_ref", message: { id: messageId } } };
}

test("oversized Order is retained without starting a turn or dropping attachment references", async () => {
  mockSendTurn.mockReset();
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return null; }
  const container = document.createElement("div"), root = createRoot(container);
  const message = "x".repeat(ASSISTANT_MESSAGE_MAX_CONTENT_CHARS + 1);
  try {
    await act(async () => root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>));
    await act(async () => workspace.setDraft(message));
    await act(async () => workspace.sendOrdinaryTurn(message, true, ["attachment_1"]));
    expect(workspace.draft).toBe(message);
    expect(workspace.activeTurn).toBeNull();
    expect(workspace.turnNotice?.message).toContain("No input was truncated");
    expect(mockSendTurn).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

test("ordinary turn forwards the chosen attachment action with both pending attachment references", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => "request_inspect") });
  mockSendTurn.mockReset().mockResolvedValue(turnResponse("inspection_reply"));
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace=useAssistantWorkspace(); return null; }
  const root=createRoot(document.createElement("div"));
  try {
    await act(async()=>root.render(<AssistantWorkspaceProvider><Harness/></AssistantWorkspaceProvider>));
    await act(async()=>workspace.sendOrdinaryTurn("Inspect the selected attachment and summarize what is readable.",true,["file_1","file_2"],{kind:"inspect",attachmentId:"file_2"}));
    expect(mockSendTurn).toHaveBeenCalledWith(expect.objectContaining({
      message:"Inspect the selected attachment and summarize what is readable.",attachmentIds:["file_1","file_2"],
      attachmentAction:{kind:"inspect",attachmentId:"file_2"},
    }));
  } finally {await act(async()=>root.unmount());}
});

test("minimizing preserves a turn, Stop recovers immediately, and a late old reply cannot clear the next turn", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => `request_${Math.random()}`) });
  const first = deferred();
  const second = deferred();
  const clock = jest.spyOn(performance, "now").mockReturnValue(100);
  mockSendTurn.mockReset().mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() {
    workspace = useAssistantWorkspace();
    return workspace.presentation === "minimized" ? null : <div data-testid="assistant-panel" />;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>); });
  await act(async () => { workspace.setPresentation("floating"); });
  await act(async () => { void workspace.sendOrdinaryTurn("first", false); });
  const firstSignal = mockSendTurn.mock.calls[0]?.[0].signal;
  expect(workspace.activeTurn?.startedAt).toBe(100);
  expect(firstSignal?.aborted).toBe(false);
  await act(async () => { workspace.minimize(); });
  expect(container.querySelector('[data-testid="assistant-panel"]')).toBeNull();
  expect(firstSignal?.aborted).toBe(false);
  clock.mockReturnValue(2_600);
  await act(async () => { workspace.setPresentation("floating"); workspace.stopTurn(); });
  expect(workspace.turnNotice?.timing).toEqual({ elapsedMs: 2_500, status: "canceled" });
  expect(firstSignal?.aborted).toBe(true);
  expect(workspace.activeTurn).toBeNull();
  await act(async () => { void workspace.sendOrdinaryTurn("second", false); });
  const secondId = workspace.activeTurn?.id;
  expect(mockSendTurn).toHaveBeenCalledTimes(2);
  await act(async () => { first.resolve(turnResponse("old_reply")); });
  expect(workspace.turnTimings).toEqual({});
  expect(workspace.activeTurn?.id).toBe(secondId);
  clock.mockReturnValue(3_500);
  await act(async () => { second.resolve(turnResponse("new_reply")); });
  expect(workspace.turnTimings).toEqual({ "conversation_1:new_reply": { elapsedMs: 900, status: "success" } });
  expect(workspace.activeTurn).toBeNull();
  await act(async () => root.unmount());
  container.remove();
});

test("failed persistence preserves the draft and explicit retry reuses the request ID", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => "request_retry") });
  const clock = jest.spyOn(performance, "now").mockReturnValue(250);
  mockSendTurn.mockReset().mockImplementationOnce(async () => {
    clock.mockReturnValue(1_000);
    throw new Error("write failed");
  }).mockImplementationOnce(async () => {
    clock.mockReturnValue(20_100);
    return turnResponse("saved_reply");
  });
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return null; }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>); });
  await act(async () => { workspace.setDraft("Keep this message"); });
  await act(async () => { await workspace.sendOrdinaryTurn("Keep this message", true); });
  expect(workspace.draft).toBe("Keep this message");
  expect(workspace.turnNotice?.message).toBe("Turn failed");
  expect(workspace.turnNotice?.timing).toEqual({ elapsedMs: 750, status: "failed" });
  expect(workspace.turnTimings).toEqual({});
  clock.mockReturnValue(20_000);
  await act(async () => { await workspace.sendOrdinaryTurn("Keep this message", true); });
  expect(workspace.turnTimings).toEqual({ "conversation_1:saved_reply": { elapsedMs: 100, status: "success" } });
  expect(mockSendTurn).toHaveBeenCalledTimes(2);
  expect(mockSendTurn.mock.calls[1][0].clientRequestId).toBe(mockSendTurn.mock.calls[0][0].clientRequestId);
  expect(workspace.draft).toBe("");
  await act(async () => root.unmount());
  container.remove();
});


test("a persisted assistant failure keeps the saved message in history without prompting duplicate upload", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => "request_failed_response") });
  const clock = jest.spyOn(performance, "now").mockReturnValue(5_000);
  mockSendTurn.mockReset().mockImplementationOnce(async () => {
    clock.mockReturnValue(6_250);
    return turnResponse("failed_reply", "failed");
  });
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return null; }
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>));
  await act(async () => workspace.setDraft("Describe my photo"));
  await act(async () => workspace.sendOrdinaryTurn("Describe my photo", true));
  expect(workspace.draft).toBe("");
  expect(workspace.turnNotice?.message).toContain("message was saved");
  expect(workspace.turnNotice?.message).toContain("without resending it");
  expect(workspace.turnTimings).toEqual({ "conversation_1:failed_reply": { elapsedMs: 1_250, status: "failed" } });
  await act(async () => root.unmount());
});

test("a reply settling after a conversation switch is timed only in its original conversation and not on reload", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => "switch_request") });
  const reply = deferred();
  mockSendTurn.mockReset().mockImplementationOnce(() => reply.promise);
  const clock = jest.spyOn(performance, "now").mockReturnValue(200);
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider>));
    await act(async () => workspace.setActiveConversationId("original"));
    await act(async () => { void workspace.sendOrdinaryTurn("first", false); });
    await act(async () => workspace.setActiveConversationId("other"));
    clock.mockReturnValue(2_200);
    await act(async () => reply.resolve(turnResponse("message_1")));
    expect(workspace.activeConversationId).toBe("other");
    expect(workspace.turnTimings).toEqual({ "original:message_1": { elapsedMs: 2_000, status: "success" } });

    await act(async () => root.render(<AssistantWorkspaceProvider key="reload"><Harness /></AssistantWorkspaceProvider>));
    await act(async () => workspace.setActiveConversationId("original"));
    expect(workspace.turnTimings["original:message_1"]).toBeUndefined();
  } finally { await act(async () => root.unmount()); }
});
