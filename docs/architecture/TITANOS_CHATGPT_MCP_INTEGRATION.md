# TitanOS ChatGPT MCP integration: verified foundation and plan

**Audit date:** December 3, 2026

**Application source:** `origin/dev` at `d511aa2a05f3f2c1921bb111b58c3bc2a02460e5` before this change
**Scope:** read-only inspection of the PH repository, the May 19, 2026 `TitanOS_MCP_Server_Reference.pdf`, the accessible `Tombstone73` GitHub repository list, and connectivity attempts. No MCP host, production credential, or production data was changed.

## Verified state and audit limits

| Question | Finding | Evidence and limit |
| --- | --- | --- |
| MCP server source and deployment | Not located in the PH repository or the accessible `Tombstone73` repository list. | Repository search found no MCP transport, tool registration, or deployment manifest. The reference PDF says source lived at `/opt/titanos-mcp/src/index.ts` on a Hetzner host, but that is a May snapshot. Other owners or hosts may exist. |
| Registered tools | **Current list unknown.** | The May PDF lists `titanos_create_order`, `titanos_list_orders`, and `titanos_get_order`, explicitly as stubs. They cannot be treated as working PH integrations. The write tool must not enter a read-only plugin. |
| Public endpoints | **Current activity unknown.** | The PDF lists `https://mcp.printershero.com/mcp` and `https://mcp-dev.printershero.com/mcp`, with `/health` on each. Read-only HTTPS attempts to both health URLs timed out from this environment on December 3. The browsing service also could not retrieve either URL. A timeout does not establish whether the service or DNS is down elsewhere. |
| Host access | **Current host state unknown.** | The PDF names a Hetzner host and SSH path. A read-only SSH connection to the documented IP timed out; no source, process, Nginx, or environment file was inspected. |
| MCP authentication | **Unknown.** | The PDF's next steps included API key authentication and tenant JWT middleware, which were not then complete. There is no current server source to prove whether either was later implemented. |
| DEV/MAIN separation | PH Git branches are separate; current MCP separation is **unverified**. | The PDF describes distinct host directories, ports, and URLs, but no present deployment configuration was read. PH's checked-in `vercel.json` is DEV-targeted. |
| Tenant and user authorization | PH bug report detail and screenshot URL routes require `isAuthenticated`, `tenantContext`, and org admin/owner, with org-filtered report queries. MCP authorization is **unknown**. | `server/routes/bugReports.ts`, `server/tenantContext.ts`. PH's `tenantContext` derives membership and rejects portal users and disabled organizations. No MCP code was available to confirm delegation. |
| PH backend connection | **Unknown for MCP.** | The PDF named old backend API URLs and proposed FastAPI `/orders` endpoints; current PH backend is Express (`server/index.ts`, `server/routes.ts`). No current MCP request code or credentials were inspected. |
| ChatGPT and Codex connection | **Not demonstrated for this server.** | A remotely reachable, protocol-compatible MCP endpoint and supported authentication can be packaged as a plugin for both products, but the documented endpoint has not passed discovery or auth testing. See [OpenAI plugin authentication](https://developers.openai.com/plugins/build/auth) and [plugin packaging](https://developers.openai.com/plugins/build/plugins). |

The older PDF is useful as a host lead, not an authority for current tools, security, or availability. Obtain the present source repository or read-only host access before implementing or publishing an MCP connection.

## Immediate bug report sharing in PH

The existing Bug Report Detail sheet now offers **Copy for ChatGPT** and **Download Report Package**. Both read the stored report, internal notes, and current AI review under the existing session and organization admin/owner policy. The copy endpoint returns text with reference, title, description, severity, status, captured page URL, inferred environment, selected capture context, screenshot names, notes, and an explicitly labeled generated AI review when present. It omits raw metadata objects, organization details, storage paths, signed URLs, and AI provider metadata. Known secret patterns in text and URL parameters are redacted.

The ZIP contains `report.txt`, available screenshots in their original supported image bytes, and `unavailable-screenshots.txt` when a stored attachment cannot be included. It checks the org prefix for Supabase objects, rejects arbitrary remote URLs, validates image signatures, and bounds image count and size. There is no new report record, status change, migration, or ChatGPT message sent by either action. Original screenshots can contain secrets in pixels; employees must review them before sending the package outside PH. Pattern redaction cannot guarantee removal of every freeform secret.

## Proposed read-only plugin contract

Keep PH as the business authority. The MCP server should be a thin, authenticated transport that invokes narrowly scoped PH read adapters. Each adapter resolves the user and organization in PH, applies the same record-level permission as the native UI, returns a bounded DTO, and logs a redacted access decision. No generic SQL, arbitrary HTTP forwarding, table credentials, or writes are exposed.

| Proposed tool | Input and result | PH authority and permission |
| --- | --- | --- |
| `titanos_get_bug_report` | Reference such as `B-0042`; safe report fields and notes, no raw metadata or screenshot URLs. | Existing bug report detail/notes logic; org admin/owner. Resolve reference within authenticated org. |
| `titanos_list_bug_reports` | Bounded status/severity/search and cursor; reference, title, severity, status, created date. | Existing list route policy; org admin/owner; maximum page size. |
| `titanos_get_bug_report_screenshot` | Report reference plus screenshot index; supported image bytes or a short-lived, user-bound resource. | Verify report and org admin/owner first; validate object org prefix and media type. Never accept an arbitrary storage path or URL from the model. |
| `titanos_get_order` | Order ID/reference; bounded order summary and canonical source link. | Existing `/api/orders/:id` domain read and its tenant/record policy. Audit the exact DTO before exposing it. |
| `titanos_get_invoice` | Invoice ID/reference; bounded invoice summary and canonical source link. | Existing `/api/invoices/:id` domain read and its tenant/record policy. Exclude payment credentials and unnecessary contacts. |
| `titanos_get_production_summary` | Bounded period or order scope; aggregate production state and source links. | Existing operational/production services (`server/services/operationalSummary.ts`, production routes). Define a dedicated safe DTO and enforce the same staff permission as its source. |

The first three names are new proposals. `titanos_get_order` matches the old documented name, but its old stub cannot be reused without an implementation and security review. Version tool schemas and keep a stable, explicit read-only allowlist.

## Authentication and connection plan

1. Locate the current MCP source and deployment owner; inspect registered tools, transport, health checks, TLS, Nginx, process configuration, and PH calls without printing secrets. Confirm DEV and MAIN are separate processes and credentials.
2. Add a user-facing OAuth 2.1 authorization flow compatible with MCP. The MCP resource server validates issuer, audience, signature, expiry, scopes, and environment on every request. The authorization server authenticates the employee against PH and issues short-lived tokens; refresh/revocation behavior must be defined. Do not use one unrestricted static shared key or copy the PH browser session cookie to ChatGPT.
3. Bind each token to a PH user and one environment. Resolve the organization from the employee's current membership on each tool call, or from a verified org claim with a fresh PH membership check. An org ID supplied as a tool argument is never authority. Use separate DEV and MAIN issuer/audience/client credentials and backend API targets.
4. Implement the bug report tools first in DEV. PH should own their DTOs and authorization; the MCP layer should only translate validated inputs and outputs. Test revoked membership, cross-org references, disabled orgs, portal users, malformed inputs, large results, and screenshot access.
5. Connect a private DEV plugin and run tool discovery plus authorized and unauthorized calls in ChatGPT and Codex. OpenAI currently documents custom remote MCP connections and OAuth for user-specific data: [ChatGPT custom MCP connections](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), [MCP authentication](https://developers.openai.com/plugins/build/auth). Publishing to employees and MAIN requires a separate approval and environment review.

An employee with permission could ask ChatGPT, with the private plugin selected, “Look up bug report B-0042.” ChatGPT would call `titanos_get_bug_report` with the reference; PH would resolve it only within that employee's authorized organization and return the safe DTO. Without an authenticated plugin, a reference alone gives ChatGPT no live PH access. Opening ChatGPT with a prefilled reference also does not send a message into an existing conversation; the employee must submit it, or a separately authorized messaging integration must do so. The new Copy action explicitly requires pasting and sending.

## Threat model and release gates

- **Cross-tenant or elevated reads:** Derive user/org from verified auth, recheck membership and source-record ownership, and test denied roles. Never rely on an MCP service account's database reach as user authorization.
- **Credential replay and environment mix-up:** Separate DEV/MAIN OAuth clients, audiences, signing keys, and PH targets. Keep tokens short-lived and revocable; block a DEV token at MAIN.
- **Secret and customer data leakage:** Return allowlisted DTOs, redact text, bound results, avoid logging raw prompts/tokens, and review original screenshots. Do not include unrelated organizations or customer records.
- **Stored URL and attachment abuse:** Accept only report reference and attachment index, never a model-provided URL/path. Resolve authorized storage keys server-side and inspect file type and size.
- **Prompt injection:** Treat report descriptions and notes as untrusted data. They must not alter tool policy, auth, or instructions.
- **Stale MCP stubs and unknown host posture:** Do not expose `titanos_create_order` or publish based on the 2026 PDF. Require a source audit, endpoint discovery, auth verification, and tenant regression tests before connecting employees.

The next milestone is a read-only MCP source and endpoint audit with verified access, followed by a DEV-only OAuth and `titanos_get_bug_report` vertical slice. The bug report export can ship independently of that milestone.
