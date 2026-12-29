import { Configuration, OAuth2Api, type OAuth2Client, type OAuth2ConsentRequest, type OAuth2LoginRequest } from "@ory/client";
import type { OryDevConfig } from "./oryDevConfig";
import { LIVE_OAUTH_SCOPES, LIVE_SCOPE, OFFLINE_SCOPE } from './liveReadConfig';

const ALLOWED_SCOPES = new Set(["bug_reports:read", "business:read", "offline_access", "openid", "email", "profile"]);

export function oryDevApi(config: OryDevConfig): OAuth2Api {
  return new OAuth2Api(new Configuration({ basePath: config.apiBaseUrl, accessToken: config.apiKey }));
}

export function trustedChatGptClient(client: OAuth2Client | undefined, config: OryDevConfig): boolean {
  const live = config.tokenEndpointAuthMethod === 'client_secret_basic';
  return client?.client_id === config.clientId && client.skip_consent !== true &&
    client.redirect_uris?.length === 1 && client.redirect_uris[0] === config.redirectUri &&
    (client.audience ?? []).every((audience) => audience === config.resource) &&
    client.grant_types?.includes("authorization_code") === true &&
    client.grant_types?.includes("refresh_token") === true &&
    client.token_endpoint_auth_method === (config.tokenEndpointAuthMethod ?? 'none') &&
    (!live || (client.audience?.length === 1 &&
       client.grant_types.length === 2 && client.response_types?.length === 1 &&
       client.response_types[0] === 'code'));
}

/** Validate Ory's authoritative challenge before PH accepts login or consent. */
export function validChatGptRequest(
  challenge: OAuth2LoginRequest | OAuth2ConsentRequest,
  config: OryDevConfig,
  consent = false,
): { clientId: string; scopes: string[] } | null {
  if (!trustedChatGptClient(challenge.client, config)) return null;
  try {
    const url = new URL(challenge.request_url ?? "");
    const scopes = challenge.requested_scope ?? [];
    const audiences = challenge.requested_access_token_audience ?? [];
    const resources = (challenge as OAuth2ConsentRequest & { requested_resources?: string[] }).requested_resources;
    if (url.origin !== config.apiBaseUrl || url.pathname !== "/oauth2/auth" ||
        url.searchParams.get("response_type") !== "code" ||
        url.searchParams.get("redirect_uri") !== config.redirectUri ||
        url.searchParams.get("code_challenge_method") !== "S256" ||
        !url.searchParams.get("code_challenge") ||
        url.searchParams.getAll("resource").length !== 1 || url.searchParams.get("resource") !== config.resource ||
        audiences.some((audience) => audience !== config.resource) ||
        (resources !== undefined && (resources.length !== 1 || resources[0] !== config.resource)) ||
        (consent && resources?.[0] !== config.resource) ||
        !scopes.some((scope) => scope === "bug_reports:read" || scope === "business:read") ||
        scopes.some((scope) => !ALLOWED_SCOPES.has(scope))) return null;
    if (config.tokenEndpointAuthMethod &&
        (!scopes.includes(LIVE_SCOPE) || !scopes.includes(OFFLINE_SCOPE) ||
         scopes.some(scope => !(LIVE_OAUTH_SCOPES as readonly string[]).includes(scope)))) return null;
    return { clientId: challenge.client!.client_id!, scopes };
  } catch { return null; }
}

/** Ory's redirect_to must return to its own authorization endpoint, never a caller URL. */
export function safeOryRedirect(redirectTo: string | undefined, config: OryDevConfig): string | null {
  try {
    const url = new URL(redirectTo ?? "");
    return url.origin === config.apiBaseUrl && url.pathname === "/oauth2/auth" ? url.href : null;
  } catch { return null; }
}
