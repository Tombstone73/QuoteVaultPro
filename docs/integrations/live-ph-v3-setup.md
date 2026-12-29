# Live PH V3 setup for Skydive

Phase 1 provides organization-scoped reads. The connector lists the operations the signed-in PH owner or admin may use. It exposes `ph_discover_reads`, `ph_inspect_read`, and `ph_read`. PH validates the arguments and checks current membership and the native operation's record permissions before returning data.

Complete the DEV pilot first. MAIN promotion and production activation require the owner's approval. Use independent Ory projects and clients for the pilot and production. Keep **PrintersHero Dev V2** on its existing connector, Ory project, grant, Railway variables, and resource.

## First-wave DEV acceptance targets

The registration census includes 133 eligible reads across the two V3 profiles. Actual discovery is filtered by the connected user's current permissions and each native operation's availability. The 21 additions are listed below.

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

| Setting | PH V3 DEV Pilot | Live PH V3 |
|---|---|---|
| Railway project and environment | PrintersHero-DEV / Development | PrintersHero-PRODUCTION / production |
| Git branch | `dev` | `main`, after approval |
| ChatGPT connector name | PH V3 DEV Pilot | Live PH V3 |
| MCP resource and sole Ory audience | `https://api-dev.printershero.com/mcp-v3` | `https://api.printershero.com/mcp` |
| PH web origin | `https://dev.printershero.com` | `https://www.printershero.com` |
| `APP_ENV` | `development` | `production` |
| Ory custom login URL | `https://api-dev.printershero.com/api/ai/connections/chatgpt-v3/oauth/login` | `https://api.printershero.com/api/ai/connections/chatgpt/oauth/login` |
| Ory custom consent URL | `https://api-dev.printershero.com/api/ai/connections/chatgpt-v3/oauth/consent` | `https://api.printershero.com/api/ai/connections/chatgpt/oauth/consent` |
| Protected-resource metadata | `https://api-dev.printershero.com/.well-known/oauth-protected-resource/mcp-v3` | `https://api.printershero.com/.well-known/oauth-protected-resource/mcp` |
| Railway enable flag | `MCP_V3_DEV_ENABLED` | `MCP_MAIN_ENABLED` |
| Exact Ory issuer | `ORY_V3_DEV_ISSUER` | `ORY_MAIN_ISSUER` |
| ChatGPT Ory client ID | `ORY_V3_DEV_CHATGPT_CLIENT_ID` | `ORY_MAIN_CHATGPT_CLIENT_ID` |
| Exact ChatGPT redirect URI | `ORY_V3_DEV_CHATGPT_REDIRECT_URI` | `ORY_MAIN_CHATGPT_REDIRECT_URI` |
| Sealed Ory project API key | `ORY_V3_DEV_API_KEY` | `ORY_MAIN_API_KEY` |

PH pins the resource and the Railway environment and service IDs in code. Verify Railway supplies its own `RAILWAY_ENVIRONMENT_NAME`, `RAILWAY_ENVIRONMENT_ID`, and `RAILWAY_SERVICE_ID`. Set or verify `APP_PUBLIC_WEB_ORIGIN` to the exact PH web origin in the table, without a trailing slash. Supply the Ory HTTPS issuer origin without a trailing slash. PH derives `/.well-known/jwks.json` and `/admin/oauth2/introspect` from that issuer. The existing MAIN database binding supplies production records.

## 1. Create the DEV pilot Ory project

1. In Ory Console, create a dedicated pilot project with its own issuer and signing keys. Under **OAuth 2 → Configuration**, enable **OAuth2 for MCP** and **Require PKCE for all clients**. The connector uses S256. Under **OAuth 2 → URLs**, set the pilot login and consent URLs in the table.
2. Under **Token lifespans**, set Access Token TTL to **1 hour** and Refresh Token TTL to **720 hours**. Use JWT access tokens and retain refresh rotation with zero grace. Ensure refreshed JWTs and admin introspection preserve the PH user and organization claims from consent. Use the provider discovery documents to verify S256 and `offline_access` are advertised. The production profile will use the same settings in its own Ory project.
3. Create a **confidential** OAuth client named **PH V3 DEV Pilot**. Use token endpoint method `client_secret_basic`, response type `code`, grant types `authorization_code` and `refresh_token`, explicit consent, JWT access tokens, and the pilot resource as the only audience. Allow `business:read` and `offline_access`. If Ory advertises built-in OIDC identity scopes that ChatGPT requests, the PH bridge also accepts `openid`, `email`, and `profile`. Use a user-defined client in ChatGPT.

## 2. Draft the pilot connector and pin the callback

