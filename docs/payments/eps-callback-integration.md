# EPS hosted callback: confirmed transport, posting blocked

Status: partial integration only. No automatic payment result acceptance or
posting is enabled. This release is not certification or live EPS activation.

## Evidence inspected (2026-11-03)

- EPS support email dated 2026-10-29, message `1a1898a00a5e6bd7`, confirms
  `successurl`, `failureurl`, `responseurl` on `getptk`, and HTTP POST with JSON
  to the supplied response URL.
- The owner's 2026-11-03 request, message `1a1a302bbcd9f89a`, asks for actual
  approval/decline callback examples, authentication, independent verification,
  and delivery retry behavior.
- EPS's latest reply, message `1a1a3296abf9ad09`, says the additional information
  has been requested and a reply will follow when available.
- Vendor-supplied Enhanced Gateway API Documentation v1.02, sent in message
  `19e8a52ebf7d3662`, was inspected in full. Hosted flow is on PDF pages 12-14;
  transaction JSON on pages 16-17 is a synchronous token-sale response, not a
  documented callback. It does not establish callback schema, currency,
  callback authentication, authoritative transaction lookup or retry semantics.
  Its final documentation-site reference has no actual URL.

The confidential manual is not added to Git. A synchronous response's
`TransactionResult`, `TransactionID`, `ApprovedAmount`, `BusinessId`, etc. must
not be assumed to describe the callback contract. The outgoing `apikey` header
is not evidence that incoming notifications use that authentication mechanism.
A PTK, guessed signature header, IP address or browser return is not verification.

## Existing canonical implementation

- `epsGatewayClient.ts`: authenticated outgoing hosted PTK request, hosted URL,
  synchronous response normalization, existing test/live client selection.
- `paymentProvider.service.ts`: invoice/tenant validation, pending `payments`
  attempt, manual staff confirmation, unique provider transaction/idempotency
  indexes, transactional invoice rollup through
  `reconcileInvoicePaymentStateInTransaction`, and existing workflow/audit hooks.
- `paymentReceiptHistoryService.ts`: canonical standalone receipts and reliably
  linked grouped allocations; no grouping by guessed dates/amounts.
- Staff EPS hosted initiation/manual confirmation remain unchanged. Other EPS
  transaction modes remain disabled. Portal automatic EPS settlement remains
  blocked by its existing contract.

## Safe changes delivered

`buildHostedPtkRequest` can include the three support-confirmed URL fields.
Optional server environment inputs are `EPS_HOSTED_SUCCESS_URL`,
`EPS_HOSTED_FAILURE_URL` and `EPS_HOSTED_RESPONSE_URL`; no environment/settings
were changed. With no inputs, the existing outgoing request is unchanged.
Destinations must be HTTPS and cannot embed credentials or fragments. URLs are
not accepted from a browser request and do not authorize payment confirmation.

`POST /api/payments/eps/response` is mounted before the general JSON parser and
application request logging. It enforces HTTPS, JSON object syntax, 64 KiB body
limit and no compressed bodies. Errors are structured and never echo input.
GET/browser redirects return 405. Every otherwise valid POST returns
`503 EPS_CALLBACK_VERIFICATION_UNAVAILABLE`: no 2xx acknowledgment, acceptance,
state transition, lookup, callback-content persistence, or payment posting.
Only an opaque rejection reference and structural category are logged.

This is an intentionally closed boundary, not a verifier adapter stub that can
be switched on with a boolean, API key or guessed signature. No callback fields
are interpreted as authoritative. Real callback validation and canonical
posting must be implemented after the missing vendor contract is obtained.

## Documentation required before completion

1. Actual approved/declined/pending JSON, field casing/envelope, finality and
   capture semantics; transaction/notification/PTK/merchant identifiers.
2. Exact amount precision and currency semantics, including whether currency is
   present or fixed by an independently verified merchant account contract.
3. Signature/authentication specification, raw-body bytes, timestamp/replay
   window, secret provisioning and rotation; or a documented read-only EPS
   transaction verification endpoint and its credentials/response semantics.
4. Retry schedule, duplicate event identity, out-of-order behavior, expected
   response statuses, redelivery/manual replay support and retention.
5. A verified unique merchant/account-to-tenant mapping and test/live boundaries.
   Callback-supplied tenant/payment IDs must never grant tenant authority.

## Remaining implementation after EPS responds

- Validate the documented callback/authentication, correlate to a durable existing
  attempt and immutable merchant/mode/amount/currency, and handle notifications
  arriving around attempt creation. Existing ticket IDs identify invoices, not
  necessarily unique attempts; do not guess attempt identity.
- Use canonical payment/receipt/allocation operations in one transaction,
  enforcing duplicate and stale/out-of-order protections. Manual confirmation
  must remain a separate authorized staff action; never route untrusted JSON
  through `recordHostedResult` as though it were manual evidence.
- Ensure the original receipt identity and accounting synchronization remain
  canonical. Preserve verified captures against later stale pending/decline
  notifications and reconcile uncertain outcomes authoritatively.
