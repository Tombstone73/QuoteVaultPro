# Operational sidebar badges: Milestone B coverage audit

## B2.1 Order lifecycle producer coverage

This table records implemented producer boundaries, not proof that every badge
producer is complete. `orders.open` is a proven membership check for guarded
deletion; other child dependencies below are eligibility-input changes because
counting child rows inside an Order transaction would add unnecessary queries.

| Saved input / entry point | Mutation owner and commit boundary | Staged dependencies | Verification / remaining limit |
| --- | --- | --- | --- |
| New Order state, line workflow, proof/prepress flags, linked draft Invoice; staff, storefront, quote, inbound, assistant | `OrdersRepository.createOrder`; caller's outer transaction or repository transaction | `orders.open`; `design.queue`, `proofing.queue`, `prepress.queue` when new lines carry relevant inputs; `invoices.pendingSend` only for newly created nonhistorical draft | Creation/replay scope test; line and Invoice dependency test. Real DB transaction fixture unavailable. |
| Saved parent lifecycle state; staff completion and reopening | `orderStateService` state write; direct `/api/orders/:orderId/complete` autocommit update | `orders.open`, design/proofing/prepress when active parent eligibility crosses, `fulfillment.queue`, `invoices.ready` when relevant | State service tests; direct completion route uses returned write and stages after its own commit. Direct route integration test pending. |
| Saved parent state, associated work; staff cancellation | `orderCancellationService.cancelOrder` outer transaction | Parent lifecycle dependencies above, consolidated with cancellation | Dependency and rollback policy tests. Invoice void and production-job side-effect keys still need B2.3/B2.4 integration. |
| Existing Order state and current saved status pill; staff hard delete | `OrdersRepository.deleteOrder` guarded transaction, row lock | Proven `orders.open` removal; active child queues and fulfillment where parent state could affect them | Dependency selector tests; database-backed delete/rollback test pending. Protected production history still blocks deletion. |
| Production-complete Order closure after fulfillment/payment; staff, worker, integration | `reconcileOrderAutoClose` transaction | `fulfillment.queue`, `invoices.ready` | Fixture verifies one post-commit event, no replay event, no event after audit rollback. |
| `orders.status` new to in-production only; workflow reconciliation | `orderWorkflowSyncService.syncParentOrderForOperationalChildren` uses caller transaction | None for parent status alone: Open state, child eligibility and invoice-ready preset do not cross | Child workflow/production owners require B2.2/B2.3 coverage. |
| Parent state constrained to `open`; production bootstrap | `server/routes/orders.routes.ts` production override transaction | None for parent state write itself; child line/job writes are B2.2/B2.3 inputs | No duplicate parent event. |
| Proof approval policy, tax override, commercial header and legacy status edit | `server/routes/orders.routes.ts`, `OrdersRepository.updateOrder`, canonical header transaction | No Open event for tax, notes, contacts, or `new` to `in_production` status; proof-policy and fulfillment-method dependencies remain B2.2/B2.3 | Direct writers inspected; avoid generic mutation-triggered events. |

`invoices.ready` is a potentially affected job-status preset on lifecycle
changes, not a claim that every Order transition changes its count. The direct
completion route's Order update is an independent autocommit operation; audit,
billing, workflow pill and auto-close follow-ups occur after that commit.
`GET /api/orders/:id` billing-status recomputation remains unchanged.

## B2.2 Design, proofing and prepress producer coverage

`lineWorkflowOperationalDependencies` compares persisted workflow, lifecycle,
proof requirement, Prepress requirement, bypass, quantity and previous/resulting
station ownership already present in canonical mutations. It stages candidate
keys only when those inputs change. It does not run a queue count in a write
transaction. A Design `needs_design` to `in_design` move stays in the same badge
bucket; a flatbed to roll ownership move names both boards and Overview.

