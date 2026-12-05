// Reviewed native intent families. CRUD variants remain individually visible; a read
// registration never covers a write. Selectors are exact and scoped to their registrar.
// Format: owner.intent [GET/POST/...:variant] /relative-path. No catch-all selectors.
export const reviewed = [];
reviewed.push({id:'orders.pdf',variant:'download',registrar:'server/operations/orderDocuments.ts',transport:'GET /api/orders/:id/pdf'});
reviewed.push({id:'orders.traveler',variant:'render',registrar:'server/operations/orderDocuments.ts',transport:'GET /api/orders/:orderId/traveler'},
  {id:'orders.packing_slip',variant:'generate',registrar:'server/operations/orderDocuments.ts',transport:'POST /api/orders/:orderId/packing-slip'});
function group(registrar, prefix, lines) {
  for (const line of lines.trim().split('\n')) {
    const [id, variants, suffix] = line.trim().split(/\s+/);
    for (const pair of variants.split(',')) {
      const [method,variant]=pair.split(':');
      reviewed.push({id,variant,registrar:`server/routes/${registrar}.routes.ts`,transport:`${method} ${prefix}${suffix==='.'?'':suffix}`});
    }
  }
}
group('orders','/api',`
orders.workflow GET:inspect /workflow/order
orders.workflow POST:save_draft /workflow/order/draft
orders.workflow POST:publish /workflow/order/publish
orders.records GET:list,POST:create /orders
orders.records GET:detail,PATCH:edit,DELETE:delete /orders/:id
orders.open_count GET:count /orders/open-count
orders.deadlines GET:context /orders/deadline-context
orders.credit_hold POST:override /orders/:id/credit-override
orders.proof_policy PATCH:update /orders/:orderId/proof-policy
orders.proof_recipients GET:list /orders/:orderId/proof-recipients
orders.traveler POST:print /orders/:orderId/traveler-print
orders.production POST:route_eligible_lines /orders/:orderId/route-eligible-line-items
orders.production POST:complete /orders/:orderId/complete-production
orders.lifecycle POST:transition /orders/:orderId/transition
orders.lifecycle POST:complete /orders/:orderId/complete
orders.lifecycle POST:close /orders/:orderId/close
orders.lifecycle POST:reopen /orders/:orderId/reopen
orders.lifecycle POST:set_status /orders/:orderId/status
orders.lifecycle PATCH:set_state /orders/:orderId/state
orders.lifecycle PATCH:set_status_pill /orders/:orderId/status-pill
orders.list_note GET:read,PUT:save /orders/:id/list-note
orders.cancellation GET:check_eligibility /orders/:id/cancellation-eligibility
orders.cancellation POST:cancel /orders/:id/cancel
orders.redo POST:preview /orders/:id/redo/preview
orders.redo POST:create /orders/:id/redo
orders.duplication POST:duplicate /orders/:id/duplicate
orders.attachments GET:list,POST:add /orders/:orderId/attachments
orders.attachments DELETE:remove /orders/:orderId/attachments/:attachmentId
orders.attachments GET:download_zip /orders/:orderId/attachments.zip
orders.audit GET:list,POST:append /orders/:id/audit
orders.internal_notes GET:list,POST:add /orders/:orderId/internal-notes
orders.internal_notes DELETE:remove /orders/:orderId/internal-notes/:noteId
orders.line_notes GET:list,POST:add /orders/:orderId/line-items/:lineItemId/notes
orders.line_items GET:list /orders/:orderId/line-items
orders.line_items POST:add /order-line-items
orders.line_items GET:detail,PATCH:edit,DELETE:remove /order-line-items/:id
orders.line_items PATCH:reorder /orders/:orderId/line-items/reorder
orders.design_brief GET:read,PUT:save /orders/:orderId/line-items/:lineItemId/design-brief
orders.files GET:list,POST:upload /orders/:id/files
orders.files PATCH:edit,DELETE:remove /orders/:orderId/files/:fileId
quotes.order_conversion POST:convert /quotes/:id/convert-to-order
quotes.order_conversion POST:legacy_with_identity_resolution /orders/from-quote/:quoteId
inventory.materials GET:list,POST:create /materials
inventory.materials GET:detail,PATCH:edit,DELETE:remove /materials/:id
inventory.materials POST:duplicate /materials/:id/duplicate
inventory.material_csv GET:template /materials/csv-template
inventory.material_csv GET:export /materials/export
inventory.material_csv POST:import /materials/import
inventory.stock GET:low_stock /materials/low-stock
inventory.stock POST:adjust /materials/:id/adjust
inventory.stock GET:adjustments /materials/:id/adjustments
inventory.usage GET:by_material /materials/:id/usage
inventory.usage GET:by_order /orders/:id/material-usage
inventory.usage POST:deduct /orders/:id/deduct-inventory
inventory.reorder_requests GET:list /material-reorder-requests
inventory.reorder_requests POST:create /materials/:id/reorder-requests
inventory.reorder_requests POST:mark_ordered /material-reorder-requests/:id/mark-ordered
inventory.reorder_requests POST:cancel /material-reorder-requests/:id/cancel
inventory.reorder_requests POST:receive /material-reorder-requests/:id/receive
inventory.families GET:list,POST:create /material-families
inventory.families GET:detail,PATCH:edit /material-families/:id
inventory.dimensions POST:add /material-families/:id/dimensions
inventory.dimensions PATCH:edit,DELETE:remove /material-families/:familyId/dimensions/:dimensionId
inventory.families PUT:assign_material /materials/:id/family
inventory.families POST:create_variant /material-families/:id/variants
inventory.reservations GET:read /orders/:orderId/inventory
inventory.reservations GET:read /orders/:orderId/inventory/reservations
inventory.reservations POST:reserve /orders/:orderId/inventory/reserve
inventory.reservations POST:release /orders/:orderId/inventory/release
inventory.manual_reservations GET:list,POST:create /orders/:orderId/manual-reservations
inventory.manual_reservations DELETE:remove /orders/:orderId/manual-reservations/:reservationId
`);
group('inboundOrders','/api/inbound-orders',`
intake.acknowledgements GET:overview /gmail-acknowledgements/overview
intake.acknowledgements GET:list /gmail-acknowledgements
intake.acknowledgements POST:retry /gmail-acknowledgements/:jobId/retry
intake.email_imports GET:list /email-imports
intake.email_imports POST:retry /email-imports/:jobId/retry
intake.email_polling GET:settings /email-settings
intake.email_polling POST:pull /email/pull-latest
intake.email_polling GET:diagnostics /email/pull-diagnostics
intake.mailboxes GET:list /email/mailboxes
intake.mailboxes GET:start_oauth /email/mailboxes/gmail/start
intake.mailboxes PATCH:edit,DELETE:remove /email/mailboxes/:id
intake.mailboxes POST:set_default /email/mailboxes/:id/default
intake.ignore_rules GET:list,POST:create /email/ignore-rules
intake.ignore_rules PATCH:edit,DELETE:remove /email/ignore-rules/:id
intake.trust_rules GET:list,POST:create /email/trust-rules
intake.trust_rules PATCH:edit,DELETE:remove /email/trust-rules/:id
intake.records GET:list .
intake.records GET:detail,DELETE:delete /:id
intake.records POST:create_manual /manual
intake.lookup GET:customers /customer-search
intake.lookup GET:contacts /contact-search
intake.lookup GET:products /product-search
intake.lookup GET:orders /order-search
intake.pricing POST:product_options /product-options/:productId
intake.pricing POST:price_line /review-line-pricing
intake.trust POST:review_record /:id/trust-action
intake.trust POST:review_file /:id/files/:fileId/trust-action
intake.email_imports POST:reprocess_record /:id/email-reprocess
intake.file_classification POST:classify /:id/files/:fileId/classification
intake.file_classification POST:classify_bulk /:id/files/classification/bulk
intake.archives POST:inspect /:id/archives/:archiveFileId/inspect
intake.archives POST:import /:id/archives/:archiveFileId/import
intake.archives POST:upload_extracted /:id/archives/:archiveFileId/extracted-files
intake.archives POST:resolve /:id/archives/:archiveFileId/resolve
intake.files POST:scan_pdf_size /:id/files/:fileId/pdf-size-scan
intake.files GET:download /:id/files/:fileId/download
intake.processing GET:status /:id/processing
intake.processing POST:retry /:id/processing/retry
intake.parsing POST:parse /:id/parse
intake.parsing GET:attempts /:id/parse-attempts
intake.review_draft GET:preview /:id/draft-preview
intake.review_draft GET:detail,PUT:save /:id/review-draft
intake.review_draft POST:manual /:id/review-draft/manual
intake.review_draft POST:mark_ready /:id/review-draft/mark-ready
intake.review_draft POST:reopen /:id/review-draft/reopen
intake.review_draft POST:refresh_from_parse /:id/review-draft/refresh-from-latest-parse
intake.order_creation POST:create /:id/create-order
intake.order_creation POST:convert /:id/convert-to-order
intake.review_state PATCH:status /:id/status
intake.review_state POST:reviewed /:id/mark-reviewed
intake.review_state POST:clarification /:id/needs-clarification
intake.review_state POST:reject /:id/reject
intake.review_state POST:ignore /:id/ignore
intake.review_state POST:reopen /:id/reopen
intake.queue POST:bulk_action /bulk-action
intake.queue POST:combine /combine
intake.queue POST:attach_to_order /:id/attach-to-order
intake.review_snapshot POST:save /:id/review-snapshot
intake.quote_draft GET:preview /:id/quote-draft-preview
intake.quote_draft POST:create /:id/create-quote-draft
intake.matching POST:match_customer /:id/match-customer
intake.matching POST:create_customer /:id/create-customer
intake.matching POST:match_product /:id/line-items/:lineItemId/match-product
intake.review_flags POST:resolve_warning /:id/warnings/:warningId/resolve
intake.review_flags POST:resolve_decision /:id/decision-flags/:flagId/resolve
`);
group('fulfillment','/api/fulfillment',`
fulfillment.queue GET:list /queue
fulfillment.orders GET:detail /orders/:orderId
fulfillment.readiness POST:ready_for_pickup /orders/:orderId/ready-for-pickup
fulfillment.readiness POST:set_quantities /orders/:orderId/ready-quantities
fulfillment.production_override GET:inspect,POST:apply /orders/:orderId/production-override
fulfillment.production POST:complete_line /orders/:orderId/lines/:lineItemId/complete-production
fulfillment.billing POST:reconcile /orders/:orderId/reconcile-billing
fulfillment.order_notes POST:add /orders/:orderId/note
fulfillment.checklist PATCH:update /orders/:orderId/checklist/:lineItemId
fulfillment.method POST:change /orders/:orderId/change-method
fulfillment.orders POST:reopen_administrative /orders/:orderId/reopen-administrative
shipping.shipments POST:create /shipments
shipping.shipments GET:detail,PATCH:edit /shipments/:shipmentId
shipping.destination GET:order_destination /shipments/:shipmentId/current-order-destination
shipping.destination GET:customer_target,POST:save_to_customer /shipments/:shipmentId/customer-shipping-address
shipping.documents GET:read /shipments/:shipmentId/documents/:documentType
shipping.packages PATCH:tracking /shipments/:shipmentId/package-tracking
shipping.packages POST:add /shipments/:shipmentId/packages
shipping.packages DELETE:remove /shipments/:shipmentId/packages/:packageId
shipping.lifecycle POST:ship /shipments/:shipmentId/mark-shipped
shipping.lifecycle POST:void /shipments/:shipmentId/void
shipping.lifecycle GET:reopen_eligibility,POST:reopen /shipments/:shipmentId/reopen-for-shipping
shipping.lifecycle POST:reverse /shipments/:shipmentId/reverse
shipping.ups POST:rates /shipments/:shipmentId/ups-rates
shipping.ups POST:verify_address /shipments/:shipmentId/ups-verify-address
shipping.charges GET:list /shipments/:shipmentId/ups-customer-charges
shipping.charges POST:charge /shipments/:shipmentId/ups-customer-charge
shipping.payer GET:read,PATCH:edit /shipments/:shipmentId/ups-payer
shipping.labels GET:list /shipments/:shipmentId/ups-labels
shipping.labels POST:purchase /shipments/:shipmentId/ups-labels/purchase
shipping.labels POST:map_packages /shipments/:shipmentId/ups-labels/:purchaseId/map-packages
shipping.labels POST:recover /shipments/:shipmentId/ups-labels/:purchaseId/recover
shipping.labels POST:void /shipments/:shipmentId/ups-labels/:purchaseId/void
pickup.tickets POST:create /pickup/:orderId
pickup.tickets POST:ready /pickup/:ticketId/ready
pickup.tickets POST:picked_up /pickup/:ticketId/picked-up
pickup.handoffs POST:record /pickup/:ticketId/handoffs
pickup.handoffs POST:reverse /pickup/handoffs/:handoffId/reverse
pickup.handoffs PUT:note /orders/:orderId/pickup-handoffs/:handoffId/note
pickup.handoffs PATCH:details /orders/:orderId/pickup-handoffs/:handoffId/details
`);
group('mvpInvoicing','/api',`
billing.invoices GET:list /invoices
billing.invoices GET:detail,PATCH:edit /invoices/:id
billing.invoices POST:create_from_order /orders/:orderId/invoices
billing.invoices GET:pdf /invoices/:id/pdf
billing.invoices POST:refresh_status /invoices/:id/refresh-status
billing.accounting POST:approve /invoices/:id/approve-for-accounting
billing.accounting POST:approve_bulk /invoices/accounting-approval/bulk
billing.invoice_delivery GET:recipients /invoices/:id/email-recipients
billing.invoice_delivery GET:draft /invoices/:id/email-draft
billing.invoice_delivery POST:send /invoices/:id/send
billing.invoice_delivery POST:batch_send /invoices/batch-send
billing.invoice_delivery POST:mark_sent /invoices/:id/mark-sent
billing.invoice_delivery POST:mark_sent_bulk /invoices/mark-sent/bulk
billing.delivery_queue GET:list /invoices/email-queue
billing.delivery_queue POST:cancel /invoices/email-queue/cancel
billing.delivery_queue GET:reconciliation /invoices/email-queue/reconciliation
billing.delivery_queue POST:resolve /invoices/email-queue/:jobId/resolve
billing.delivery_queue POST:review /invoices/email-queue/:jobId/status-review
billing.reminders GET:settings,PUT:update_settings /invoices/reminder-settings
billing.reminders GET:preview /invoices/reminder-preview
billing.reminders POST:run /invoices/reminders/run
billing.reminders POST:send /invoices/:id/send-reminder
billing.reminders GET:history /invoices/:id/reminder-history
payments.customer_payment POST:preview /invoices/customer-payment/preview
payments.customer_payment POST:record /invoices/customer-payment
payments.account_credit POST:preview /invoices/customer-account-credit/preview
payments.account_credit POST:apply /invoices/customer-account-credit
payments.invoice_payment POST:record_manual /invoices/:id/payments/manual
payments.invoice_payment POST:void /invoices/:id/payments/:paymentId/void
payments.refund POST:request /invoices/:invoiceId/payments/:paymentId/stripe/refund
payments.refund GET:list /invoices/:invoiceId/stripe/refund-requests
payments.refund POST:reconcile /invoices/:invoiceId/payments/:paymentId/stripe/refunds/:refundRequestId/reconcile
payments.stripe POST:create_intent /invoices/:id/payments/stripe/create-intent
payments.stripe POST:validate /invoices/:id/payments/stripe/validate
payments.stripe POST:confirm /invoices/:id/payments/stripe/confirm
`);
group('productPlanning','/api/product-planning',`
planning.releases GET:list,POST:create /releases
planning.releases PATCH:edit /releases/:id
planning.work_items GET:list,POST:create /work-items
planning.work_items GET:detail,PATCH:edit /work-items/:id
planning.work_items POST:archive /work-items/:id/archive
planning.work_items POST:move_status /work-items/:id/move-status
planning.work_items POST:move_phase /work-items/:id/move-phase
planning.work_items POST:reorder /work-items/reorder
planning.analysis POST:analyze_item /work-items/:id/ai/analyze
planning.analysis POST:find_similar /work-items/:id/find-duplicates
planning.dependencies GET:list,POST:add /work-items/:id/dependencies
planning.dependencies DELETE:remove /work-items/:id/dependencies/:dependencyId
planning.suggestions GET:list,POST:create /work-items/:id/ai-suggestions
planning.suggestions POST:accept /ai-suggestions/:suggestionId/accept
planning.suggestions POST:reject /ai-suggestions/:suggestionId/reject
planning.csv_import POST:preview /import/csv/preview
planning.csv_import POST:ai_review /import/csv/ai-review
planning.csv_import POST:commit /import/csv/commit
planning.csv_import GET:list /imports
`);
group('orders','/api',`
orders.design_billing GET:visibility /orders/:id/design-billing-visibility
shipping.payer GET:order_payer /orders/:id/ups-payer
orders.line_status PATCH:bulk /orders/:orderId/line-items/status
orders.line_status PATCH:single /orders/:orderId/line-items/:lineItemId/status
orders.reconciliation GET:diagnostic /orders/:orderId/reconciliation-diagnostic
orders.reconciliation GET:historical_status /orders/:orderId/historical-fulfillment-reconciliation
orders.reconciliation POST:apply_historical /orders/:orderId/reconcile-historical-fulfillment
orders.status_configuration PUT:notifications /settings/order-status-pills/:pillId/notifications
orders.status_configuration GET:mappings /settings/workflow-status-pill-mappings
orders.status_configuration PATCH:update_mapping /settings/workflow-status-pill-mappings/:triggerKey
artwork.customer_upload POST:review /orders/:orderId/attachments/:attachmentId/customer-upload-review
artwork.customer_upload POST:promote /orders/:orderId/attachments/:attachmentId/customer-upload-promotion
artwork.customer_upload POST:assign /orders/:orderId/attachments/:attachmentId/customer-upload-assignment
artwork.customer_upload POST:select /orders/:orderId/attachments/:attachmentId/customer-upload-artwork-selection
artwork.customer_upload POST:designate_side /orders/:orderId/attachments/:attachmentId/customer-upload-artwork-side-designation
artwork.customer_upload POST:mark_primary_candidate /orders/:orderId/attachments/:attachmentId/customer-upload-primary-artwork-candidate
artwork.customer_upload PATCH:portal_visibility /orders/:orderId/attachments/:attachmentId/portal-visibility
artwork.preview GET:line_previews /orders/:orderId/line-item-previews
artwork.preview GET:order_summary /orders/:id/artwork-summary
artwork.assets DELETE:remove_order_asset /orders/:orderId/assets/:assetId
artwork.assets DELETE:remove_line_asset /orders/:orderId/line-items/:lineItemId/assets/:assetId
orders.production POST:bypass_line /order-line-items/:id/production-bypass
orders.production POST:restore_line /order-line-items/:id/restore-production
orders.production POST:reconcile_bypass_conflict /orders/:orderId/production-bypass-conflict/reconcile
orders.line_items PATCH:reparent /order-line-items/:id/parent
orders.pricing PATCH:commercial_price /order-line-items/:id/commercial-pricing
orders.tax PATCH:line_taxability /order-line-items/:id/taxability
orders.tax PATCH:order_treatment /orders/:id/tax-treatment
orders.line_items POST:record_correction /order-line-items/:id/record-correction
orders.line_items POST:corrective_remove /order-line-items/:id/corrective-remove
orders.option_pricing POST:recompute /order-line-items/:id/pbv2/recompute
orders.option_pricing POST:keep_existing /order-line-items/:id/pbv2/keep-existing
orders.option_pricing POST:apply /order-line-items/:id/pbv2/apply
orders.components POST:accept /order-line-items/:id/pbv2/components/accept
orders.components PATCH:void /order-line-item-components/:componentId/void
orders.option_pricing GET:rollup /orders/:orderId/pbv2/rollup
production.job_files GET:list,POST:add /jobs/:id/files
production.job_files DELETE:remove /jobs/:jobId/files/:fileId
`);
group('fulfillment','/api',`
shipping.ups GET:environment /fulfillment/ups-environment
shipping.ups GET:connection_status /integrations/ups/status
shipping.ups POST:connect /integrations/ups/connect
shipping.ups POST:disconnect /integrations/ups/disconnect
shipping.labels POST:retire_sample /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/retire-sample
shipping.labels POST:external_cancel /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/external-cancellation
shipping.labels POST:carrier_adjustment /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/carrier-adjustments
shipping.labels GET:package_image /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/packages/:packageId/image
shipping.labels GET:label_image /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/labels/:labelId/image
shipping.labels GET:download_archive /fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/all-labels.zip
shipping.profitability GET:report /reports/ups-shipping-profitability
shipping.order_shipments GET:list /orders/:id/shipments
shipping.notifications POST:send_shipping_email /orders/:id/send-shipping-email
`);
group('mvpInvoicing','/api',`
payments.stripe GET:runtime_config /invoices/:id/payments/stripe/runtime-config
payments.stripe POST:diagnose /invoices/:id/payments/stripe/diagnostics
billing.invoices GET:bulk_permissions /invoices/bulk-action-permissions
payments.resolution GET:order_summary /orders/:orderId/payment-resolution
billing.quickbooks POST:retry_invoice /invoices/:id/retry-qb-sync
billing.quickbooks POST:enqueue_invoice /invoices/:id/qb/queue
billing.quickbooks POST:sync_invoice /invoices/:id/qb/sync
payments.quickbooks POST:sync_payment /payments/:id/qb/sync
payments.stripe POST:reconcile_event /payments/stripe/events/:eventId/reconcile
billing.readiness POST:override /orders/:id/billing-ready-override
billing.readiness POST:clear_override /orders/:id/clear-billing-ready-override
`);
group('productPlanning','/api',`
planning.analysis GET:readiness /product-planning/ai/readiness
planning.analysis GET:list /product-planning/ai/analyses
planning.analysis GET:latest /product-planning/ai/analyses/latest
planning.analysis POST:implementation_notes /product-planning/work-items/:id/generate-implementation-notes
planning.analysis POST:suggest_epic /product-planning/work-items/:id/suggest-epic
planning.analysis POST:roadmap_placement /product-planning/work-items/:id/suggest-roadmap-placement
planning.dashboard GET:read /product-planning/dashboard
planning.roadmap POST:suggest_grouping /product-planning/roadmap/suggest-grouping
planning.roadmap POST:analyze /product-planning/roadmap/analyze
planning.analysis POST:analyze_backlog /product-planning/ai/analyze-backlog
planning.analysis POST:suggest_epics /product-planning/ai/suggest-epics
planning.analysis POST:draft_epics /product-planning/ai/epic-drafts
planning.analysis POST:go_live_readiness /product-planning/ai/go-live-readiness
planning.analysis POST:backlog_health /product-planning/ai/backlog-health
planning.csv_import POST:analyze_batch /product-planning/imports/:batchId/analyze
planning.workspace POST:reset /product-planning/admin/reset
planning.bug_intake POST:summarize /bug-reports/:id/product-planning-summary
planning.bug_intake POST:create_from_summary /bug-reports/:id/create-product-planning-from-summary
planning.bug_intake POST:push_bulk /bug-reports/push-to-product-planning/bulk
planning.bug_intake POST:push /bug-reports/:id/push-to-product-planning
`);
