# Idle database activity audit (2026-12-07)

This is a source and local validation audit of the current checkout. Production and DEV worker environment overrides were not available in the signed-in Railway workspace. The authenticated production QuickBooks worker-status endpoint returned `Unauthorized`, so source defaults must not be presented as verified live settings. No deployment or production database test was performed.

## Client polling

The shared browser activity signal in `client/src/hooks/useAutomaticPolling.ts` uses one local timer per document. Its default idle threshold is 10 minutes; `VITE_APP_IDLE_TIMEOUT_MS` can override it at build time. Pointer, keyboard, touch, scroll, focus, and visibility events update it. API responses and component renders do not. Hidden documents sleep immediately. Waking refetches only active operational summary, approval, and proofing queue queries; other cache and form state remains in place.

The following automatic requests now stop after idle or on document hide: operational sidebar (120 seconds), Home and Approvals counts (120 seconds), Staff Proofing queue (90 seconds), inbound import status when no job is active (30 seconds), Gmail acknowledgement status (10 seconds), Gmail mailbox status (15 seconds), Local Bridge agent lists (15 seconds), and general print diagnostics (5 seconds). Three open sidebar windows would therefore avoid up to 90 operational-summary requests per hour after all three become idle. The existing 120-second active sidebar interval is unchanged.

Active import, print, prepress, invoice delivery, preview-generation, and AI progress polls remain available. `client/src/components/production/ProductionItemFocus.tsx` retains its 5-second live station poll as an unattended production-view exception. `client/src/pages/PrepressProductionPageV2.tsx` retains its conditional 10-second queue poll while it has items, also potentially keeping Neon active if that view is left open. Other conditional progress poll sites include `client/src/hooks/usePrepress.tsx` (2/10 seconds), `client/src/hooks/useInvoices.ts` (5 seconds), `client/src/hooks/usePortal.ts` (120 seconds for live UPS tracking), attachment/preview components, print job views, and `client/src/pages/admin/BugReportsPage.tsx` (3 seconds while AI work is active). These are work-dependent, not a general idle heartbeat.

## Server recurring consumers

Intervals below are source defaults and can be overridden by environment variables. A consumer marked **yes** can issue PostgreSQL work more often than Neon's stated five-minute suspend window when enabled and idle. A slower consumer can still wake a suspended compute periodically.

| Consumer and source | Default interval | Empty-state work | Prevents suspension? |
| --- | ---: | --- | --- |
| QuickBooks legacy sync, `server/index.ts`, `server/workers/syncProcessor.ts` | 60 min, now opt-in | Reads `accounting_sync_jobs` when enabled | No by default; periodic wake if enabled |
| QuickBooks invoice/payment queue, `server/index.ts`, `server/services/quickbooksSyncQueueWorker.ts` | 60 min, now opt-in | Reads connected organizations before checking queue | No by default; periodic wake if enabled |
| Inbound Gmail discovery, `server/index.ts`, `server/storage/inboundEmailImport.repo.ts` | 60 sec, opt-in plus mailbox enrollment | Can check mailbox/import state | **Yes if enabled** |
| Inbound email import recovery, same files | 30 sec, opt-in plus organization enrollment | Checks recoverable jobs | **Yes if enabled** |
| Inbound email draft preparation, `server/index.ts`, `server/services/inboundOrders/inboundEmailProcessingConfig.ts` | 30 sec, opt-in plus organization enrollment | Attempts queue claim | **Yes if enabled** |
| Gmail acknowledgement, `server/index.ts`, `server/services/inboundOrders/inboundGmailAcknowledgementPolicy.ts` | 30 sec, opt-in plus organization enrollment | Attempts queue claim | **Yes if enabled** |
| Bulk invoice/statement/order-status email queue, `server/index.ts`, `server/services/invoiceBulkEmailQueue.service.ts` | 60 sec, production default on | Attempts durable claim and expired-claim recovery | **Yes** |
| Stripe observation reconciliation, `server/index.ts`, `server/services/stripePaymentReconciliationService.ts` | 60 sec, production default on | Selects pending/error webhook events | **Yes** |
| Shipment tracking, `server/index.ts`, `server/services/shipmentTrackingService.ts` | 60 sec, opt-in | Selects active shipments | **Yes if enabled** |
| Invoice reminders, `server/index.ts`, `server/invoiceReminderJob.ts` | 60 min, opt-in (including legacy flag) | Checks eligible reminders | No continuous prevention; periodic wake if enabled |
| Line-create receipt cleanup, `server/index.ts`, `server/services/lineCreateRequests.ts` | 60 min, unconditional | Runs bounded delete even when empty | No continuous prevention; hourly wake |
| Portal cart retention, `server/index.ts`, `server/services/portalStorefrontCartRetention.ts` | 60 min, unconditional | Selects expired carts/files | No continuous prevention; hourly wake |
| Assistant pending image retention, `server/index.ts`, `server/services/assistantImageAttachments.ts` | 60 min, unconditional | Selects expired images | No continuous prevention; hourly wake |
| Thumbnail fallback, `server/index.ts`, `server/workers/thumbnailWorker.ts` | 6 hours, production default on | Sweeps eligible attachments | No continuous prevention; periodic wake |
| Asset preview fallback, `server/index.ts`, `server/workers/assetPreviewWorker.ts` | 6 hours, production default on | Sweeps pending assets | No continuous prevention; periodic wake |
| Session-store prune, `server/localAuth.ts` or `server/replitAuth.ts`, installed `connect-pg-simple` | Randomized 7.5–22.5 min around 15 min | Deletes expired sessions | No continuous prevention; periodic wake |
| Upload cleanup, `server/services/chunkedUploads.ts` | 6 hours, production default on after upload route initialization | Local file inspection/deletion, no routine PostgreSQL read found | No database wake in the inspected path |
| Separate/in-process prepress worker, `server/prepress/worker/poller.ts`, `cleanup.ts` | 10 sec job claim; 30 min cleanup, only if process/flag started | Claims queued jobs through PostgreSQL | **Yes if deployed/enabled** |

`GET /api/health` in `server/routes/system.routes.ts` and `GET /objects/health` in `server/routes/attachments.routes.ts` have no direct database query. A cookie-free health probe does not need a session lookup; a request with a session cookie can read the PostgreSQL session store. `server/db.ts` creates a lazy Neon pool with no application heartbeat. The installed pool closes idle clients after about 10 seconds, so the pool itself is not an identified suspend blocker. Startup migrations and schema probes touch PostgreSQL once per process start, not on an idle timer.

## Integration behavior and remaining limit

QuickBooks workers now default off even in production. The existing manual selected-sync and flush routes still invoke canonical services. Legacy manual pull/push requests explicitly trigger a bounded, organization-scoped job drain after their jobs are queued. Gmail discovery and recovery workers already require explicit worker and tenant/mailbox opt-in; manual intake paths remain separate. No future automatic QuickBooks schedule was added.

This milestone does **not** prove Neon can sustain suspension in production. The production-default 60-second invoice email and Stripe recovery sweeps remain legitimate workflow/recovery mechanisms and continue to query an empty queue. Changing those delivery/recovery cadences safely requires a separate milestone with queue wakeup, restart recovery, and multi-replica tests. Live environment overrides, production traffic from other clients, and independently deployed prepress processes are also unverified.
