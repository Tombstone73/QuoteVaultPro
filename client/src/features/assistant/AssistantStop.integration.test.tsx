import React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { jest, test, expect } from "@jest/globals";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiRequestError } from "@/lib/queryClient";

const mockFetch = jest.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const mockConversations = [
  { id: "conversation_1", title: "First chat", lastMessagePreview: "Earlier message", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
  { id: "conversation_2", title: "Second chat", lastMessagePreview: "Earlier message", status: "active", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
];
const mockMutation = () => ({ mutateAsync: jest.fn(async () => undefined), isPending: false, variables: undefined });
let mockHistoryFailure: number | "offline" | null = null;
const mockRefetchHistory = jest.fn(async () => undefined);
const mockConfirmPlan = jest.fn(async () => undefined);
const mockContinue = jest.fn();
let mockPendingContinuation: string | null = null;
const mockCreateChat = jest.fn(async () => ({ id: "conversation_1" }));
jest.mock("@/lib/apiConfig", () => ({ apiUrl: (path: string) => path, resolveCanonicalApiRequestUrl: (path: string) => path }));
let mockPathname = "/products";
jest.mock("react-router-dom", () => ({ useLocation: () => ({ pathname: mockPathname }) }));
jest.mock("@/hooks/useAuth", () => ({ useAuth: () => ({ isAuthenticated: true, isPortalCustomer: false }) }));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/hooks/useAssistantApi", () => ({
  ...jest.requireActual<typeof import("@/hooks/useAssistantApi")>("@/hooks/useAssistantApi"),
  assistantTurnFailureMessage: () => "Turn failed",
  useAssistantCapabilities: () => ({ data: { enabled: true, conversationsEnabled: true, toolsEnabled: true }, error: null, isLoading: false }),
  useAssistantConversations: (_enabled: boolean, status?: string) => ({ data: status === "archived" ? [] : mockConversations, isLoading: false }),
  useAssistantConversation: () => mockHistoryFailure === null ? { data: { messages: [] }, isLoading: false } : {
    data: { messages: [{ id: "cached", role: "assistant", content: "sensitive cached answer" }] },
    isError: mockHistoryFailure !== "offline", isPaused: mockHistoryFailure === "offline",
    error: typeof mockHistoryFailure === "number" ? new ApiRequestError("private server detail", mockHistoryFailure, null, null) : null,
    refetch: mockRefetchHistory,
  },
  useAssistantConversationPlans: () => ({ data: { plans: [], continuationPlanId: mockPendingContinuation }, isLoading: false }),
  useContinueAssistantExecution: () => ({ mutate: mockContinue, isPending: false }),
  useCreateAssistantConversation: () => ({ ...mockMutation(), mutateAsync: mockCreateChat }),
  useUpdateAssistantConversation: mockMutation,
  useArchiveAssistantConversations: mockMutation,
  useCancelAssistantPlan: mockMutation,
  useConfirmAssistantQuoteInternalNote: () => ({ ...mockMutation(), mutateAsync: mockConfirmPlan }),
  useCreateAssistantExecutionPlan: mockMutation,
}));

import { AssistantWorkspaceProvider, useAssistantWorkspace } from "./AssistantWorkspaceProvider";
import { AssistantOverlay } from "./AssistantWorkspace";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => { resolve = done; });
  return { promise, resolve };
}

function response(correlationId: string): Response {
  return { ok: true, json: async () => ({ data: { correlationId } }) } as Response;
}

