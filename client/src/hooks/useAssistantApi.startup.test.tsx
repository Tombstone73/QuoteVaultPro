import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { jest } from "@jest/globals";
import { apiRequest } from "@/lib/queryClient";
import { useCreateAssistantConversation } from "./useAssistantApi";

jest.mock("@/lib/queryClient", () => ({ apiRequest: jest.fn() }));
jest.mock("@/lib/apiConfig", () => ({ getApiUrl: jest.fn() }));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = "/api/assistant/conversations";
const active = [base, "active"];
const now = "2026-01-01T00:00:00.000Z";
const summary = { id: "new", title: "New conversation", status: "active", lastMessagePreview: null, createdAt: now, updatedAt: now, lastActivityAt: now };

it("releases the confirmed chat for selection while the sidebar refresh is still pending", async () => {
  const queries = new QueryClient();
  const old = { ...summary, id: "old" };
  queries.setQueryData(active, [old]);
  const unrelated = [[base, "archived"], [base, old.id], [base, old.id, "plans"]];
  for (const key of unrelated) queries.setQueryData(key, []);
  let finishList!: (rows: typeof summary[]) => void;
  const refresh = jest.fn(() => new Promise<typeof summary[]>(resolve => { finishList = resolve; }));
  const unsubscribe = new QueryObserver(queries, { queryKey: active, queryFn: refresh, staleTime: Infinity }).subscribe(() => {});
  const root = createRoot(document.createElement("div"));
  let create!: ReturnType<typeof useCreateAssistantConversation>["mutateAsync"];
  function Probe() { create = useCreateAssistantConversation().mutateAsync; return null; }
  let confirm!: (response: Response) => void;
  jest.mocked(apiRequest).mockReturnValueOnce(new Promise<Response>(resolve => { confirm = resolve; }));
  let selected: string | undefined;
  try {
    act(() => root.render(<QueryClientProvider client={queries}><Probe /></QueryClientProvider>));
    await act(async () => { void create().then(chat => { selected = chat.id; }); });
    expect(apiRequest).toHaveBeenCalledWith("POST", base, {});
    expect(selected).toBeUndefined();
    expect(queries.getQueryData(active)).toEqual([old]);
    await act(async () => { confirm({ json: async () => ({ data: { ...summary, messages: [] } }) } as Response); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(selected).toBe(summary.id);
    expect(queries.getQueryData(active)).toEqual([summary, old]);
    for (const key of unrelated) expect(queries.getQueryState(key)?.isInvalidated).toBe(false);
  } finally {
    await act(async () => { finishList?.([summary, old]); });
    unsubscribe();
    act(() => root.unmount());
    queries.clear();
  }
});
