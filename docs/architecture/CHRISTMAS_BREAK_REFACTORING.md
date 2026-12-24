# PrintersHero Christmas-break refactoring

Work continues on `refactor/christmas-break-2026`, which tracks `origin/refactor/christmas-break-2026`. The original DEV baseline is `e89d7f62772f35a7e272344db4fd6e1fb95d6dde`. Fetch the refactor branch and verify the worktree and branch before resuming. Commit and push completed slices to the dedicated branch.

## Completed slices

1. **Preserve widths when Auto Fit is turned off** (`11ab5f96ab2d6434fa41b877379356c078325334`). `useFittedTableColumns` supplies the widths to save. Each adapter writes its existing layout format. The original slice passed 68 focused tests, scoped TypeScript, and mounted Chrome checks for Orders, Quotes, Invoices, and Materials.
   - Follow-up passed 27 focused tests and [mounted Chrome checks](../../e2e/local-workspace-page-width/verify-table-auto-fit.mjs). The invoice layout and Auto Fit setting stayed separate across synthetic accounts and organizations in a single browser. A narrow viewport confirmed working horizontal scrolling and header alignment on all four lists, pinned Actions on Orders, Quotes, and Invoices, the synchronized Orders scrollbar, and the sticky Materials header during two-axis scrolling.
   - Invoice scoping was exercised through session changes followed by page loads. Orders and Quotes retain their account-level column keys. Materials retains its browser-local column key. Live account and organization switching remains unverified.
2. **Share UPS payer eligibility in new order drafts** (`Unify UPS payer decisions in new order drafts`). `QuoteEditorPage` derives the eligible carrier and external payer once from the current draft. It reuses those values for field visibility, the handling-charge label, and the first submission. Existing customer settings, fee amounts, retry behavior, and canonical server rules stay with their existing owners.
   - All 37 focused tests passed before and after the change. The [local order-entry characterization](../../e2e/local-workspace-tabs/verify-new-order-ups-payer.mjs) passed on both versions. It covers company, receiver, and third-party payer modes, incomplete external payer input, carrier and fulfillment transitions, fee labels and amounts, and intercepted payloads.
   - Scoped TypeScript used an 8 GB heap. The same five compiler-target diagnostics were present before and after in `useQuoteEditorState.ts`, `shared/documentEmailRecipients.ts`, and `shared/orderDeadline.ts`. Browser checks used synthetic records and intercepted order requests. Live authorization, customer-specific configuration variations, and shipment or label operations remain unverified.

## Ranked next candidates

1. **Pinned Actions sizing.** Orders and Quotes share one implementation, and Invoice tables independently apply the same narrow-viewport width cap. Moderate payoff and moderate regression risk. Keep the invoice-specific resize limits and right-edge scroll behavior explicit.
2. **Order Line save readback.** Standard edits and commercial corrections repeat the readback and durable-receipt fallback around shared helpers. Higher payoff and higher regression risk. Preserve each mutation's confirmation checks and retry response.
