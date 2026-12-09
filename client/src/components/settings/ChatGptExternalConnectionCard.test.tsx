import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

const apiFetch = jest.fn<(...args: any[]) => Promise<any>>();
const apiRequest = jest.fn<(...args: any[]) => Promise<any>>();
const toast = jest.fn();
const challenge = `${"Ab9_-".repeat(300)}==`;

jest.mock("@/lib/queryClient", () => ({ apiFetch, apiRequest }));
jest.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
jest.mock("react-router-dom", () => ({ useSearchParams: () => [new URLSearchParams({ chatgpt_consent: challenge }), jest.fn()] }));

const { ChatGptExternalConnectionCard } = require("./ChatGptExternalConnectionCard") as typeof import("./ChatGptExternalConnectionCard");
const rootPath = "/api/ai/connections/chatgpt";
let root: Root | null = null;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  apiFetch.mockReset();
  apiRequest.mockReset();
  toast.mockReset();
  apiFetch.mockImplementation(async (path: string) => ({ ok: true, status: 200, json: async () => ({ data: path.endsWith("/status")
    ? { providerConfigured: true, authorizationGranted: true, pluginInstallation: "unknown", csrfToken: "revoke-csrf" }
    : { clientName: "ChatGPT", organizationName: "Test Shop", scopes: ["bug_reports:read"], resource: "https://api-dev.printershero.com/mcp", csrfToken: "consent-csrf" } }) }));
  apiRequest.mockImplementation(async () => ({ ok: true, json: async () => ({ data: {}, redirectTo: "#ory-redirect" }) }));
});

afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.innerHTML = "";
});

async function renderCard() {
  const node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  await act(async () => {
    root!.render(<QueryClientProvider client={queryClient}><ChatGptExternalConnectionCard /></QueryClientProvider>);
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return node;
}

describe("ChatGPT Settings API requests", () => {
  it("routes status and consent retrieval through the credentialed PH API helper", async () => {
    const node = await renderCard();
    expect(apiFetch).toHaveBeenCalledWith(`${rootPath}/status`, { headers: { Accept: "application/json" } });
    expect(apiFetch).toHaveBeenCalledWith(`${rootPath}/oauth/consent?consent_challenge=${encodeURIComponent(challenge)}`,
      { headers: { Accept: "application/json" } });
    expect(node.textContent).toContain("Test Shop");
  });

  it("routes approval and revocation with their separate CSRF headers", async () => {
    const node = await renderCard();
    const approve = Array.from(node.querySelectorAll("button")).find((button) => button.textContent?.includes("Approve access"));
    const revoke = Array.from(node.querySelectorAll("button")).find((button) => button.textContent?.includes("Revoke ChatGPT authorization"));
    expect(approve).toBeDefined();
    expect(revoke).toBeDefined();
    await act(async () => { revoke!.click(); });
    expect(apiRequest).toHaveBeenCalledWith("POST", `${rootPath}/revoke`, {},
      { headers: { "X-Chatgpt-Revoke-Csrf": "revoke-csrf" } });
    await act(async () => { approve!.click(); });
    expect(apiRequest).toHaveBeenCalledWith("POST", `${rootPath}/oauth/consent`, { consentChallenge: challenge, approve: true },
      { headers: { "X-Chatgpt-Consent-Csrf": "consent-csrf" } });
  });
});