test("the rendered Stop button aborts the active request and keeps a new turn isolated", async () => {
  Object.defineProperty(globalThis.crypto, "randomUUID", { configurable: true, value: jest.fn(() => `request_${Math.random()}`) });
  const first = deferred();
  const second = deferred();
  const third = deferred();
  mockFetch.mockReset().mockImplementationOnce(() => first.promise as Promise<Response>).mockImplementationOnce(() => second.promise as Promise<Response>).mockImplementationOnce(() => third.promise as Promise<Response>);
  globalThis.fetch = mockFetch;
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() {
    workspace = useAssistantWorkspace();
    return <AssistantOverlay />;
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => { root.render(<QueryClientProvider client={queryClient}><AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider></QueryClientProvider>); });
  await act(async () => { workspace.setPresentation("floating"); });

  const textarea = () => container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message the assistant"]')!;
  const send = () => container.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  const stop = () => container.querySelector<HTMLButtonElement>('button[aria-label="Stop generating"]');
  expect(send()).not.toBeNull();
  await act(async () => {
    const input = textarea();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "first");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { send()!.click(); });
  expect(stop()).not.toBeNull();
  expect(container.querySelector('[data-testid="assistant-working-indicator"]')).not.toBeNull();
  const firstSignal = mockFetch.mock.calls[0][1]?.signal as AbortSignal;
  expect(firstSignal.aborted).toBe(false);

  await act(async () => { container.querySelector<HTMLButtonElement>('button[aria-label="Minimize assistant"]')!.click(); });
  expect(stop()).toBeNull();
  expect(firstSignal.aborted).toBe(false);
  await act(async () => { workspace.setPresentation("floating"); });
  expect(stop()).not.toBeNull();
  await act(async () => { Array.from(container.querySelectorAll<HTMLButtonElement>('aside[aria-label="Assistant conversations"] button')).find((button) => button.textContent?.includes("Second chat"))!.click(); });
  expect(workspace.activeConversationId).toBe("conversation_2");

  await act(async () => { stop()!.click(); });
  expect(firstSignal.aborted).toBe(true);
  expect(stop()).toBeNull();
  expect(send()).not.toBeNull();
  expect(textarea().disabled).toBe(false);
  expect(container.querySelector('[data-testid="assistant-working-indicator"]')).toBeNull();

  await act(async () => {
    const input = textarea();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "second");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { send()!.click(); });
  expect(mockFetch).toHaveBeenCalledTimes(2);
  const secondSignal = mockFetch.mock.calls[1][1]?.signal as AbortSignal;
  expect(secondSignal.aborted).toBe(false);
  await act(async () => { first.resolve(response("late-old")); });
  expect(stop()).not.toBeNull();
  expect(secondSignal.aborted).toBe(false);

  const pressedStop = stop()!;
  await act(async () => { pressedStop.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
  expect(secondSignal.aborted).toBe(true);
  expect(stop()).toBeNull();
  expect(send()).not.toBeNull();
  expect(container.querySelector('[data-testid="assistant-working-indicator"]')).toBeNull();

  await act(async () => {
    const input = textarea();
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, "third");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { send()!.click(); });
  expect(mockFetch).toHaveBeenCalledTimes(3);
  const thirdSignal = mockFetch.mock.calls[2][1]?.signal as AbortSignal;
  await act(async () => { pressedStop.click(); second.resolve(response("late-second")); });
  expect(thirdSignal.aborted).toBe(false);
  expect(stop()).not.toBeNull();
  await act(async () => { third.resolve(response("new")); });
  expect(stop()).toBeNull();
  await act(async () => root.unmount());
  container.remove();
});

test("New chat uses only ordinary creation and denied history is never displayed", async () => {
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return <AssistantOverlay />; }
  const container = document.createElement("div"), root = createRoot(container), client = new QueryClient();
  const render = () => root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider></QueryClientProvider>);
  const findOptIn = () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "New model-driven chat (DEV)");
  try {
    await act(async () => render());
    await act(async () => workspace.setPresentation("floating"));
    expect(findOptIn()).toBeUndefined();
    const original = workspace.activeConversationId;
    mockCreateChat.mockClear().mockRejectedValueOnce(new Error("not admitted"));
    const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="New chat"]');
    expect(buttons).toHaveLength(1);
    await act(async () => buttons[0].click());
    expect(mockCreateChat.mock.calls).toEqual([[]]);
    expect(workspace.activeConversationId).toBe(original);
    mockHistoryFailure = 403;
    await act(async () => render());
    expect(container.textContent).toContain("Chat history is unavailable.");
    expect(container.textContent).not.toContain("sensitive cached answer");
  } finally {
    mockHistoryFailure = null;
    await act(async () => root.unmount());
    client.clear();
  }
});