| Canonical state input / entry points | Mutation owner and actual transaction owner | Dependency keys / coverage | Tests and remaining gap |
| --- | --- | --- | --- |
| Line workflow and active station ownership; staff Design, Jobs, Orders, Prepress and production intake | `transitionLineItemWorkflowState`; caller transactions in `design.routes.ts`, `jobs.routes.ts`, `orders.routes.ts`, `prepress.routes.ts`, `productionConfig.routes.ts`, `CanonicalPrepressOperations`, `returnUpstreamService` | `design.queue`, `proofing.queue`, `prepress.queue`, `production.overview`, `production.flatbed`, `production.roll`, `fulfillment.queue` selected from before/after inputs | Selector and Design regressions pass. `productionScheduling` and `productionRunService` callers still need B2.3 scope review. |
| Saved line requirement, quantity, bypass; Order editor and bypass route | `orders.routes.ts` outer transaction; `OrdersRepository.updateOrderLineItem` within it | Candidate proofing, Prepress, Design and fulfillment keys on actual input differences; notes and unchanged input stage none | Selector tests pass. Direct route/database integration pending. |
| Proof draft, revision, combined package, send, response, cancellation, manual override, proof not required, canonical artwork auto-sync | `proofingService` called within `proofing.routes.ts`, `orderLineItemFiles.routes.ts`, `orders.routes.ts`, Design and Return Upstream transactions | `proofing.queue`, and `prepress.queue` where a loaded line requires Prepress; line workflow keys consolidate in the same scope | Proof draft commit/rollback harness, attachment bridge and Return Upstream regressions pass. Database-backed multi-line package test pending. |
| Customer approval, rejection, revision request | `portal.service.ts` outer proof-action transaction, `CanonicalProofingOperations.recordResponse` | `proofing.queue`, potential `prepress.queue`, portal origin; no event on replay/no-op | Portal route wired to canonical service; direct portal event integration test pending. |
| Prepress session start, completion, return and recovery | `prepress.routes.ts` and `CanonicalPrepressOperations` outer transactions; canonical workflow transition owns handoff | Workflow/ownership selector above; notes and issue metadata alone stage none | Prepress workflow regression needed with a database fixture. |
| Order proof approval policy | `orders.routes.ts` independent autocommit update | `proofing.queue` only if saved policy differs | Direct route integration pending. |

The canonical line and proofing services accept an executor supplied by their
caller. They stage only when an event scope is active; they cannot infer commit
from a borrowed executor. Production-run/scheduling transaction owners are
covered in B2.3 below; inbound callers belong to B2.4. The existing
120-second sidebar poll remains required.

## B2.3 Production and fulfillment producer coverage

`productionJobOperationalDependencies` compares saved active status and station
before and after a job write. It stages Overview and only the previous/resulting
Flatbed or Roll board keys whose populations could change. Queued to in-progress,
pausing, timers, printer assignments and job notes stage no count key. Run
reservation changes use already loaded station and member state. These are
eligibility-input events, not a database count or proof of a final count delta.

| State input and entry points | Canonical mutation / commit owner | Dependency keys and verification |
| --- | --- | --- |
| New, retired and moved job owner; staff Order, Prepress, Design and scheduling | `productionRoutingService`, `productionOwnership`; caller's wrapped Order/Prepress/Jobs transaction or independent per-line `productionScheduling` transaction | `production.overview`, `production.flatbed`, `production.roll` from prior/resulting station. Reviewed intake retries have a separate event scope per committed line. Selector and rollback tests. |
| Job completion, cancellation, undo and recovery; staff Production board and Order shortcut | `productionJobs.routes.ts` transaction, `orderCancellationService` transaction, `orders.routes.ts` bypass transaction, `canonicalProductionOperations` | Production keys selected from saved job status; `fulfillment.queue` on physical completion handoff or undo. No event for unchanged job status or note. Production workflow contract tests; database fixture pending. |
| Combined run creation, member outcomes, completion, cancellation, return and recovery | `productionRunService` outer transaction; nested outcome work merges with it | Production board keys for changed reservation or member quantities; `fulfillment.queue` when successful quantity or handoff changes. Replayed outcome returns before staging. Run contract tests; database fixture pending. |
| Physical completion from Fulfillment | `fulfillment/productionCompletion.ts` outer transaction; canonical job and administrative completion methods share it | Production keys for retired owner and `fulfillment.queue` for saved completion quantity. No new count query. |
| Shipment dispatch, repack and terminal reversal | `fulfillment/repository.ts` owning transaction, one post-commit scope per deadlock retry | `fulfillment.queue` on saved shipment/reversal; replay and failed validation stage none. Repack clears prior shipped retention anchor. Fulfillment badge and workflow tests. |
| Pickup handoff, pickup completion, delivery confirmation and administrative reopen | `fulfillment/repository.ts`, `fulfillment/completion.ts`, `fulfillment/service.ts` outer transactions | `fulfillment.queue` on quantity, terminal or parent eligibility changes. Draft ticket creation, pickup-ready contact/notification edits, checklist and notes do not alter the all-status badge count. |
| Fulfillment method and legacy direct status | `fulfillment/service.ts` transaction; `server/fulfillmentService.ts` changed-only autocommit update | `fulfillment.queue` on relevant saved input changes; unchanged direct status writes stage none. |

`OperationalDependencyEvent.retentionChanges` carries pickup-ticket and shipped
Order clock anchors as timestamps, or `null` when a reversal/repack clears an
anchor. Nested scopes keep the latest anchor per entity. The future scheduler
must combine these with the existing organization retention setting, including
restart recovery. B2 does not schedule a timer or remove the 120-second poll.

