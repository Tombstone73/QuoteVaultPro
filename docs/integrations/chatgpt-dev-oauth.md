# DEV ChatGPT OAuth connection

## Verified public Ory project metadata (December 4, 2026)

- Issuer and Ory API base: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com`
- Authorization endpoint: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/oauth2/auth`
- Token endpoint: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/oauth2/token`
- JWT keys: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/.well-known/jwks.json`
- Revocation endpoint: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/oauth2/revoke`
- Ory Network admin introspection: `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/admin/oauth2/introspect`
- DEV resource: `https://api-dev.printershero.com/mcp`
- Public client ID: `a808d1a3-5566-4a9e-a4e6-38822606621d`
- Exact ChatGPT redirect URI: `https://chatgpt.com/connector/oauth/LVeaLsCbAAN2`

Both OAuth and OpenID discovery advertise authorization code and PKCE `S256`; the public JWKS has signing keys. Neither discovery document advertises an introspection URL, a dynamic registration URL, or RFC 9207 authorization-response issuer support. An unauthenticated dummy-token request to the admin introspection URL returned HTTP 401. The existing ChatGPT client is a user-defined public client, so use its configured client ID and connection-specific redirect URI. Do not select DCR or the stable callback based on these metadata documents.

Ory Network's admin introspection is `POST /admin/oauth2/introspect` with an `application/x-www-form-urlencoded` `token` field and a project API key in `Authorization: Bearer`. The public OAuth client has no secret and cannot authenticate this admin call. The project API key is server-side only. PH still verifies the JWT signature, issuer, exact DEV audience, scope, signed PH claims, matching introspection claims, and current PH membership and owner/admin permission on every report call.

## Required DEV settings

Set these **only in Railway DEV** after the project settings pass preflight and the controlled DEV OAuth test is ready. Use the actual public client ID and exact redirect URI from its ChatGPT configuration. Keep the key out of Git, Vercel client variables, ChatGPT, and MAIN.

| Variable | Value or source |
| --- | --- |
| `MCP_DEV_ENABLED` | `true` only for the controlled DEV acceptance run after provider preflight |
| `MCP_DEV_RESOURCE_URL` | `https://api-dev.printershero.com/mcp` |
| `MCP_DEV_ISSUER` | `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com` |
| `MCP_DEV_JWKS_URL` | `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/.well-known/jwks.json` |
| `MCP_DEV_INTROSPECTION_URL` | `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com/admin/oauth2/introspect` |
| `ORY_DEV_API_BASE_URL` | `https://eloquent-hamilton-ecxski62qx.projects.oryapis.com` |
| `ORY_DEV_API_KEY` | Ory project API key; secret, never the public OAuth client ID |
| `ORY_CHATGPT_CLIENT_ID` | `a808d1a3-5566-4a9e-a4e6-38822606621d` |
| `ORY_CHATGPT_REDIRECT_URI` | `https://chatgpt.com/connector/oauth/LVeaLsCbAAN2` |
| `APP_PUBLIC_WEB_ORIGIN` | `https://dev.printershero.com` |

Remove the obsolete `MCP_DEV_INTROSPECTION_CLIENT_ID` and `MCP_DEV_INTROSPECTION_CLIENT_SECRET` variables if they were staged; they are not used by Ory Network admin introspection. `RAILWAY_ENVIRONMENT_NAME` must be `dev` or `development` for the route to register. No change to MAIN is needed.

## Ory and ChatGPT configuration

1. Ory's custom login URL is `https://dev.printershero.com/api/ai/connections/chatgpt/oauth/login` and consent URL is `https://dev.printershero.com/api/ai/connections/chatgpt/oauth/consent`; both were verified in the DEV console. PH's existing employee session remains authoritative. The public client has explicit consent (`skip_consent=false`).
2. The existing public client has authorization-code and refresh-token grants, `token_endpoint_auth_method=none`, the `bug_reports:read` scope, the exact ChatGPT redirect URI above, and the DEV MCP audience. The PH bridge pins its client ID. Ory's **Require PKCE for public clients** and **Enable OAuth2 for MCP** switches were enabled in the DEV project on December 4, 2026. ChatGPT's pending user-defined-client draft has **Server supports PKCE (S256)** checked and base scopes `bug_reports:read` and `offline_access`; it has not been submitted.
3. The authorization request must include `resource=https://api-dev.printershero.com/mcp`. Ory returns this in consent `requested_resources`; the PH bridge grants that exact value in `grant_access_token_audience`. `requested_access_token_audience` can be empty for a resource-indicator request.
4. Configure JWT access tokens. Ory may put PH consent values `ph_user_id` and `ph_org_id` inside the signed JWT `ext` object or promote them to top-level signed claims; PH accepts either only when they agree with each other and with introspection `ext`. Introspection must also return matching `sub`, `client_id`, `aud`, `scope`, and `exp`. Verify the real payload; the API remains closed if Ory's actual claim shape differs. The JWT `sub` must equal the PH user ID.
5. The Settings revoke action uses Ory consent request IDs to revoke only the employee's matching organization grants. Verify the project's access and refresh token chains become inactive after revocation.

## Renewable DEV connection

The saved connector must request `offline_access` alongside its existing read scopes in its OAuth **Base scopes**. Both protected-resource discovery URLs and the MCP bearer challenge advertise it. PH passes the requested scopes to Ory when the employee approves consent. An existing online-only grant needs a fresh authorization to acquire offline access.

On December 8, Ory's retained DEV consents at 16:35 and 19:22 UTC both omitted `offline_access` from the requested and granted scopes. The project configured one-hour access tokens and 720-hour refresh tokens. To verify the next connection, correlate PH's `[MCP consent] accepted` offline-access flag with Ory's refresh-token issuance and exchange events. After access expiry, a successful tool read should produce `[MCP auth] bearer_accepted` without a new consent. PH records no token values.

## Remaining provider-backed acceptance

The project API key and employee test session are not available in this repository. With approved DEV access, run a real authorization-code + PKCE S256 exchange; inspect the issued token and admin introspection response; retrieve an F-0020-style report; then verify revocation, refresh rejection, cross-organization denial, removed-member denial, portal-user denial, and forged/expired/wrong-issuer/wrong-audience rejection. Check the actual ChatGPT connection after its configuration is submitted. Local cryptographic and HTTP tests do not establish this provider-backed result.

The MCP route and PH bridge remain absent until `MCP_DEV_ENABLED=true` and all required DEV configuration is complete. PH session cookies are rejected by `/mcp`.
