# Operational sidebar badges: Milestone B coverage audit

## Status and decision

The event-driven replacement is **not implemented**. The existing 120-second
sidebar poll remains. An authenticated SSE connection with an in-memory bus is
plausible for the reported single Railway replica, but an SSE endpoint cannot
observe committed mutations by itself. There is no central post-commit event
source. Relevant writes are distributed across routes, repositories, services,
portal operations, and workers. Removing the poll before each badge has
producer coverage would leave other open windows stale indefinitely. Client
mutation-success handlers cannot cover portal and worker writes.

The concrete prerequisite is a typed, tenant-scoped post-commit publisher at
every canonical workflow boundary in the table below, with before/after
membership checks using data already loaded by those boundaries. A coverage
test must enumerate producers and prove failed and unchanged transactions emit
nothing. Only then add one authenticated SSE stream per window, a per-tenant
coalescing calculator that computes affected counts once for all subscribers,
an authoritative reconnect snapshot, a restart recovery path, and a deployment
guard that rejects multiple replicas without a shared transport. Fulfillment
retention needs a separate next-boundary timer, restored on restart. These
pieces must pass the multi-window tests before removing polling.

## Badge dependency and producer inventory

This is a static owner inventory, not proof that every producer is instrumented.

| Badge | Canonical count inputs | Representative mutation owners |
| --- | --- | --- |
| Orders | `orders.state`; saved status-pill catalog key or legacy Complete value | `server/services/orderStateService.ts`, `server/services/orderStatusPillService.ts`, `server/services/orderCancellationService.ts`, `server/services/portal.service.ts`, `server/routes/orders.routes.ts` |
| Inbound Orders | `inboundOrderRecords.status` | `server/storage/inboundOrders.repo.ts`, `server/services/inboundEmailIngestionService.ts`, `server/services/inboundOrders/InboundArchiveResolutionService.ts` |
| Design | Line-item `workflowState`; parent order state | `server/services/lineItemWorkflowService.ts`, `server/services/productionScheduling.ts`, `server/routes/orders.routes.ts` |
| Proofing | `listProofingQueue` eligibility, including current proof and line-item/order workflow | `server/services/proofingService.ts`, `server/services/portal.service.ts`, `server/routes/orderLineItemFiles.routes.ts` |
| Prepress | Line-item state and `requiresPrepress`, order state/status, proof versions and completed prepress sessions | `server/routes/prepress.routes.ts`, `server/services/productionReturnToPrepressService.ts`, `server/services/proofingService.ts` |
| Production overview, flatbed, roll | Production jobs, station configuration, active ownership and grouped-run eligibility | `server/services/productionScheduling.ts`, `server/services/canonicalProductionOperations.ts`, `server/services/productionRunService.ts`, `server/routes/productionJobs.routes.ts` |
| Fulfillment | Canonical ready/remaining quantities, tickets, shipment history, method, and elapsed pickup/shipped retention | `server/services/fulfillment/service.ts`, `server/services/fulfillment/repository.ts`, `server/fulfillmentService.ts`, `server/routes/orders.routes.ts` |
| Invoice counts | Invoice status/history, email send logs, order/job readiness and send status | `server/invoicesService.ts`, `server/services/invoiceSendLifecycleAutomation.ts`, `server/services/quickbooksSyncQueueWorker.ts`, `server/routes/mvpInvoicing.routes.ts` |
| Approvals | Pending quote approvals (separate sidebar request) | `server/routes/quotes.routes.ts`, `server/storage/quotes.repo.ts`, `server/services/portal.service.ts` |

The operational summary currently launches 12 top-level count branches
(`server/services/operationalSummary.ts`); several branches perform additional
queries. `GET /api/orders/:id` in `server/routes/orders.routes.ts` calls
`recomputeOrderBillingStatus` during a read. Its business dependencies need a
separate review before changing it.

## Invalidation and polling audit

| Pattern and workflow | Location | Estimated effect and disposition |
| --- | --- | --- |
| Every badge-enabled idle window polls full summary at 120 seconds | `client/src/components/layout/TitanSidebarNav.tsx` | 30 summary GETs/hour/window (90 with three, 300 with ten), assuming continuously mounted visible windows. Each GET launches 12 count branches. Retained until event coverage passes. |
| Orders tab fetched full summary solely for Open count | `client/src/pages/orders.tsx` | Replaced with one tenant-scoped `count(*)` endpoint using the same Open predicate. Avoids the other 11 top-level branches for that tab request; actual DB cost unmeasured. |
| Ordinary Order header save invalidated lists, queues, production and summary | `client/src/hooks/useOrders.ts` | Notes, PO-number and empty patches now invalidate affected Order data only; PO-number still refreshes invoice data. Other patches retain conservative invalidation until server dependencies are classified. |
| Fulfillment helper invalidates summary, invoices, all Orders lists, production-key matches | `client/src/hooks/useFulfillment.ts` | Potentially one full-summary GET and several unrelated active queries per mutation. Needs operation-specific dependency classification; unchanged. |
| Proofing and prepress invalidated summary then explicitly refetched active summary | `client/src/pages/StaffProofingPage.tsx`, `client/src/pages/PrepressProductionPageV2.tsx` | Explicit second refetch removed; React Query invalidation already refetches active queries. Other non-summary duplicate refetches remain for later review. |
| Administrative mutations invalidate every query | `client/src/pages/settings/admin-tools.tsx` | Four unrestricted handlers may refetch all active queries. These exceptional operations need a separate cache-contract milestone. |
| Other active polling | `client/src/pages/home.tsx`, `client/src/pages/StaffProofingPage.tsx`, `client/src/components/production/ProductionItemFocus.tsx`, `client/src/components/inbound/InboundEmailImportStatus.tsx` | Scope and business need differ; review separately. Do not turn off legitimate in-progress retrieval as part of sidebar work. |

## Measurement limits

The request counts above are static rates from the configured interval, not
observed traffic. No remote database timing, API latency, connection wait,
payload-size, event latency, or Neon billing measurement was made. The safe
changes do **not** reduce the idle sidebar polling rate. A later isolated
benchmark should compare one, three, and ten subscribers before and after the
complete event system and record median and tail latency with enough samples.