- Drive customer returns from authorized canonical payment status. A success or
  failure return URL does not establish that status. Show pending until actual
  verified persistence; never use query flags as payment confirmation.
- Test genuine verified approvals/declines/pending, concurrent duplicate posting,
  allocation, accounting readback and forced transactional rollback on isolated
  PostgreSQL before enabling automatic acceptance.

## Validation boundaries and activation

Focused HTTP/client tests cover the closed boundary and unchanged hosted/manual
routes. Isolated PostgreSQL tests snapshot actual payment, invoice, receipt and
financial audit rows across two tenants before and after untrusted claims,
retries, mismatches, malformed requests and browser returns. They prove no
financial mutation, not successful EPS verification, approval or rollback.

Do not set the response URL on live EPS traffic yet: this endpoint deliberately
rejects every notification and EPS redelivery behavior is unknown. No payment
credentials, settings, live transactions, workers or external services were
activated. No real invoice/customer records were used. Deployment and live EPS
verification are outstanding and require the completed vendor contract,
sandbox/certification evidence, reviewed environment URLs and separate activation.
# Hosted Merchant Currency Rollout

**Dependency boundary (compared with DEV `049d334d5`):** `npm run build`, `npm run start`, and `server/index.ts` do not invoke `release:eps-preflight`. Migration 0289 creates the evidence table and an aggregate view; it neither requires a merchant row nor modifies existing checkouts. An empty table does not prevent boot, chat, or ordinary non-EPS operations. A successful health check is therefore not evidence of a safe EPS traffic cutover.

The compatibility change is in the shared **native** `prepareEpsCheckout` and `createHostedSession` functions in `paymentProvider.service.ts`. Browser start/resume and reviewed preparation now require an exact merchant/mode/currency binding and current full balance. An unmapped active merchant cannot start a new checkout; a legacy pending session is not silently reusable. `recordHostedResult` retains an approved but unmatched receipt for reconciliation instead of applying it to the invoice. Neither staging an attestation nor inspecting a recorded request posts money. The deployment preflight's *fleet-wide* `missing_mappings` and `pending_legacy` counts are deliberately more conservative than these per-request checks. Its legacy count filters for pending hosted rows without evidence version `1`, not every pending EPS payment.

Deploy in two releases. First apply the additive `0289_eps_merchant_currency_evidence` migration and ship the native currency evidence settings panel and its admin endpoints **before cutting over the checkout handlers**. No row is backfilled from an organization's default, an invoice, a country, or an API key. Do not enable new checkout code first or use a compatibility switch that assumes USD.

An active organization owner or administrator opens **Settings > Integrations > EPS > Hosted merchant currency**. Select the saved test or live merchant, click **Load saved merchant**, verify its identity against the saved account, and check its **hosted transaction currency** in the processor portal, statement, or written processor confirmation. Enter the two-decimal ISO currency, select the source, attest, and save. Selecting the environment for verification does not switch the active payment environment. Do not upload statements, send chat credentials, or enter a key in this panel. An ambiguous statement or payout currency alone is not evidence of the charge currency. Leave that mapping missing and obtain processor confirmation.

Count one verification per organization, saved merchant account, and mode (up to two for each organization, including separate attestations if test and live account numbers match). Authorized deployment operators can inventory counts only: `SELECT required_mappings, missing_mappings, active_missing FROM eps_currency_rollout_coverage`. Before enabling the new handlers, require `missing_mappings = 0` for all configured modes, or defer the cutover. If an obsolete merchant is intentionally retired, remove it through native settings and recount. Existing pending hosted sessions also require review: finish or reconcile them before cutover; do not generate replacements for uncertain receipts. The coverage view does not count in-flight sessions. Use `SELECT count(*) FROM payments WHERE provider='eps' AND eps_mode='hosted_cnp' AND status='pending'` as a separate readiness check. Resolve in-flight sessions without discarding received funds. No environment or provider calls are needed for inventory or verification capture.

The checkout release requires an exact currency match for the server-selected organization, saved merchant and mode, and binds hosted reservations to the evidence revision. Unknown or changed bindings require review before another provider call. Updating evidence creates a new revision; it does not modify earlier attestations.

**Single full promotion:** install the additive migration before evaluating a candidate and keep existing traffic on its current revision. Stage evidence on an authenticated settings-only deployment or restricted candidate admin panel. The panel stages a one-time 15-minute actor/tenant-bound handle, then submits it to the PH operation. Only the panel accepts the human assertion. Freeze EPS configuration changes and new legacy starts during final inventory. Make `npm run release:eps-preflight` a required **pre-traffic promotion hook**, using an explicitly supplied read-only `EPS_PREFLIGHT_DATABASE_URL`. Exit 0 permits cutover; exit 2 means missing mappings or unresolved pre-evidence sessions; exit 1 means inventory is unavailable. Missing schema or credentials is never a pass. It is not a normal process-start check: preventing the existing service from restarting would make verification and reconciliation harder. Do not promote a candidate when the deployment system cannot guarantee this ordering. Per-request currency verification remains mandatory after cutover, even if configuration subsequently changes.