Static writer review found `server/fulfillmentService.ts` packing-slip HTML
updates and `productionJobs.routes.ts` printer, media, reprint and note writes;
none change an all-status badge count. Station configuration in
`productionMapService.ts` affects future routing, while the current station
badge query in `productionStationPopulation.ts` uses saved job/run assignments
and does not read station active flags. No station-configuration count event is
needed for existing work. `GET /api/orders/:id` billing recomputation remains
outside this milestone. Integration tests against an isolated PostgreSQL
transaction fixture remain pending; selector and contract tests do not prove
remote transaction behavior.

## B2.4 Invoice, approvals and inbound producer inventory

The invoice selectors deliberately distinguish proven status membership from
changed eligibility inputs. `invoices.unpaid` compares membership in the
existing active status set. `invoices.pendingSend` depends on status,
`isHistorical`, original-send email logs, `lastSentAt`, and `updatedAt` for
active invoices. Thus an internal note, accounting approval, customer release,
or QuickBooks metadata write that advances `updatedAt` can affect the current
pending-send predicate even though it is not a workflow edit. A draft note
does not stage a count: drafts remain pending regardless of `updatedAt`.
`invoices.ready` depends on invoice status/history, Order linkage, original
send evidence, Order state, fulfillment status, and displayed status pill.
No mutation runs a count query for event selection.

| Dependency / persisted input | Mutating owner and transaction boundary | Entry points and event coverage | Verification / remaining path |
| --- | --- | --- | --- |
| `invoices.unpaid`, `invoices.pendingSend`, `invoices.ready`: create and Order-backed sync | `invoicesService` low-level creator/synchronizer; outer canonical Invoice, billing automation, UPS or Order transaction owns commit | Staff, assistant, fulfillment automation, UPS; before/after invoice row staged inside owner scope | Selector tests and focused Invoice contracts. Borrowed executor without an owner scope cannot publish; callers must supply scope. |
| Invoice status, send checkpoint, email history | `invoicesService` manual/bulk send and log autocommits; `invoiceSendLifecycleAutomation` own transaction; `mvpInvoicing.routes.ts` patch transaction | Staff and email worker. Original send success stages ready and pending-send candidates; failed send stages pending-send only; reminders stage neither. Identical PATCH skips its write. | Producer selector/rollback tests. Email log and later lifecycle are independent commits and may yield separate events. |
| Payment rollup and financial status | `invoicesService` manual/void/refresh, `stripePaymentReconciliationService`, EPS provider, grouped customer payment, customer-credit application and reversal transactions | Staff, portal, integration; unpaid membership and pending-send timestamp selected from saved rows. Unchanged refresh rollup avoids a write/event. | Focused payment and Invoice service regressions; isolated PostgreSQL fixture not available in this worktree. |
| Invoice cancellation, approval, release and customer owner | `orderCancellationService`, `invoiceAccountingApproval.service`, `invoiceCustomerRelease.service`, `canonicalOrderOperations`, `orderCustomerTransfer`, `customerCanonicalIdentityService`, `billingOwnershipReview.service` owning transactions | Staff and automation; status transition selects all affected keys; `updatedAt`-only actions select pending-send on potentially counted invoices | Approval and cancellation regressions; database-backed event assertion pending. |
| QuickBooks import, pull and sync metadata | `quickbooksService`, `quickbooksSyncQueueWorker`, `mvpInvoicing.routes.ts` independent per-write commits | Integration, scheduled worker, staff queue/retry; imported status/history uses before/after; confirmed metadata writes stage pending-send only for potentially counted invoices. Idle dequeues and stale conditional updates stage none. | Static path audit and scoped TypeScript. See remaining direct writers below. |
| `invoices.ready`: displayed Order job status | `orderStatusPillService` assignment and catalog rename transaction; Order lifecycle, fulfillment service and direct status autocommits | Staff, automation, payment follow-up; actual complete-bucket crossing or changed terminal fulfillment input stages ready only | Selector tests. Some Order/job status sources still need a cross-domain integration fixture. |
| `quotes.approvals`: `quotes.status = pending_approval` | `QuotesRepository` header create/status update/delete own transaction or caller executor; `portal.service.ts` independent status autocommit | Staff status transition and customer portal approval/decline; pending membership comparison only. Workflow audit metadata does not stage approval. | Selector and portal source review; actual portal/database transaction assertion pending. |
| `inbound.queue`: `received`, `processing`, `needs_review` | `InboundOrdersRepository` staff/worker transactions and `InboundEmailIngestionService` candidate insert transactions | Manual/email intake, review, evidence reopen, combine, conversion, linked Quote, retry. Membership crossing only; worker progress within the same bucket and duplicate intake stage none. `InboundArchiveResolutionService` updates metadata only. | Selector/rollback and inbound accountability tests. Modeled transactions do not prove PostgreSQL commit behavior. |

