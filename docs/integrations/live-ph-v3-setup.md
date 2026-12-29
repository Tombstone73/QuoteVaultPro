# Live PH V3 setup for Skydive

Phase 1 provides organization-scoped reads. The connector lists the operations the signed-in PH owner or admin may use. It exposes `ph_discover_reads`, `ph_inspect_read`, and `ph_read`. PH validates the arguments and checks current membership and the native operation's record permissions before returning data.

Deploy MAIN with `MCP_MAIN_ENABLED=false` or unset. Production setup is independent of DEV. Preserve PrintersHero Dev V2 and its credentials. Use a dedicated production Ory project and client. Keep the connector disabled until the separate activation step.

## Read coverage

The registration census includes 133 eligible reads on MAIN. Actual discovery is filtered by the connected user's current permissions and each native operation's availability. The 21 additions are listed below.

| Area | Added reads |
|---|---|
| Product Builder | `products.live_configuration`, `products.options`, `products.override` |
| Pricing | `pricing.list_templates`, `pricing.inspect_template`, `pricing.preview_reference`, `pricing.preview_variables` |
| Artwork and job documents | `documents.jobFiles`, `documents.orderArtworkSummary`, `documents.orderAttachmentsView`, `documents.orderFilesView` |
| Inbound and storefront | `inbound.inspect`, `inbound.order_search`, `portal.ordering_settings` |
| Prepress and production | `prepress.queue`, `production.alert_presets.list`, `production.alerts.list` |
| Accounting | `quickbooks.jobs`, `quickbooks.queue` |
| Estimators | `cartonStudio.calculate`, `wrap_nesting.preview` |

Use `ph_inspect_read` to get the input schema, then pass the operation name and its arguments to `ph_read`. For a paged response, pass `nextOffset` as the next `offset`, keeping the same filters. Product configuration has a separate `inputKey` and `choiceOffset` for more choices on a specific option.

## Environment reference

| Setting | Live PH V3 |
|---|---|
| Railway project and environment | PrintersHero-PRODUCTION / production |
| Git branch | `main`, after approval |
| ChatGPT connector name | Live PH V3 |
| MCP resource and sole Ory audience | `https://api.printershero.com/mcp` |
| PH web origin | `https://www.printershero.com` |
| `APP_ENV` | `production` |
| Ory custom login URL | `https://api.printershero.com/api/ai/connections/chatgpt/oauth/login` |
| Ory custom consent URL | `https://api.printershero.com/api/ai/connections/chatgpt/oauth/consent` |
| Protected-resource metadata | `https://api.printershero.com/.well-known/oauth-protected-resource/mcp` |
| Railway enable flag | `MCP_MAIN_ENABLED` |
| Exact Ory issuer | `ORY_MAIN_ISSUER` |
| ChatGPT Ory client ID | `ORY_MAIN_CHATGPT_CLIENT_ID` |
| Exact ChatGPT redirect URI | `ORY_MAIN_CHATGPT_REDIRECT_URI` |
| Sealed Ory project API key | `ORY_MAIN_API_KEY` |

PH pins the resource and the Railway environment and service IDs in code. Verify Railway supplies its own `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_ENVIRONMENT_ID`, and `RAILWAY_SERVICE_ID`. Set or verify `APP_PUBLIC_WEB_ORIGIN` to the exact PH web origin in the table, without a trailing slash. Supply the Ory HTTPS issuer origin without a trailing slash. PH derives `/.well-known/jwks.json` and `/admin/oauth2/introspect` from that issuer. The existing MAIN database binding supplies production records.

## 1. Create the production Ory project

1. In Ory Console, create a dedicated production project with its own issuer and signing keys. Under **OAuth 2 → Configuration**, enable **OAuth2 for MCP** and **Require PKCE for all clients**. The connector uses S256. Under **OAuth 2 → URLs**, set the production login and consent URLs in the table.
2. Under **Token lifespans**, set Access Token TTL to **1 hour** and Refresh Token TTL to **720 hours**. Use JWT access tokens and retain refresh rotation with zero grace. Ensure refreshed JWTs and admin introspection preserve the PH user and organization claims from consent. Use the provider discovery documents to verify S256 and `offline_access` are advertised.
3. Create a **confidential** OAuth client named **Live PH V3**. Use token endpoint method `client_secret_basic`, response type `code`, grant types `authorization_code` and `refresh_token`, explicit consent, JWT access tokens, and the production resource as the only audience. Allow `business:read` and `offline_access`. If Ory advertises built-in OIDC identity scopes that ChatGPT requests, the PH bridge also accepts `openid`, `email`, and `profile`. Use a user-defined client in ChatGPT.