1. Open **ChatGPT → Plugins → Add → Add custom MCP server**. Start a separate draft named **PH V3 DEV Pilot**, enter the pilot MCP resource, and choose **OAuth → Advanced OAuth settings → User-Defined OAuth Client**.
2. If the pilot route is disabled during setup, use manual OAuth discovery settings for the pilot issuer. The authorize and token endpoints are `/oauth2/auth` and `/oauth2/token` on that issuer. Confirm **Server supports PKCE (S256)** and choose `client_secret_basic`. Enter the dedicated client ID and secret directly in ChatGPT's OAuth fields. Keep the draft open until Railway is ready.
3. Under **Base scopes**, explicitly enter `offline_access`. Set **Default scopes** to `business:read`. The V3 tools advertise `business:read` as their per-tool scope. A checked `offline_access` option under **Default scopes** is insufficient when all selected tools declare their own scopes.
4. Copy the exact **Callback URL** shown for this draft and allow only that URI on the pilot Ory client. The same URI goes into the Railway redirect variable. Use the connection-specific callback displayed by ChatGPT, or its stable callback when the provider actually advertises and returns issuer identification. If ChatGPT withholds the callback during manual setup, stop at the draft and obtain it through the supported connector setup UI before enabling Railway. A placeholder or the Dev V2 callback cannot be used.

## 3. Stage and enable the DEV pilot in Railway

1. Open the **PrintersHero-DEV** backend under **Development → Variables**. Enter the four pilot OAuth variables from the table. Create a dedicated pilot **Ory project API key**, enter it directly in Railway, and seal it. This key is separate from the OAuth client secret held by ChatGPT.
2. Verify the issuer, client ID, resource and callback all refer to the pilot. Apply the pilot variables and set `MCP_V3_DEV_ENABLED=true` after the DEV build containing V3 is available. Keep the original `MCP_DEV_*` and `ORY_DEV_*` settings and the original ChatGPT connector intact.
3. Verify the pilot protected-resource metadata points only to the pilot issuer and resource. Finish creating the pilot connector. Sign in through PH DEV and approve the connection as an authorized org owner/admin. In the consent screen, confirm the pilot name, intended organization, `business:read`, and `offline_access`.

## 4. Accept the DEV pilot

1. Run `ph_discover_reads` for orders, customers, invoices, inventory, production, and fulfillment. Inspect one operation and read a known DEV fixture. Check that the result is the expected DEV record. Exercise filters and pagination. Check that a protected operation and an inaccessible or foreign-tenant record are unavailable. Verify Dev V2 still discovers and reads as before.
2. As an owner or admin, read `pricing.list_templates` with `limit: 1` and use the returned offset for another page when available. Read one template by ID with `pricing.inspect_template`. Confirm the list has metadata and the detail shows the saved expression as text. Compare `products.live_configuration` against a known DEV product in Product Builder. Check active and draft version IDs, base rates, matrix axes, option defaults and choice paging. Verify that `view: "tree"` and a draft version belonging to a different product are rejected. A non-admin account cannot authorize this connector.
3. Confirm only metadata is returned for a known order or job file. Spot-check an inbound record, a production alert page and the local QuickBooks queue using existing DEV records. Exercise the estimators where available and compare units and totals with PH. Restrict the checks to reads.
4. In Railway DEV, confirm the consent event has `offlineAccess: true`. In the pilot Ory project confirm authorization-code issuance followed by a refresh-token-issued event for the pilot client. After one hour, use the same ChatGPT connection to read again and confirm Ory records a `refresh_token` exchange and PH accepts the new bearer without new consent. Repeat after the next expiration to verify the rotated token was retained. Record event times and outcomes only.
5. Use the dedicated **pilot Ory project** to revoke only the test grant. Confirm access and refresh fail afterward. Reconnect the pilot once if another DEV test needs it. Avoid creating test business records in MAIN. Record the DEV acceptance result for the owner before the promotion decision.

## 5. Stage MAIN after owner approval

1. Repeat sections 1 and 2 with the **Live PH V3** row of every setting. Use a fresh **production Ory project**, client, client secret, project API key, and the exact callback shown for the new Live PH V3 draft. Its audience is exclusively the production MCP resource.
2. In **PrintersHero-PRODUCTION → production → Variables**, add only the production variables from the table. Keep `MCP_MAIN_ENABLED=false` while reviewing the configuration. Leave the existing MAIN web/API and database bindings in place. Use the production Ory project and the production PH endpoints throughout the handoff.
3. After explicit authorization, promote the validated commit to MAIN with `MCP_MAIN_ENABLED=false`. Once Railway has deployed the approved build and the production OAuth values are verified, enable `MCP_MAIN_ENABLED` and finish the separate Live PH V3 connector. Verify its metadata, approve a production read grant, and start with one known read-only production lookup. Repeat the two-expiry renewal checks with that connection. Validate revocation with an approved test grant, leaving the owner's working grant intact.

Rollback is to set the affected V3 flag to `false` and apply it in that Railway environment. If grant revocation is also needed, revoke it in the matching Ory project. On MAIN, PH **Settings → AI → External Connections → ChatGPT** also provides the existing organization-scoped revoke flow when V3 is active.

Enter credentials only in the provider and connector settings that require them. Keep OAuth client secrets, project API keys, tokens, authorization codes, and consent challenges out of chat, logs, screenshots, and source control.

## References

- [ChatGPT custom MCP setup](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- [ChatGPT OAuth callback and resource conventions](https://developers.openai.com/plugins/build/auth)
- [Ory refresh and rotation](https://www.ory.com/docs/oauth2-oidc/refresh-token-grant)
- [Railway sealed variables](https://docs.railway.com/variables)