test("opening an unfinished conversation continues its saved execution once without confirming again", async () => {
  mockPendingContinuation = "completed-plan";
  mockContinue.mockClear();
  mockConfirmPlan.mockClear();
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return <AssistantOverlay />; }
  const host = document.createElement("div"), root = createRoot(host), client = new QueryClient();
  const render = () => root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider></QueryClientProvider>);
  try {
    await act(async () => render());
    await act(async () => { workspace.setPresentation("floating"); workspace.setActiveConversationId("conversation_1"); });
    await act(async () => render());
    expect(mockContinue).toHaveBeenCalledTimes(1);
    expect(mockContinue).toHaveBeenCalledWith({planId:"completed-plan",conversationId:"conversation_1"});
    expect(mockConfirmPlan).not.toHaveBeenCalled();
  } finally {
    mockPendingContinuation = null;
    await act(async () => root.unmount());
    client.clear();
  }
});

test.each([
  [401, "Sign in again"], [403, "Contact your administrator"],
  [500, "Retry loading history"], ["offline", "Reconnect to the internet"],
] as const)("Retry history is read-only with a ready composer and detail failure %s", async (failure, help) => {
  mockHistoryFailure = failure;
  mockRefetchHistory.mockClear();
  mockConfirmPlan.mockClear();
  mockFetch.mockReset();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return <AssistantOverlay />; }
  const container = document.createElement("div"), root = createRoot(container), client = new QueryClient();
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Harness /></AssistantWorkspaceProvider></QueryClientProvider>));
    await act(async () => { workspace.setPresentation("floating"); workspace.setDraft("GO"); });
    expect(container.textContent).toContain(`Chat history is unavailable.`);
    expect(container.textContent).toContain(help);
    expect(container.textContent).not.toContain("sensitive cached answer");
    expect(container.textContent).not.toContain("private server detail");
    expect(mockRefetchHistory).not.toHaveBeenCalled();
    await act(async () => Array.from(container.querySelectorAll("button")).find(button => button.textContent === "Retry history")!.click());
    expect(mockRefetchHistory).toHaveBeenCalledTimes(1);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(mockConfirmPlan).not.toHaveBeenCalled();
    expect(workspace.draft).toBe("GO");
    expect(container.textContent).not.toContain("sensitive cached answer");
  } finally {
    await act(async () => root.unmount());
    client.clear();
    mockHistoryFailure = null;
    globalThis.fetch = previousFetch;
  }
});

test("floating chat header and target follow the active quote when switching tabs", async () => {
  const client = new QueryClient(), host = document.createElement("div"), root = createRoot(host);
  let workspace!: ReturnType<typeof useAssistantWorkspace>;
  function Harness() { workspace = useAssistantWorkspace(); return <AssistantOverlay/>; }
  const select = async (id:string) => {
    mockPathname = "/quotes/"+id;
    await act(async () => root.render(<QueryClientProvider client={client}><AssistantWorkspaceProvider><Harness/></AssistantWorkspaceProvider></QueryClientProvider>));
    expect(workspace.context.entityId).toBe(id);
  };
  try {
    client.setQueryData(["/api/quotes","a"],{id:"a",displayNumber:"21253",customerName:"iSF Signs"});
    await select("a");
    await act(async () => workspace.setPresentation("floating"));
    expect(host.textContent).toContain("Context: Quote #21253 · iSF Signs");
    await select("b");
    expect(host.textContent).toContain("Context: Quote details");
    expect(host.textContent).not.toContain("iSF Signs");
    await act(async () => {
      client.setQueryData(["/api/quotes","a"],{id:"a",quoteNumber:21253,customerName:"First customer"});
      client.setQueryData(["/api/quotes","b"],{id:"b",quoteNumber:117,customerName:"Second customer"});
      await new Promise(resolve=>setTimeout(resolve,10));
    });
    expect(host.textContent).toContain("Context: Quote #117 · Second customer");
    await select("a");
    expect(host.textContent).toContain("Context: Quote #21253 · First customer");
  } finally {
    act(()=>root.unmount());client.clear();mockPathname="/products";
  }
});