## 2. Draft the production connector and pin the callback

1. Open **ChatGPT → Plugins → Add → Add custom MCP server**. Start a separate draft named **Live PH V3**, enter the production MCP resource, and choose **OAuth → Advanced OAuth settings → User-Defined OAuth Client**.
2. If the production route is disabled during setup, use manual OAuth discovery settings for the production issuer. The authorize and token endpoints are `/oauth2/auth` and `/oauth2/token` on that issuer. Confirm **Server supports PKCE (S256)** and choose `client_secret_basic`. Enter the dedicated client ID and secret directly in ChatGPT's OAuth fields. Keep the draft open until Railway is ready.
3. Under **Base scopes**, explicitly enter `offline_access`. Set **Default scopes** to `business:read`. The V3 tools advertise `business:read` as their per-tool scope. A checked `offline_access` option under **Default scopes** is insufficient when all selected tools declare their own scopes.
4. Copy the exact **Callback URL** shown for this draft and allow only that URI on the production Ory client. The same URI goes into the Railway redirect variable. Use the connection-specific callback displayed by ChatGPT, or its stable callback when the provider actually advertises and returns issuer identification. If ChatGPT withholds the callback during manual setup, stop at the draft and obtain it through the supported connector setup UI before enabling Railway. A placeholder or the Dev V2 callback cannot be used.

## 3. Stage Railway settings and activate separately

1. Open the **PrintersHero-PRODUCTION** backend under **production → Variables**. Keep `MCP_MAIN_ENABLED=false`. Enter the four production OAuth variables from the table. Create a dedicated production **Ory project API key**, enter it directly in Railway, and seal it. This key is separate from the OAuth client secret held by ChatGPT.
2. Verify the production build, issuer, client, resource and callback. Stop here for a staging-only deployment. During authorized activation, set `MCP_MAIN_ENABLED=true` and apply the production changes.
3. Verify the production protected-resource metadata points only to the production issuer and resource. Finish creating the production connector. Sign in through PH production and approve the connection as an authorized org owner/admin. In the consent screen, confirm the production name, intended organization, `business:read`, and `offline_access`.

## 4. Verify production read access

1. Run `ph_discover_reads` for orders, customers, invoices, inventory, production, and fulfillment. Inspect one operation and read a known production record. Check that the result is the expected production record. Exercise filters and pagination. Check that a protected operation and an inaccessible or foreign-tenant record are unavailable. Verify Dev V2 still discovers and reads as before.
2. As an owner or admin, read `pricing.list_templates` with `limit: 1` and use the returned offset for another page when available. Read one template by ID with `pricing.inspect_template`. Confirm the list has metadata and the detail shows the saved expression as text. Compare `products.live_configuration` against a known production product in Product Builder. Check active and draft version IDs, base rates, matrix axes, option defaults and choice paging. Verify that `view: "tree"` and a draft version belonging to a different product are rejected. A non-admin account cannot authorize this connector.
3. Confirm only metadata is returned for a known order or job file. Spot-check an inbound record, a production alert page and the local QuickBooks queue using existing production records. Exercise the estimators where available and compare units and totals with PH. Restrict the checks to reads.
4. In Railway production, confirm the consent event has `offlineAccess: true`. In the production Ory project confirm authorization-code issuance followed by a refresh-token-issued event for the production client. After one hour, use the same ChatGPT connection to read again and confirm Ory records a `refresh_token` exchange and PH accepts the new bearer without new consent. Repeat after the next expiration to verify the rotated token was retained. Record event times and outcomes only.
5. Test revocation only with a separate approved test grant. Confirm access and refresh fail afterward. Leave the owner’s working grant intact. Do not create production records.

To disable access, set `MCP_MAIN_ENABLED=false` and apply the change in Railway production. To revoke an existing grant, use the production Ory project or PH Settings → AI → External Connections → ChatGPT while enabled.

Enter credentials only in the provider and connector settings that require them. Keep OAuth client secrets, project API keys, tokens, authorization codes, and consent challenges out of chat, logs, screenshots, and source control.

## References

- [ChatGPT custom MCP setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [ChatGPT OAuth callback and resource conventions](https://developers.openai.com/plugins/build/auth)
- [Ory refresh and rotation](https://www.ory.com/docs/oauth2-oidc/refresh-token-grant)
- [Railway sealed variables](https://docs.railway.com/variables)
