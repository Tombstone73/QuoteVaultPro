# Milestone B3: operational badge delivery

## Runtime contract and rollout

The backend keeps the B1 in-process, best-effort post-commit publisher. A single
Railway **process** must own both mutation handlers and SSE clients. This is a
deployment assertion, not a discovery mechanism: process-local events cannot
cross replicas, and neither sequence numbers nor count snapshots survive a
restart. Do not set the flags for more than one backend process. The stream
returns 503 unless all three backend settings are explicit:

- `OPERATIONAL_BADGE_MODE=events`
- `OPERATIONAL_BADGE_SINGLE_PROCESS=true`
- `RAILWAY_REPLICA_COUNT=1`

The DEV Vercel build uses `VITE_OPERATIONAL_BADGE_MODE=events` to disable
sidebar polling and connect one credentialed SSE stream per authenticated
application shell. The build-time default is polling. Enable the Railway
settings before building DEV with the Vite flag. If topology changes, disable
the Vite flag and redeploy polling mode until a shared transport exists.
MAIN defaults to polling; this milestone does not enable event-only MAIN.

The rollback is to remove or set `VITE_OPERATIONAL_BADGE_MODE=polling` on
Vercel and redeploy. The existing 120-second sidebar polling path remains.
The server event settings can then be removed. B1/B2 producers remain active
but have no interested subscribers and perform no count work.

## Delivery and authorization

`GET /api/operational-summary/events` uses existing session authentication
and tenant context. EventSource uses `withCredentials` across the configured
Vercel-to-Railway CORS boundary; no token or tenant identifier is placed in
the URL. Tenant membership, role, active organization and badge preference
are checked on connection. The stream never carries records or customer data.
Approval counts are calculated only when an authorized approver is interested
and are withheld from other roles. The connection limit is 12 per user/tenant
and 100 per tenant. The socket closes after at most five minutes (or sooner
at cookie expiry), causing a new authenticated request that picks up revoked
memberships and permission changes. Heartbeats are comments every 25 seconds
and do not query the database. Logout, tenant switching and unmount close the
browser connection. A stale indicator appears during reconnect. The client
backs off to at most 30 seconds rather than starting a polling fallback.

## Shared counts and recovery

The coordinator batches post-commit dependencies per tenant, computes only
selected canonical count branches, and sends a count payload to every
eligible subscriber. The full summary endpoint keeps its response contract;
the selected-count API reuses the same predicate branches. The Orders Open
count also updates the Orders tab's React Query cache. Existing report,
invoice, list and detail retrieval remains independent. Streamed sidebar
counts use distinct cache keys, so partial badge snapshots cannot overwrite
the full operational-summary response or the Approvals page's list response.

The first interested tenant subscriber triggers a complete snapshot. Events
arriving during that calculation queue a later targeted update. Each count
message has a process generation and tenant-local version. On reconnect,
the server supplies a snapshot; a new generation or a restarted tenant state
does not rely on the old sequence. Failed calculations mark clients stale and
retry with capped backoff. The coordinator drops tenant state after the last
subscriber leaves. It never computes counts for tenants with no subscribers.

Organization transactional and QuickBooks import resets emit one tenant
recovery event after their database transaction commits. Production map and
legacy production bypass repairs use the same recovery path; the production
map route is atomic. A historical production bullet repair stages the Open
count when it changes the saved pill. Failed transactions publish nothing.
The Order-detail billing projection can update `orders.billingStatus` and
`orders.updatedAt`, but the current Open, queue, and invoice-ready count
predicates do not depend on those fields; the read path was left intact.

The fulfillment scheduler finds the next future pickup or latest-shipped
retention boundary with the existing organization duration, then requests
only the fulfillment count at that boundary. It reloads after fulfillment
events and configuration changes, cancels deadlines when the last listener
leaves, and rebuilds on first subscription after a restart. No timer polls
the summary. Shipped candidates are grouped by Order to mirror the
canonical latest-shipment anchor. The canonical fulfillment count remains
the final eligibility authority.

## Repeatable local measurements and limits

Theoretical existing polling baseline is 30, 90, and 300 full-summary GETs
per hour for 1, 3, and 10 continuously open windows, respectively, launching
360, 1,080, and 3,600 top-level count branches. These are configured rates,
not measured Neon traffic.

In the deterministic coordinator harness, 1, 3, and 10 subscribers each
caused **one** shared initialization calculation and **one** targeted
calculation for a relevant event. An additional simulated idle hour caused
**zero** count calculations in each case. An unrelated mutation produces no
event and therefore no coordinator calculation. SSE reconnection with a live
tenant state reuses its cached snapshot; a restart or last-subscriber exit
requires one new authoritative calculation. These are unit-level call counts,
not database query, latency, network, memory, or cost measurements.

No isolated `TEST_DATABASE_URL` was configured in this workspace. Actual
PostgreSQL commit/rollback ordering across Order, proof, prepress, production,
fulfillment, invoice and inbound transactions remains unverified. API latency,
database connection waits, event propagation latency, memory growth under
live load, and Neon savings remain unmeasured. The authenticated stream and
multi-client tests use isolated fakes. A Railway replica change, an out-of-band
database repair, or an uninstrumented future writer requires polling mode or
a compatible shared transport before relying on event-only counts.

## DEV acceptance and B4 gate

On DEV, first verify one backend process and the three server flags. Then
enable the Vercel flag and use one, three, and ten windows across at least two
employees. Check initial counts, staff/portal/worker mutations, approval
visibility, a second tenant, logout, company switch, sleep/reconnect, restart,
reset in an isolated fixture, and retention expiry with a short isolated
duration. Confirm no recurring `/api/operational-summary` request during
idle time and one affected calculation per tenant event in backend metrics.
Do not execute an organization reset on live DEV or MAIN business data.

B4 is **not ready** for permanent polling removal or MAIN event-only mode
until isolated PostgreSQL transaction tests and live DEV acceptance establish
producer coverage, topology, retention behavior, and measured idle traffic.
Other application-wide invalidations identified in the B0/B2 inventory remain
separate performance work.
