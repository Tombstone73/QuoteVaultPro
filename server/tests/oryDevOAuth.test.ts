import { describe, expect, it } from "@jest/globals";
import { safeOryRedirect, trustedChatGptClient, validChatGptRequest } from "../services/mcp/oryDevOAuth";
import type { OryDevConfig } from "../services/mcp/oryDevConfig";

const config: OryDevConfig = { apiBaseUrl: "https://ory-dev.example.com", apiKey: "test",
  redirectUri: "https://chatgpt.com/connector/oauth/test", clientId: "chatgpt-test", resource: "https://api-dev.printershero.com/mcp",
  issuer: "https://ory-dev.example.com", webOrigin: "https://dev.printershero.com" };
const client = { client_id: "chatgpt-test", redirect_uris: [config.redirectUri], audience: [config.resource],
  grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "none", skip_consent: false };
function challenge(changes: Record<string, unknown> = {}) {
  const url = new URL("/oauth2/auth", config.apiBaseUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("code_challenge", "test-code-challenge");
  url.searchParams.set("resource", config.resource);
  return { client, request_url: url.href, requested_scope: ["bug_reports:read", "offline_access"],
    requested_access_token_audience: [], requested_resources: [config.resource], ...changes } as any;
}

describe("Ory DEV challenge validation", () => {
  it("accepts only the exact ChatGPT callback, PKCE, resource, and read-only scope", () => {
    expect(validChatGptRequest(challenge(), config)).toEqual({ clientId: "chatgpt-test", scopes: ["bug_reports:read", "offline_access"] });
    expect(validChatGptRequest(challenge({ requested_scope: ["business:read", "offline_access"] }), config, true))
      .toEqual({ clientId: "chatgpt-test", scopes: ["business:read", "offline_access"] });
    expect(validChatGptRequest(challenge(), config, true)).not.toBeNull();
    expect(validChatGptRequest(challenge({ requested_resources: [] }), config, true)).toBeNull();
    expect(validChatGptRequest(challenge({ client: { ...client, client_id: "another-public-client" } }), config)).toBeNull();
    expect(trustedChatGptClient({ ...client, redirect_uris: ["https://evil.example.com"] }, config)).toBe(false);
    expect(validChatGptRequest(challenge({ client: { ...client, audience: ["https://api.printershero.com/mcp"] } }), config)).toBeNull();
    expect(validChatGptRequest(challenge({ requested_scope: ["bug_reports:write"] }), config)).toBeNull();
    expect(validChatGptRequest(challenge({ requested_scope: ["business:read", "orders:write"] }), config)).toBeNull();
    expect(validChatGptRequest(challenge({ requested_access_token_audience: ["https://api.printershero.com/mcp"] }), config)).toBeNull();
    const withoutPkce = new URL(challenge().request_url);
    withoutPkce.searchParams.delete("code_challenge_method");
    expect(validChatGptRequest(challenge({ request_url: withoutPkce.href }), config)).toBeNull();
  });

  it("rejects off-provider and non-authorization redirects", () => {
    expect(safeOryRedirect("https://ory-dev.example.com/oauth2/auth?resume=1", config)).toContain("resume=1");
    expect(safeOryRedirect("https://evil.example.com/oauth2/auth", config)).toBeNull();
    expect(safeOryRedirect("https://ory-dev.example.com/admin", config)).toBeNull();
  });
});
