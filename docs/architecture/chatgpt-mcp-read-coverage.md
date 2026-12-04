# DEV ChatGPT MCP read coverage

The MCP resource server exposes two generic tools, `titanos_discover_reads` and
`titanos_read`. Discovery is generated from the canonical capability registry
and the Assistant read-tool registry. A read appears only when it has a
registered adapter, an eligible read capability, a current PH permission grant,
and no browser page-context dependency. At this revision, 28 of 31 registered
read capabilities meet those conditions for an owner. Execution uses the registry's input
and result contracts, timeout, and current tenant authority. The separate
`titanos_get_bug_report` tool remains available under `bug_reports:read`.

The registered read inventory currently covers tenant-scoped identity and
relationship investigation for orders, customers, contacts, quotes, order
lines, artwork metadata, production jobs, fulfillment, pickup activity,
shipments, and invoices. It also covers native order and quote reads, product
summaries and PBV2 pricing, production and due-date summaries, selected invoice
and customer analytics, operational reports, and vendor and purchase-order
search/detail. Search pagination is available where the underlying read
contract supports it; discovery itself is paginated.

This is **not full parity with every human-readable page**. The canonical
read-tool registry does not yet provide authorized file bytes, full prepress
and proof records, material and inventory detail, invoice payment-allocation
detail, saved report search, or all application settings. Artwork investigation
returns metadata, not file content. Page-context-only reads are excluded from
MCP because the external caller has no trusted browser page. These gaps need
native, tenant-scoped read contracts and adapters in the application layer;
the MCP gateway should then discover them without another wrapper.

`business:read` is a separate OAuth scope for generic reads. The Ory DEV
public client and the ChatGPT connector must request it, while retaining
`bug_reports:read` if bug-report access is desired. The resource audience,
client identity, callback, and existing `offline_access` setting stay the same.
No Railway variable or MAIN setting changes are required by this code change.
