# Final idle database scheduling milestone (local, 2026-12-08)

This change is based on commit 48f0a031b and remains local. It does not change Neon settings, deploy, or enable event-driven sidebar mode.

| Database consumer | Previous default | New default | Normal work |
| --- | --- | --- | --- |
| Stripe observation recovery | 30 minutes | Four hours, UTC epoch-aligned | Signed webhooks and explicit confirmations still apply immediately |
| Invoice email exceptional recovery | 30 minutes | Four hours, UTC epoch-aligned | Enqueue wakes the durable worker; due-time timers and 60-second active spacing remain |
| Session physical prune | Randomized around 15 minutes | Daily at 00:00 UTC | Session reads still require an unexpired database row |
| Line-create receipt cleanup | Hourly, 1,000 rows/run | Daily at 00:00 UTC, up to 24 batches of 1,000 | Expired request keys are rejected before receipt lookup |
| Portal cart and assistant image retention | Hourly, 25 candidates/run | Daily at 00:00 UTC, up to 600 candidates/run | Existing 90-day/30-day retention and reference guards remain |
| Thumbnail and asset-preview fallback | Six hours | Daily at 00:00 UTC | Upload, import, asset creation, and authorized-read triggers remain |

Stripe uses WORKER_PAYMENT_RECONCILIATION_INTERVAL_MS. Invoice exceptional recovery uses WORKER_BULK_INVOICE_EMAIL_RECOVERY_INTERVAL_MS; active email spacing remains configurable through WORKER_BULK_INVOICE_EMAILS_INTERVAL_MS. Thumbnail and asset-preview worker interval overrides and their legacy aliases remain supported. An explicit interval override can change the aligned window frequency.

The email scheduler keeps an already planned retry timer when an exceptional recovery sweep fails. A failed idle recovery waits for the next four-hour window; an explicitly awakened or scheduled job retries after the existing active interval. Both recovery workers run once on process startup. Daily database retention also runs on startup, while session pruning waits for the next UTC midnight. Each retention task catches its own error, and the timer waits for the current run before scheduling another window.

The installed connect-pg-simple version filters session reads with an expiration predicate independently of physical pruning. Its automatic prune timer is disabled in both auth modes and replaced with daily cleanup. Authentication, revocation, and cookie settings were not changed.

The six-hour chunked-upload cleanup inspects local files rather than querying PostgreSQL, so its interval remains unchanged. Optional QuickBooks, Gmail, shipment-tracking, and prepress workers keep their existing gates and schedules. A separately deployed prepress poller, if active, could still prevent Neon suspension; its deployment state is outside this milestone.

No production or DEV database test, deployment verification, or overnight usage measurement is part of this local milestone. Compute savings must be measured after a later authorized deployment.

## Staff recovery queues

These workers recover committed work at startup and use one-shot timers for known eligible work. Support AI uses an aligned four-minute fallback, shortened to half the configured pending window when needed (one-minute minimum). Its existing jobs still start after commit. Recovery only runs pending work within its configured age window. An ambiguous processing attempt remains subject to the native stale-status handling.

Order-create effects keep their one-minute eligibility delay and one-minute missed-wake check. UPS queue recovery keeps the two-minute grace for unattended browser submissions and the one-minute missed-wake check; reviewed submissions can recover as soon as they are found. Artifact staging also keeps the one-minute missed-wake check. When inline staging is disabled, a committed submission wakes the enabled worker immediately. UPS and artifact claims can precede a carrier charge or storage write, so an interrupted claim is never reset for automatic replay.

The retained short checks preserve the existing worst-case discovery cadence for staff waiting on an order, carrier operation, or staged file. A Railway in-process timer cannot wake a sleeping container. No existing independent wake was verified for these deadlines. The retained checks can still keep Neon active. Actual production compute and suspension must be measured separately after release.
