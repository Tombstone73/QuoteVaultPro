# Operational sidebar badges: B4 validation record (2026-12-02)

## Decision

**NOT READY for MAIN event-only rollout.** DEV remains in polling mode. No
Railway or Vercel event-mode flags were changed. This milestone supplies a
focused delivery fix and an isolated PostgreSQL commit/rollback regression,
but canonical workflow coverage and live multi-window acceptance remain open.

## Validation completed

- A disposable PostgreSQL 16 container, bound to `127.0.0.1:55432`, ran the
  new `operationalEventTransaction.postgres.integration.ts` suite. A nested
  scope published one deduplicated event only after `COMMIT`; a separate pool
  connection read the committed state in the subscriber. A `ROLLBACK` left no
  row and published no event. Both tests passed. This verifies the event-scope
  contract with real PostgreSQL transactions, not all canonical mutation paths.
- Coordinator, event-scope, SSE, client cache, invoice/inbound/approval producer,
  and retention scheduler focused suites passed. The coordinator test covers
  one, three, and ten subscribers sharing a single calculation per affected
  event. These are deterministic call counts, not live database measurements.
- A subscriber callback exception previously entered the coordinator's count
  failure handler after a successful calculation, which could produce stale
  notices and unnecessary retries. Subscriber notifications are now isolated;
  one failed listener cannot block other listeners or recalculate counts.
- Scoped syntax transpilation and `git diff --check` passed. The broad
  TypeScript run was stopped because B4 calls for scoped checking. The
  `operationalSummary.test.ts` suite could not initialize without an app
  `DATABASE_URL` in the pure-test runner and is not counted as passed.

## PostgreSQL fixture limitation

The disposable database was created from the repository schema with
`db:push`. That bootstrap reported foreign-key ordering errors even after
adding the declared unique indexes for `ink_master_printers`,
`purchase_orders`, `shipment_tracking_states`, and `shipments`. Drizzle Kit
returned process code zero while logging the errors. The resulting schema
contains the core tables required by the new event-scope test but is not a
complete canonical workflow fixture. An attempt to run the existing order
workflow suite against it did not complete and was interrupted; it is not a
pass. Order creation/cancel/reopen, staff/portal proof, prepress, production,
fulfillment, invoice, inbound, and exceptional reset paths still require
isolated PostgreSQL validation against a complete fixture. No DEV or MAIN
business database was used for destructive tests.

## DEV topology and configuration observed

- The Railway `PrintersHero-DEV` Development project showed one service,
  `Printershero-DEV`, with **1 Replica**, sourced from `dev`, built with
  `npm run build`, and started with `npm run start`. The package start script
  runs one Node entry point (`node dist/index.js`). The Railway service variable
  `WORKERS_ENABLED` was `false`. Runtime PID count, other external writers,
  and deployment overlap were not independently measured.
- Railway service variables did not include `OPERATIONAL_BADGE_MODE` or
  `OPERATIONAL_BADGE_SINGLE_PROCESS`. The eight Railway-provided variables
  shown in the UI did not include `RAILWAY_REPLICA_COUNT`; that guard also
  needs explicit configuration for event mode.
- The separate Vercel `printershero-development` project serves
  `dev.printershero.com`. Its environment variable list did not include
  `VITE_OPERATIONAL_BADGE_MODE`. Source routes the DEV web host to
  `https://api-dev.printershero.com` and uses a credentialed `EventSource`;
  the deployed `VITE_API_BASE_URL` value and end-to-end stream timeout/CORS
  behavior were not verified.

## Idle and reauthentication cost

In event mode, the sidebar disables its two-minute full-summary interval and
holds one stream per app shell. A server heartbeat is sent every 25 seconds
without a count query. The server closes streams after at most five minutes
to recheck session, tenant, role, and badge preference. The normal authenticated
reconnect path has at least these database reads: session lookup, passport user
lookup, password-change identity lookup, active-org user lookup, membership
lookup, and organization settings lookup. This is **six reads per reconnect by
source inspection**, before fallback branches or recovery. One, three, and ten
continuously open windows imply approximately 12, 36, and 120 reconnects per
hour, or 72, 216, and 720 authentication/authorization reads per hour. This is
a model, not measured SQL traffic. A five-minute reconnect cycle may prevent
Neon's five-minute inactivity suspension; zero idle *count* queries does not
mean zero idle database queries or proven cost savings. No live idle or Neon
cost measurement was made.

Retention timer behavior and subscriber cleanup passed deterministic tests;
actual shortened-duration PostgreSQL retention, count failure/recovery under
live traffic, browser sleep/reconnect, logout, org switching, permissions,
cross-tenant isolation, and three-window DEV synchronization remain unverified.

## Activation and rollback

Keep DEV polling enabled until the complete isolated workflow fixture passes,
actual writer topology is confirmed, and live DEV acceptance covers at least
the former two-minute poll interval and preferably one five-minute reconnect.
Then activate Railway's three guards on DEV and Vercel's DEV build-time flag,
with a new Vercel deployment. Do not enable MAIN. To roll back an activated
DEV release, set `VITE_OPERATIONAL_BADGE_MODE=polling` in the DEV Vercel project
and redeploy the frontend first; then remove or disable the three Railway
event-mode guards. Confirm the ordinary full-summary endpoint remains healthy.
