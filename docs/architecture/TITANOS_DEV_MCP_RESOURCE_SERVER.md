# DEV MCP bug-report resource server

The existing Railway DEV Express backend is the resource server. `/mcp` uses the official MCP TypeScript SDK's stateless Streamable HTTP transport. It exposes one read-only tool, `titanos_get_bug_report`, which accepts a reference such as `F-0020`. No separate Hetzner process, storage system, or database migration is involved.

## Current state

The endpoint and its protected-resource metadata are **absent by default**. `MCP_DEV_ENABLED=false` is the shipped setting. No employee OAuth issuer exists yet, so do not enable it or configure a ChatGPT connection now. Local/password sessions, Replit OIDC, Gmail OAuth, QuickBooks OAuth, PH session cookies, and shared API keys do not satisfy this boundary.

When enabled in the Railway `dev` environment, the resource server requires a signed RS256 or ES256 JWT access token with exact issuer and audience (`MCP_DEV_RESOURCE_URL`), expiry, `bug_reports:read` scope, and trusted `ph_user_id` and `ph_org_id` claims. It checks the token with the issuer's JWKS and introspection endpoint on every request. A revoked, expired, mismatched, or unverifiable token is rejected. It then loads the PH user and runs the existing `tenantContext` membership and active-organization checks. The existing owner/admin bug-report policy applies. A caller-supplied organization header or cookie is rejected. The report query is scoped to that organization, and the existing sharing redactor is used. The tool omits screenshot bytes, links, and names, caps notes and text, and labels generated AI review separately from report facts. No MCP write tools are registered.

The protected-resource metadata is `/.well-known/oauth-protected-resource/mcp` on the same DEV API origin. The authorization server must publish standard OAuth authorization-server or OpenID metadata with authorization code, PKCE S256, refresh/revocation support, and an onboarding method supported by ChatGPT (client ID metadata document, dynamic client registration, or a pre-registered client). It must issue tokens for the exact `MCP_DEV_RESOURCE_URL` resource indicator and expose a JWKS and RFC 7662 introspection endpoint. Configure the six `MCP_DEV_*` provider settings in Railway DEV only; do not place secrets in the repository.

## Smallest provider integration

Use an OAuth authorization server that delegates employee login and consent to the existing PH local/password session, with PH's existing `users.id` as its subject mapping. Ory Hydra is one suitable self-hosted authorization-server component: its login and consent application can authenticate against the current PH employee identity and issue resource-bound tokens, so employees need no second account directory. This still requires a carefully implemented login/consent bridge, token claim mapping, client registration, key rotation, and operational ownership. An existing managed identity provider with a custom database/login integration could also serve, provided it preserves the same PH identity mapping and OAuth features.

## To make ChatGPT operational

1. Establish and test the DEV authorization server, its PH employee login/consent bridge, authoritative `ph_user_id` and `ph_org_id` claims, access-token audience and scope, introspection, revocation, and JWKS rotation.
2. Register ChatGPT as an OAuth client (or enable a compatible client onboarding method), including the exact redirect URI and authorization code with PKCE S256. Keep DEV client credentials and audience separate from MAIN.
3. Set the real `MCP_DEV_*` variables in Railway DEV, enable the flag, and confirm HTTPS routing for `/mcp` and the protected-resource metadata. Do not configure the flag on MAIN.
4. Run a real DEV employee connection through ChatGPT, confirm tool discovery, same-org owner/admin read, cross-org denial, revoked token denial, and redacted output. This live validation has not yet occurred.
