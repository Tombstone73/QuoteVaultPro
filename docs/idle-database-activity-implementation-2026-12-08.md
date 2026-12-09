# Server idle database activity milestone (2026-12-08)

## Live evidence before this change

Read-only Railway deployment logs showed the following worker gates. These are runtime observations, not just source defaults.

| Environment | Deployment observed | Email queue | Stripe observation recovery | QuickBooks, Gmail, in-process prepress |
| --- | --- | --- | --- | --- |
| MAIN | Idle-mode release active December 7, 17:38 EST; worker startup 17:40 EST | Enabled, 60 seconds | Enabled, 60 seconds | Disabled |
| DEV | Overnight release active December 7, 19:33 EST | Disabled | Disabled | Disabled |

Each enabled MAIN worker queries PostgreSQL on an empty tick. Either one-minute schedule can prevent the configured five-minute Neon suspension window. The inspected Railway projects each showed one application service and no separate prepress service. A prepress process outside those projects remains unverified. DEV's overnight compute activity is not explained by these disabled workers. Neon Query Performance aggregated calls without an overnight time filter, so it could not identify DEV's idle query source.

## Implementation

- The email delivery worker now starts with a durable recovery check, wakes after committed invoice, statement, replacement, and status-notification enqueues, and schedules its next check from the earliest durable `available_at` / `send_after` deadline. The active queue retains one message per minute. Empty queues have no short-interval timer; the recovery sweep defaults to 30 minutes (`WORKER_BULK_INVOICE_EMAIL_RECOVERY_INTERVAL_MS`, minimum five minutes).
- Claim leases, provider-boundary review, idempotency, durable retry records, and canonical senders are unchanged. Restart and recovery sweeps still find expired claims and interrupted work. A failed database check retries after the active interval.
- Signed Stripe webhook and explicit confirmation paths still capture and apply payment observations immediately. The local-only observation recovery sweep defaults to 30 minutes and drains up to 20 full batches when recovery succeeds. Persistent failures remain durable for later retry; payment and invoice financial rules are unchanged.
- On the newer DEV code, the same email worker also recovers purchasing, proof, shipping, quote, organization, and reminder mail. Its due-time check includes those pending queues, and the organization/reminder routes wake it after commit. DEV's committed refund recovery also drains a bounded backlog per sweep.
- QuickBooks and Gmail worker gates remain off by default; no automatic sync schedule was introduced. Manual paths remain in place. In-process prepress remains opt-in.

The two MAIN empty-queue sweeps previously ran about 120 times per hour combined. With no queued work, their new recovery schedules are about four sweeps per hour combined, a 96.7% reduction in sweep frequency. This is a source-level expectation, not a measured Neon saving.

## Remaining activity and release limits

Hourly line receipt, portal cart, and assistant image retention tasks still touch PostgreSQL; session pruning runs at a randomized interval around 15 minutes; thumbnail and asset-preview fallback sweeps run every six hours in production. These can wake a suspended compute periodically but should not alone prevent a five-minute idle window. Legitimate requests, open browser work views, and any external processes can also keep computes active. DEV's overnight source remains unidentified.

No schema migration or environment configuration change is required. This branch is held locally for later integration; neither DEV nor MAIN has received this milestone. Do not infer actual compute savings until a later overnight Neon measurement after deployment.