`server/services/operationalSummary.ts` also returns financial aggregates used by
other consumers. They retain their existing retrieval and invalidation paths;
the keys above describe operational sidebar counts only. `GET /api/orders/:id`
still performs its existing billing-status recomputation. If that write changes
an invoice-linked count input, a future owner-level event is required; a read
request must not be treated as a generic mutation event.

### Remaining direct writers and release gate

Static direct-write search still finds exceptional reset and legacy repair
flows outside the covered owners, notably invoice deletion during
`server/services/orgResetService.ts`. An organization reset can change invoice
counts but is not an ordinary workflow mutation and requires a dedicated
reset/recovery event contract. These gaps mean producer coverage is **not yet
a B3 poll-removal gate**. The 120-second sidebar poll remains necessary. A separate
isolated PostgreSQL fixture is needed to prove nested commit/rollback behavior
for the cross-domain paths; publisher mock tests only prove in-process staging.

## B1 implementation status

`server/services/operationalDependencyEvents.ts` now defines a typed, small
dependency event and a transport-independent publisher. The default transport
is an in-process subscriber set. No subscriber registration or publication
performs a database query. Events have tenant ID, dependency keys, affected
entity IDs, ID, process-local sequence, origin, optional correlation ID, and
timestamp. They contain no business record payload.

`withOperationalEventScope` is the explicit commit boundary. Producers stage
dependencies inside the complete business operation. Nested scopes merge only
after successful completion; a rejected scope discards its staged changes.
The outer scope publishes one consolidated event per tenant after its wrapped
transaction resolves. Subscriber errors are logged and isolated from the
committed operation. Callers must wrap their actual outer transaction; the
helper cannot infer a transaction that was not wrapped. Delivery is best
effort, process-local, non-durable, and neither exactly once nor ordered across
restarts or replicas. Process-local sequence resets on restart.

| Orders producer | B1 status | Commit boundary / remaining limit |
| --- | --- | --- |
| Direct repository creation and quote conversion | Implemented; isolated database producer test pending | Repository outer transaction wraps inner create; idempotent conversion replay creates no event. |
| Staff idempotent creation | Covered indirectly through repository; wrapper tested | `runStaffOrderCreateRequest` wraps its transaction; receipt replay records nothing. |
| Portal storefront checkout | Covered indirectly through repository | `submitPortalStorefrontCart` wraps its cart and Order transaction. |
| Portal quote approval conversion | Covered indirectly through repository | Quote conversion uses its own canonical Order transaction; portal approval performs a separate transaction. |
| Inbound conversion | Covered indirectly through repository | Inbound repository transaction is wrapped and the Order repository uses that executor without opening a separate outer scope. |
| Assistant confirmed direct intake | Covered indirectly through repository | Confirmed direct-create transaction is wrapped. Other assistant creation paths need review. |
| Order duplication / redo | Covered indirectly through repository | Duplication transaction is wrapped; replay returns before new create. |
| Cancellation | Implemented; dependency and rollback tests | Canonical cancellation transaction stages Open and fulfillment dependencies; post-commit follow-up cannot erase the event. Full service integration needs a database fixture. |
| Completion and reopening | Implemented and service tested | State service stages Open only when crossing Open, fulfillment when crossing production-complete. |
| Manual status-pill assignment | Implemented and tested | Locked before/after Open membership; unchanged assignments and blocked Closed changes emit nothing. |
| Direct Order updates/deletion outside these services in `server/routes/orders.routes.ts` | Not yet implemented | Inspect their saved state and post-commit boundary before removing polling. |
| Auto-close, reconciliation and other order writers | Requires further investigation | `server/services/orderAutoCloseService.ts`, `server/services/orderWorkflowSyncService.ts`, and other direct writers may change membership. |
| Downstream design, proofing, prepress, production, fulfillment, and invoice dependencies from Order creation | Not yet implemented | The first creation producer stages the canonical Open count. Add only predicates established by those domains. |

The current sidebar still polls. No SSE, shared transport, count distribution,
or retention scheduler was added in B1.

## Status and decision

The event-driven replacement is **not implemented**. The existing 120-second
sidebar poll remains. An authenticated SSE connection with an in-memory bus is
plausible for the reported single Railway replica, but an SSE endpoint cannot
observe committed mutations by itself. B1 adds the publisher and initial Orders
producers, but other domains still lack event coverage. Relevant writes are distributed across routes, repositories, services,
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
