// Native witnesses, deliberately not gateway IDs. Each line is registrar-local and
// requires every listed callee (a leading ! forbids a callee). Never match by URL.
const rules=new Map();
function add(registrar,lines) {
  const file=`server/routes/${registrar}${registrar.endsWith('.ts')?'':'.routes.ts'}`;
  rules.set(file,[...(rules.get(file)??[]),...lines.trim().split('\n').map(line=>{
    const [id,...terms]=line.trim().split(/\s+/);
    return {id,terms};
  })]);
}
add('quickbooks',`
accounting.quickbooks.connection_status quickbooksService.getQuickBooksCustomerMigrationSourceStatus
accounting.quickbooks.queue_counts getQuickBooksSyncQueueCountsForOrg
accounting.quickbooks.queue_items listQuickBooksSyncQueueItemsForOrg
accounting.quickbooks.enqueue_selected enqueueSelectedQuickBooksSyncForOrg
accounting.quickbooks.sync_selected runSelectedQuickBooksSyncForOrg
accounting.quickbooks.flush runQuickBooksSyncWorkerForOrg !syncWorker.triggerJobProcessing
accounting.quickbooks.trigger_job POST resolveQuickBooksPreferencesFromOrgPreferences runQuickBooksSyncWorkerForOrg syncWorker.triggerJobProcessing
accounting.quickbooks.worker_status syncWorker.getWorkerStatus
accounting.quickbooks.authorize quickbooksService.getAuthorizationUrlForOrganization
accounting.quickbooks.disconnect quickbooksService.disconnectConnectionForOrganization
accounting.quickbooks.pull quickbooksService.queueSyncJobsForOrganization:pull
accounting.quickbooks.push quickbooksService.queueSyncJobsForOrganization:push
accounting.quickbooks.pull POST operations.execute:quickbooks.queue_pull syncWorker.triggerJobProcessing
accounting.quickbooks.push POST operations.execute:quickbooks.queue_push syncWorker.triggerJobProcessing
accounting.quickbooks.preview_invoice_import quickbooksService.fetchQBInvoicePreviewPage
accounting.quickbooks.import_invoices quickbooksService.importQBInvoicesByIds
accounting.quickbooks.preview_customer_import quickbooksService.fetchQBCustomersForPreview
accounting.quickbooks.find_suspicious_contacts quickbooksService.findSuspiciousQBContacts
accounting.quickbooks.inspect_invoice quickbooksService.fetchQBInvoiceByNumber
accounting.quickbooks.inspect_customer_search quickbooksService.searchQBCustomersForInspection
accounting.quickbooks.inspect_customer quickbooksService.fetchQBCustomerForInspection
`);
add('paymentProvider',`
payments.provider.settings getPaymentSettings
payments.provider.configure updatePaymentSettings
payments.hosted.create_session createHostedSession
payments.hosted.record_result recordHostedResult
`);
add('proofing',`
proofing.queue.list listProofingQueue
proofing.version.file getProofVersionFile
proofing.version.file_content readProofVersionFile
proofing.line_item.truth resolveLineItemProofingTruth !db.transaction !applyStaffProofResponse !cancelProofVersion !recordManualProofApprovalOverride !recordManualProofApprovalOverrides !releaseProofToProductionEarly !markLineItemProofNotRequired !deliverProofEmail !createLineItemProofVersion
proofing.artwork.eligible getProofArtworkPreparation
proofing.artwork.preview resolveEligibleProofArtworkPreviewForDisplay
proofing.artwork.generate_derivative generateLineItemArtworkPreviewDerivative
proofing.combined.review_sources listEligibleProofArtworkSources
proofing.combined.create_version createGeneratedCombinedProofVersion
proofing.version.prepare_draft createLineItemProofVersion createLineItemProofVersionFromExistingAttachment
proofing.version.create_and_send createAndSendProofVersion deliverProofEmail
proofing.version.send canonicalProofingOperations.sendVersion deliverProofEmail
proofing.version.resend resendProofVersion deliverProofEmail
proofing.version.cancel cancelProofVersion
proofing.version.staff_response applyStaffProofResponse
proofing.production.release_early releaseProofToProductionEarly
proofing.approval.manual_override recordManualProofApprovalOverride
proofing.approval.bulk_override recordManualProofApprovalOverrides
proofing.approval.not_required markLineItemProofNotRequired
`);
add('pricing',`
pricing.formula.list storage.getPricingFormulas
pricing.formula.detail storage.getPricingFormulaById
pricing.formula.products storage.getPricingFormulaWithProducts
pricing.formula.create storage.createPricingFormula
pricing.formula.edit storage.updatePricingFormula
pricing.formula.delete storage.deletePricingFormula
pricing.rules.list storage.getAllPricingRules
pricing.template.list storage.getAllFormulaTemplates
pricing.template.detail storage.getFormulaTemplateById
pricing.template.products storage.getProductsByFormulaTemplate
pricing.template.create storage.createFormulaTemplate
pricing.template.edit storage.updateFormulaTemplate
pricing.template.delete storage.deleteFormulaTemplate
`);
add('jobs',`
production.line_workflow.return_upstream returnUpstream
production.line_workflow.transition transitionLineItemWorkflowState
production.job_status.list storage.getJobStatuses
production.job_status.create storage.createJobStatus
production.job_status.edit storage.updateJobStatus
production.job_status.delete storage.deleteJobStatus
production.jobs.list storage.getJobs
production.jobs.detail storage.getJob
production.jobs.edit storage.updateJob
production.jobs.add_note storage.addJobNote
`);
add('adminStorage',`
storage.settings.read organizationStorageSettingsService.getSettings
storage.settings.validate organizationStorageSettingsService.validateRequest
storage.settings.save organizationStorageSettingsService.saveRequest
storage.settings.activate organizationStorageSettingsService.activateProvider
`);
add('email',`
communications.email.test emailService.sendTestEmail
quotes.email.send sendQuoteEmailWithRecipientFallback
orders.email.send sendOrderEmailWithRecipientFallback
communications.gmail.authorize oauth2Client.generateAuthUrl
communications.gmail.connection storage.getDefaultEmailSettings !storage.updateEmailSettings
communications.gmail.disconnect storage.disconnectGmailConnection
communications.gmail.from_name storage.updateEmailSettings
`);
add('aiTriageBriefs',`
support.triage.list aiTriageBriefService.listBriefs
support.triage.detail aiTriageBriefService.getBrief !generateAiTriageBriefPdfBytes
support.triage.pdf aiTriageBriefService.getBrief generateAiTriageBriefPdfBytes
support.triage.request aiTriageBriefService.requestTriageBrief aiTriageBriefQueue.enqueue
`);
add('aiReviews',`
support.reviews.current aiReviewService.getCurrentBugReview
support.reviews.request aiReviewService.requestBugReview
support.reviews.rerun aiReviewService.rerunReview
`);
add('aiKnowledge',`
knowledge.documents.list repository.listDocuments
knowledge.documents.search repository.search
knowledge.documents.sync repository.syncCuratedCorpus
knowledge.documents.feedback repository.recordFeedback
`);
add('aiFoundation',`
organization.ai.capabilities aiProviderResolver.getCapabilities
organization.ai.settings aiSettingsService.getSettings
organization.ai.configure aiSettingsService.updateSettings
`);
add('portalFollowUps',`
crm.portal_followup.list listPortalFollowUpItems
crm.portal_followup.set_status updatePortalFollowUpStatus
`);
add('productionRuns',`
production.runs.list listProductionRuns
production.runs.create createProductionRun
production.runs.create_prepress createPrepressProductionRun
production.run_files.list listProductionRunFiles
production.run_files.upload uploadProductionRunFile
production.run_files.replace replaceProductionRunFile
production.run_files.retire retireProductionRunFile
production.run_files.download downloadProductionRunFile
production.runs.transition transitionProductionRun
production.runs.reconcile_canceled reconcileCanceledProductionRun
production.runs.return_to_prepress returnProductionRunToPrepress
production.runs.complete_return completeCanceledProductionRunReturnToPrepress
production.runs.reopen_completed reopenCompletedProductionRun
production.runs.repair_handoff repairCompletedProductionRunFulfillmentHandoff
production.runs.record_outcome recordProductionRunOutcome
production.runs.return_selected returnProductionRunMembersToPrepress
production.runs.record_progress recordProductionRunSheetProgress
`);
add('productionItemLabels',`
printing.item_labels.destinations listProductionLabelDestinations
printing.item_labels.preview previewProductionLabels
printing.item_labels.queue queueProductionLabels
`);
add('billingOwnership',`
orders.customer_transfer.requirement canonicalOrderOperations.checkCustomerChange
orders.customer_transfer.preview canonicalOrderOperations.previewCustomerTransfer
orders.customer_transfer.transfer canonicalOrderOperations.transferCustomer
billing.ownership.override requireBillingOwnershipReviewer canonicalOrderOperations.updateEditableHeader
`);
add('customerStatements',`
billing.statement.pdf generateCustomerStatementPdfBytes !enqueueCustomerStatementEmailDelivery
billing.statement.recipients getCustomerStatementRecipients
billing.statement.queue_email enqueueCustomerStatementEmailDelivery
`);
add('inkMaster',`
printing.ink_printers.list service.listInkMasterPrinters
printing.ink_printers.create service.createInkMasterPrinter
printing.ink_printers.edit service.updateInkMasterPrinter
printing.ink_printers.deactivate DELETE service.setInkMasterPrinterActive
printing.ink_printers.activate POST service.setInkMasterPrinterActive
printing.ink_specs.list service.listInkMasterSpecs
printing.ink_specs.create service.createInkMasterSpec
printing.ink_specs.edit service.updateInkMasterSpec
printing.ink_specs.remove service.deleteInkMasterSpec
`);

add('customerPortalAccess',`
crm.portal_onboarding.companies listPortalOnboardingCompanies !portalOnboardingRowsToCsv
crm.portal_onboarding.export listPortalOnboardingCompanies portalOnboardingRowsToCsv
crm.portal_onboarding.batches listPortalOnboardingBatches
crm.portal_onboarding.apply runPortalOnboardingAction
crm.portal_access.list listCustomerPortalAccess
crm.portal_access.change_role changeCustomerPortalRole
crm.portal_access.create createCustomerPortalAccess !assertStage18PDevFixtureAccess
crm.portal_access.resend_invitation resendCustomerPortalInvite
crm.portal_access.cancel_invitation cancelCustomerPortalInvite
crm.portal_access.suspend suspendCustomerPortalAccess
crm.portal_access.disable disableCustomerPortalAccess
crm.portal_access.activate activateCustomerPortalAccess
crm.portal_access.reset_password resetCustomerPortalPassword
`);
add('organization',`
organization.memberships.list getUserOrganizations
organization.memberships.set_default setDefaultOrganization
organization.tax.update salesTaxSettingsSchema.safeParse
organization.preferences.read resolveInventoryPolicyFromOrgPreferences resolveQuotePreferencesFromOrgPreferences
organization.preferences.update getPickupRetentionDaysFromSettings recordOperationalDependency
organization.preferences.file_prefix_tools withFilePrefixToolsSetting
organization.preferences.inbound_mail inboundEmailIntakeSettingsService.updateSettings
organization.reset.transactional_data resetTransactionalData
organization.reset.quickbooks_import resetQuickBooksImportData
`);
add('users',`
organization.staff.invite canAssignOrgRole emailService.sendEmail
organization.staff.edit_role PATCH canAssignOrgRole
`);
add('system',`
reports.dashboard.summary operations.read:reports.dashboard.summary
reports.dashboard.work_value operations.read:reports.dashboard.work_value
reports.dashboard.low_inventory operations.read:reports.dashboard.low_inventory
artwork.media.list storage.getAllMediaAssets
artwork.media.create storage.createMediaAsset
artwork.media.remove storage.deleteMediaAsset
`);
add('timeline',`
organization.timeline.aggregate getProductionEventLabel getActorName
organization.audit.list storage.getAuditLogs
`);
add('importJobs',`
imports.staged.validate parseCsvOrThrow storage.createImportJob
imports.staged.inspect storage.getImportJob storage.listImportJobRows !storage.markImportRowsApplied
imports.staged.apply storage.markImportRowsApplied storage.updateImportJobStatus
`);
add('catalogMigrationLab',`
catalog.migration.analyze analyzeCatalogMigrationSource !generateProductIntakeBriefWithRun
catalog.intake.analyze generateProductIntakeBriefWithRun intakeSessionStore.createFromAnalysis
catalog.intake.diagnostics intakeDiagnosticsStore.listRecent !intakeSessionStore.getSessionDetail !read:product_intake.inspect
catalog.intake.detail read:product_intake.inspect intakeDiagnosticsStore.listRecent
catalog.intake.list intakeSessionStore.listSessions
catalog.intake.detail intakeSessionStore.getSessionDetail intakeDiagnosticsStore.listRecent
catalog.intake.answers intakeSessionStore.upsertAnswers
catalog.intake.readiness GET getAiReadiness
catalog.intake.create_draft intakeDraftCreator.createDraftFromSession
catalog.intake.review_draft intakeDraftReviewService.getDraftReview
catalog.intake.update_pricing intakeDraftReviewService.updateDraftPricing
catalog.intake.activate intakeDraftReviewService.activateProduct
catalog.intake.draft_link intakeDraftReviewService.getDraftLinkForProduct
catalog.intake.abandon intakeSessionStore.abandonSession
catalog.intake.delete DELETE intakeSessionStore.deleteSessions
catalog.intake.bulk_delete POST intakeSessionStore.deleteSessions
`);
add('products',`
catalog.products.list filterProductsForCatalog storage.getAllProducts
catalog.products.import_csv storage.createProduct storage.createProductOption storage.createProductVariant
catalog.storefront.preview_enable previewStorefrontEnablement
catalog.storefront.enable_all enableAllActiveStorefrontProducts
catalog.exchange.export exportProducts
catalog.exchange.import buildImportPlan applyImport
catalog.options.read_tree loadCurrentPbv2DraftTreeVersion
catalog.options.save_draft canonicalPbv2OptionConfigurationOperations.saveEditorDraft
catalog.options.publish canonicalProductPublishOperations.execute
pricing.preview.calculate evaluatePricingPreviewFromTree
catalog.products.export_csv storage.getAllProducts storage.getProductVariants Papa.unparse
catalog.products.generate_description productParsingDescriptionGeneratorService.generate
catalog.design.read productDesignConfigRepository.getByProductId
catalog.design.update productDesignConfigRepository.upsertForProduct
catalog.products.create prepareNewProduct storage.createProduct
catalog.products.save_live saveActiveProductEditorConfiguration
catalog.products.save_images saveProductImages
catalog.products.delete storage.deleteProduct
catalog.product_options.list storage.getProductOptions !storage.getAllProducts
catalog.product_options.create storage.createProductOption !storage.createProduct
catalog.product_options.edit storage.updateProductOption
catalog.product_options.delete storage.deleteProductOption
catalog.variants.list storage.getProductVariants !storage.getAllProducts
catalog.variants.create storage.createProductVariant !storage.createProduct
catalog.variants.edit storage.updateProductVariant
catalog.variants.delete storage.deleteProductVariant
`);
add('printerProfiles',`
printing.ticket.destinations listProductionTicketPrinters
printing.ticket.queue queueProductionTicket
printing.item_tag.destinations listItemTagDestinations
printing.item_tag.queue queueItemTagPrint
printing.profiles.list storage.listPrinterProfiles
printing.profiles.create storage.createPrinterProfile
printing.profiles.edit storage.updatePrinterProfile
printing.profiles.set_default storage.setDefaultPrinterProfile
printing.profiles.deactivate storage.deactivatePrinterProfile
printing.profiles.delete storage.deletePrinterProfile
printing.profiles.mark_used storage.markPrinterProfileUsed
printing.traveler.pickup_job getOrderTravelerSource publishPrintAgentWake
printing.shipping.document getShippingDocumentSource publishPrintAgentWake
printing.shipping.ups_label getUpsLabelHistory publishPrintAgentWake
`);
add('productionConfig',`
production.configuration.inspect getProductionConfigForOrganization
production.configuration.repair ensureProductionMapForOrg recordOperationalRecovery
production.steps.list GET getProductionStationStepsForOrganization
production.steps.create createProductionStationStep
production.steps.edit updateProductionStationStep
production.line_rules.read GET getProductionLineItemStatusRulesForOrganization
production.line_rules.edit setProductionLineItemStatusRulesForOrganization
production.intake.from_line assertProductionIntakeNotHeld resolveInitialProductionRoute
production.intake.preview canonicalProductionOperations.previewIntakeLineItems
production.intake.apply_review canonicalProductionOperations.intakeReviewedLineItems
production.intake.schedule canonicalProductionOperations.intakeLineItems applyProductionIntakePostCommit
`);
add('productionAlerts',`
production.alert_presets.list_or_seed ensureStarterAlertPresets serializePreset
production.alert_presets.create productionAlertPresetPayloadSchema.safeParse writePresetAudit
production.alert_presets.edit productionAlertPresetPatchSchema.safeParse writePresetAudit
production.alerts.list listProductionAlertQuerySchema.safeParse resolveAlertScope
production.alerts.create createProductionAlertSchema.safeParse writeAlertAudit
`);
add('prepress',`
prepress.materials.availability items.every getPrepressMaterialContext stockByMaterialId.get
prepress.materials.override appendMaterialOverrideToSpecsJson evaluateMaterialsOverrideAccess
prepress.workspace.history describeProductionEvent
prepress.workspace.queue resolvePrepressQueueEligibility resolvePrepressJobSpecificationsDisplay
prepress.workspace.spec_sheet resolvePrepressJobSpecificationsDisplay !resolvePrepressQueueEligibility
prepress.session.note updatePrepressNote
prepress.session.complete prepressFileService.enqueueFinalProductionFileCopy prepressFileService.ensureFinalArtworkForLineItem
prepress.workflow.send_to_print syncReservedMaterialsForLineItem resolvePostPrepressProductionRoute
`);
add('design',`
design.queue.list isDesignOwnershipJob resolveActiveProductionOwners
design.workspace.detail buildDesignWorkspacePayload getDesignLineItemContext
design.workspace.session buildDesignWorkspaceState insertDesignTimelineLog !completeLineItemDesign
design.workspace.note designNoteKindSchema.default insertDesignAuditLog
design.workspace.complete completeLineItemDesign autoSyncCanonicalProofForLineItem
`);
add('materialsImportExport',`
inventory.csv.export Papa.unparse vendorById.get
inventory.csv.stage normalizeRow validateNormalizedRow
inventory.csv.commit buildMaterialPayload appliedRowIds.push
`);
add('operationalSummary',`
reports.operations.summary operations.read:reports.operations.summary
`);
add('bulkFileRenamer',`
artwork.rename.plan buildLocalRenamePlan issueLocalRenameToken
`);
add('stripe',`
payments.stripe.connection_status resolveStripeReadiness
payments.stripe.connect stripe.accountLinks.create stripe.accounts.create
`);
add('procurement',`
purchasing.vendors.list operations.read:vendors.list
purchasing.vendors.inspect operations.read:vendors.detail
purchasing.vendors.create save:vendors.create
purchasing.vendors.edit save:vendors.edit
purchasing.vendors.delete save:vendors.delete
purchasing.orders.list operations.read:purchase_orders.list
purchasing.orders.search_related operations.read:purchase_orders.related_orders
purchasing.orders.inspect operations.read:purchase_orders.detail
purchasing.orders.create save:purchase_orders.create
purchasing.orders.edit save:purchase_orders.edit
purchasing.orders.delete save:purchase_orders.delete
purchasing.orders.issue save:purchase_orders.issue
purchasing.orders.receive save:purchase_orders.receive
purchasing.orders.acknowledge save:purchase_orders.acknowledge
purchasing.orders.archive save:purchase_orders.archive
purchasing.orders.record_cost save:purchase_orders.actual_cost
purchasing.documents.stage stageProcurementOriginal !operations.execute
purchasing.documents.apply stageProcurementOriginal operations.execute:purchase_orders.apply_vendor_document
purchasing.documents.list operations.read:purchase_orders.vendor_documents
purchasing.documents.original readVendorDocumentOriginal
purchasing.documents.current_pdf storage.getCurrentPurchaseOrderPdf
purchasing.documents.revision_pdf storage.getPurchaseOrderRevision
purchasing.payments.list operations.read:purchase_orders.payments
purchasing.payments.record save:purchase_orders.record_payment
purchasing.payments.void save:purchase_orders.void_payment
purchasing.payments.check_pdf generateVendorCheckPdf
purchasing.orders.deliver_email deliverQueuedPurchaseOrderEmail
`);
add('paymentHistory',`
payments.receipts.list operations.read:payments.listReceipts
payments.receipts.inspect operations.read:payments.receipt
payments.receipts.invoice_history operations.read:payments.invoiceHistory
`);
add('prepressFiles',`
prepress.files.naming_policy GET prepressFileService.getFileUploadNamingPolicy !prepressFileService.getLineItemFiles
prepress.files.upload prepressFileService.uploadLineItemFile
prepress.files.promote_customer_artwork prepressFileService.promoteCustomerArtworkToProductionArtwork
prepress.files.assign_customer_artwork prepressFileService.assignCustomerArtworkAsProductionArtwork
prepress.files.thumbnail_with_repair GET prepressFileService.queueLineItemFilePreviewRepair
prepress.files.queue_preview POST prepressFileService.queueLineItemFilePreviewRepair
prepress.files.download_originals prepressFileService.downloadOriginalsAsZip
prepress.files.list prepressFileService.getLineItemFiles prepressFileService.buildComputedDisplayFilename
prepress.files.replace prepressFileService.replaceLineItemFile
`);
add('orderLineItemFiles',`
artwork.order_line.repair_relationships repairArtworkRelationshipsForLineItem
artwork.order_line.attach POST canonicalArtworkWriteService.attachSourceArtwork storageApplicationService.finalizeUpload
artwork.order_line.allocate PATCH canonicalArtworkWriteService.attachSourceArtwork
artwork.order_line.remove DELETE fileDerivativeRepository.deleteByFileRecordId
`);
add('quoteLineItemFiles',`
artwork.quote_line.attach recordNativeQuoteLink storageApplicationService.finalizeUpload
artwork.quote_line.delete fileRecordRepository.deleteById fileDerivativeRepository.deleteByFileRecordId
`);
add('customers',`
crm.customers.list parseCustomerListCommercialFilters
crm.customers.create canonicalCustomerContactOperations.createCustomer
crm.customers.update canonicalCustomerContactOperations.updateCustomer
crm.customers.configure_bulk canManageCustomerCommercialConfiguration !canManageCustomerCredit !canonicalCustomerContactOperations.createCustomer !canonicalCustomerContactOperations.updateCustomer operations.execute
crm.merging.selected mergeCustomers
crm.merging.duplicate mergeDuplicateCustomers
crm.customers.import_csv applyCsv csvInput.safeParse
`);
add('customerRelations',`
crm.contacts.edit canonicalCustomerContactOperations.updateContact
crm.notes.edit storage.updateCustomerNoteForOrganization
crm.credit_transactions.create storage.createCustomerCreditTransactionForOrganization
crm.credit_transactions.edit storage.updateCustomerCreditTransactionForOrganization
crm.credit_transactions.apply storage.updateCustomerBalance
`);
add('quotes',`
quotes.draft.create canonicalQuoteOperations.createDraft
quotes.documents.pdf generateQuotePdfBytes
quotes.draft.delete storage.deleteQuote
quotes.draft.edit_header canonicalQuoteOperations.updateEditableHeader
quotes.workflow.transition storage.updateQuote
quotes.lines.edit storage.updateLineItem
quotes.lines.remove storage.deleteLineItem
`);
add('productionJobs',`
production.jobs.queue operations.read:production.jobs.queue
production.correction.return_prepress canonicalPrepressOperations.returnProductionJobs
production.jobs.bulk_start canonicalProductionOperations.startJobInTransaction
`);
add('artworkAccess',`
artwork.pdf.measure dimensions sourceSchema.safeParse
artwork.file.read_or_recover readArtwork requestRecovery
`);

add('pricing',`
pricing.formula.list read:pricing.list_formulas
pricing.formula.detail read:pricing.inspect_formula
pricing.formula.products read:pricing.formula_products
pricing.formula.create create:formula
pricing.formula.edit edit:formula
pricing.formula.delete remove:formula
pricing.rules.list read:pricing.list_rules
pricing.template.list read:pricing.list_templates
pricing.template.detail read:pricing.inspect_template
pricing.template.products read:pricing.template_products
pricing.template.create create:template
pricing.template.edit edit:template
pricing.template.delete remove:template
`);
add('quotes',`
quotes.editor.choices readChoices(quoteConfiguration)
quotes.editor.state readChoices(quoteEditorState)
quotes.approvals.count readQuoteOperation(approvalCount)
quotes.approvals.list readQuoteOperation(approvalList)
quotes.draft.list readQuoteOperation(quoteListOperation)
quotes.approvals.request_changes decisionRoute:request_changes
quotes.approvals.approve decisionRoute:approve
quotes.approvals.reject decisionRoute:reject
quotes.list_note.read from:quoteListNotes
quotes.list_note.save insert:quoteListNotes !canonicalQuoteOperations.updateEditableHeader
quotes.bundles.create insert:quoteLineItems update:quoteLineItems
quotes.bundles.edit PATCH update:quoteLineItems !insert:auditLogs
quotes.bundles.remove_child delete:quoteLineItems update:quoteLineItems
quotes.lines.reparent PATCH update:quoteLineItems insert:auditLogs
`);
add('quickbooks',`
accounting.quickbooks.list_jobs GET from:quickbooksJobs parseInt
`);
add('localBridge',`
printing.agents.enroll insert:localBridgeAgents crypto.randomBytes
printing.agents.list GET from:localBridgeAgents from:localFileCopyJobs from:printerProfiles
printing.agents.replacement_preview GET from:printerProfiles canAgentServeQueue !from:localFileCopyJobs
printing.agents.reassign_profiles update:printerProfiles insert:auditLogs
printing.agents.revoke update:localBridgeAgents from:printerProfiles from:localFileCopyJobs !recordBridgeActivity
storage.destinations.upsert insert:localFileDestinations update:localFileDestinations
storage.destinations.remove DELETE update:localFileDestinations
storage.destinations.list GET from:localFileDestinations !from:localBridgeAgents
storage.bridge.copy_jobs GET from:localFileCopyJobs !from:localBridgeAgents !bridgeAuth
printing.agents.download_package zip.directory zip.finalize
`);
add('users',`
organization.staff.remove_membership delete:userOrganizations
organization.staff.admin_create insert:authIdentities insert:userOrganizations !canAssignOrgRole
organization.staff.reset_password update:authIdentities update:users emailService.sendEmail
`);
add('organization',`
organization.list_settings.read from:listSettings
organization.list_settings.save insert:listSettings
`);
add('bugReports.ts',`
support.bugs.create operations.execute:bugReports.create browserReportActor
support.bugs.detail GET from:bugReports insert:auditLogs
support.bugs.edit PATCH update:bugReports insert:auditLogs
support.bugs.add_note insert:bugReportNotes
support.bugs.notes from:bugReportNotes
`);
add('attachments',`
artwork.quote.allocate PATCH update:quoteAttachments !insert:auditLogs
artwork.quote.set_portal_visibility PATCH update:quoteAttachments insert:auditLogs
artwork.quote_files.add POST insert:quoteAttachments generateImageDerivatives !update:quoteAttachments
artwork.quote_attachments.add POST insert:quoteAttachments update:quoteAttachments
storage.objects.initiate_upload storageApplicationService.initiateUpload
storage.objects.set_acl objectStorageService.trySetObjectEntityAclPolicy
storage.chunks.preflight storageApplicationService.preflightCanonicalUpload
artwork.archives.quote GET from:quoteAttachments supabaseService.getSignedDownloadUrl
artwork.archives.selection POST from:orderAttachments from:quoteAttachments supabaseService.getSignedDownloadUrl
`);
add('customerRelations',`
crm.account_credit.inspect operations.read(customerAccountCredit.id)
crm.account_credit.advance recordFunds
crm.account_credit.issue issueFunds
crm.account_credit.reverse reverseCustomerCredit
crm.account_credit.reverse_application reverseCustomerCreditApplication
crm.contacts.customer_list operations.read(customerContactsList.id)
crm.contacts.directory operations.read(contactsDirectory.id)
crm.contacts.detail operations.read(contactDetail.id)
crm.contacts.link operations.execute(linkContact.id)
crm.contacts.unlink operations.execute(unlinkContact.id)
crm.contacts.relationship_status operations.execute(relationshipStatus.id)
crm.contacts.set_primary operations.execute(setPrimaryContact.id)
crm.contacts.set_primary_by_contact operations.execute(legacyPrimary.id) storage.getContactWithRelations
crm.contacts.archive operations.execute(contactArchive.id)
crm.notes.list operations.read(customerNotesList.id)
crm.notes.create operations.execute(addNote.id)
crm.notes.delete operations.execute(customerNoteDelete.id)
crm.credit_transactions.history operations.read(customerCreditHistory.id)
crm.activity.transactions operations.read(transactions.id)
crm.activity.feed operations.read(activity.id)
crm.activity.statement operations.read(statement.id)
`);
add('aiReports',`
reports.saved.list operations.read(saved.list.id)
reports.saved.detail operations.read(saved.get.id)
reports.saved.create operations.execute(saved.create.id)
reports.saved.edit operations.execute(saved.update.id)
reports.saved.add_version operations.execute(saved.version.id)
reports.saved.archive operations.execute(saved.archive.id)
reports.sharing.create operations.execute(saved.issue.id) takeStaffLinkDelivery
reports.sharing.revoke operations.execute(saved.revoke.id)
`);
add('productionJobs',`
production.history.completed completedHistoryRangeSchema.safeParse completedProductionSearchText
production.jobs.location resolveProductionItemLocation
production.jobs.workspace getTimerStateForJob from:productionAlerts
production.jobs.route transitionToStation appendEvent
production.correction.return returnProductionForCorrection
production.jobs.bulk_status bulkActiveStatusSchema.safeParse loadAndValidateBulkJobs
production.jobs.bulk_assign_printer bulkPrinterAssignmentSchema.safeParse update:productionJobs
production.ink.list listProductionInkOptions
production.ink.report recordProductionInkIssue
production.jobs.recover_completion restoreOrderProductionStateAfterUndo stageProductionJobOperationalDependencies
production.reprints.line insert:reprintRequests insert:auditLogs
production.jobs.record_media mediaSchema.safeParse appendEvent
production.jobs.add_shop_note noteSchema.safeParse appendEvent
production.jobs.set_status statusSchema.safeParse updateProductionJobStatusWorkflow
`);
add('bugReports.ts',`
support.bugs.list listBugReportsQuerySchema.safeParse from:bugReports
support.bugs.share_text loadReportForSharing !archive.finalize
support.bugs.package loadReportForSharing archive.finalize
support.bugs.upload_screenshot operations.execute:bugReports.stageScreenshot storageApplicationService.finalizeUpload BusBoy
support.bugs.screenshot_urls svc.getSignedDownloadUrl attachmentFromLegacyPath
`);
add('chatGptConnection',`
organization.connection.inspect currentGrants revokeToken !ory.revokeOAuth2ConsentSessions
organization.connection.revoke currentGrants ory.revokeOAuth2ConsentSessions
`);
add('products',`
catalog.variants.list nativeProducts.read:products.variants
catalog.variants.create POST writeProduct:products.edit_variant
catalog.variants.edit PATCH writeProduct:products.edit_variant
catalog.variants.delete DELETE writeProduct:products.edit_variant
catalog.storefront.enable_all writeProduct:products.enable_storefront
catalog.products.create writeProduct:products.create
catalog.products.save_images nativeProducts.execute:products.assign_images
`);
add('customerPortalAccess',`
crm.portal_onboarding.companies operations.read:portal.companies !portalOnboardingRowsToCsv
crm.portal_onboarding.export operations.read:portal.companies portalOnboardingRowsToCsv
crm.portal_onboarding.batches operations.read:portal.batches
crm.portal_access.list operations.read:portal.access
crm.portal_access.change_role execute:portal.change_role
crm.portal_access.cancel_invitation execute:portal.cancel-invite
crm.portal_access.suspend execute:portal.suspend
crm.portal_access.disable execute:portal.disable
crm.portal_access.activate execute:portal.activate
`);
add('materialsImportExport',`
inventory.csv.export operations.read:materials.exportCsv
inventory.csv.stage operations.execute:materials.stageImport
inventory.csv.list_imports operations.read:materials.listImports
inventory.csv.import_detail operations.read:materials.getImport
inventory.csv.commit operations.execute:materials.commitImport
inventory.csv.cancel operations.execute:materials.cancelImport
inventory.csv.skip_invalid operations.execute:materials.skipInvalidImportRows
`);
add('catalogMigrationLab',`
catalog.intake.list read:product_intake.list
catalog.intake.answers write:product_intake.answer
catalog.intake.create_draft write:product_intake.create_draft
catalog.intake.review_draft read:product_intake.draft_review
catalog.intake.update_pricing write:product_intake.draft_pricing
catalog.intake.activate write:product_intake.activate
catalog.intake.draft_link read:product_intake.draft_link
catalog.intake.abandon write:product_intake.abandon
catalog.intake.delete DELETE write:product_intake.cleanup
catalog.intake.bulk_delete POST write:product_intake.cleanup
`);
add('customers',`
crm.customers.delete operations.execute(deleteCustomer.id)
crm.merging.preview operations.read(mergePreview.id)
crm.customers.csv_template operations.read(csvTemplate.id)
crm.customers.export operations.read(csvExport.id)
crm.customers.detail operations.read(customerDetail.id)
crm.customers.production_folder operations.read(customerFolder.id)
crm.customers.set_folder operations.execute(setFolder.id)
`);
add('productionJobs',`
production.jobs.start executeJob:production.jobs.start
production.jobs.pause executeJob:production.jobs.pause
production.jobs.complete executeJob:production.jobs.complete
`);
add('catalogSettings',`
catalog.types.list registry.read(products.list.id)
catalog.types.create write(products.create)
catalog.types.update write(products.update)
catalog.types.remove write(products.remove)
organization.numbering.list registry.read(numbers.list.id)
`);
add('printerProfiles',`
printing.quick_note.destinations operations.read:printing.quickNote.destinations
printing.quick_note.submit operations.execute(noteId)
printing.profiles.set_default operations.execute:printing.profiles.default
printing.profiles.deactivate operations.execute:printing.profiles.deactivate
`);
add('platform.ts',`
platform.organizations.list getEditableOrganizations
platform.organizations.edit updateOrganizationForPlatform
platform.configuration_copy.preview getConfigurationCopyPreview !createOrgWithInvite
platform.configuration_copy.list listRecentConfigurationCopyJobs
platform.configuration_copy.inspect getConfigurationCopyJob
platform.configuration_copy.retry retryConfigurationCopyJob
platform.contact_migration.source_status customerContactMigrationService.getQuickBooksSourceStatus
platform.contact_migration.retrieve customerContactMigrationService.retrieveQuickBooksSourceSnapshot
platform.contact_migration.upload customerContactMigrationService.uploadQuickBooksSourceSnapshot
platform.contact_migration.batches customerContactMigrationService.listBatches
platform.contact_migration.create customerContactMigrationService.createBatch
platform.contact_migration.inspect customerContactMigrationService.getBatch !customerContactMigrationService.applyReviewDecision !customerContactMigrationService.buildReportCsv
platform.contact_migration.review customerContactMigrationService.applyReviewDecision
platform.contact_migration.finalize customerContactMigrationService.finalizeBatch
platform.contact_migration.report customerContactMigrationService.buildReportCsv
platform.organizations.create createOrgWithInvite
`);
add('staffPortalPreview',`
portal.preview.start startStaffPortalPreview requireInternalPreviewActor
portal.preview.inspect isStaffPortalPreviewExpired requireInternalPreviewActor
portal.preview.end endStaffPortalPreview requireInternalPreviewActor !isStaffPortalPreviewExpired
`);
add('developerPortalImpersonation',`
platform.portal_diagnostics.access listCustomerPortalAccess
platform.portal_diagnostics.start startDeveloperPortalImpersonation
platform.portal_diagnostics.inspect resolveDeveloperPortalImpersonation
platform.portal_diagnostics.end POST ops.read:platform.portal_diagnostics.end endDeveloperPortalImpersonation
platform.portal_diagnostics.inspect GET ops.read:platform.portal_diagnostics.inspect
`);
add('portal',`
portal.preview.session portalGet(getPortalSession)
portal.preview.dashboard portalGet(getPortalDashboard)
portal.preview.statement portalGet(getPortalCustomerStatement)
portal.preview.statement_pdf portalStatementPdf
portal.preview.profile portalGet(getPortalProfile)
portal.preview.products portalGet(listPortalStorefrontProducts)
portal.preview.product portalGetById(getPortalStorefrontProduct)
portal.preview.price portalPostById(previewPortalStorefrontPrice)
portal.diagnostics.cart GET ops.read:portal.diagnostics.cart diagnosticCartActor getPortalStorefrontCart
portal.preview.invoices portalGet(listPortalInvoices)
portal.preview.invoice_pdf portalInvoicePdf
portal.preview.invoice_files portalGetById(listPortalInvoiceFiles)
portal.preview.invoice_file portalFileDownload(getPortalInvoiceFileDownload)
portal.preview.invoice_payments portalGetById(listPortalInvoicePayments)
portal.preview.payment_configuration portalGetById(getPortalStripeRuntimeConfig)
portal.preview.payment_diagnostics getPortalStripeDiagnosticScope
portal.preview.payment_intent portalPostById(createPortalStripePaymentIntent)
portal.preview.grouped_intent portalPost(createPortalGroupedStripePaymentIntent)
portal.preview.payment_validate portalPostById(validatePortalStripePayment)
portal.preview.grouped_validate portalPost(validatePortalGroupedStripePayment)
portal.preview.grouped_recover portalPost(recoverPortalGroupedStripePayment)
portal.preview.grouped_confirm portalPost(confirmPortalGroupedStripePayment)
portal.preview.payment_confirm portalPostById(confirmPortalStripePayment)
portal.preview.invoice portalGetById(getPortalInvoice)
portal.preview.orders portalGet(listPortalOrders)
portal.preview.order_files portalGetById(listPortalOrderFiles)
portal.preview.order_file portalFileDownload(getPortalOrderFileDownload)
portal.preview.order portalGetById(getPortalOrder)
portal.preview.proofs portalGet(listPortalProofs)
portal.preview.proof_file portalProofFileDownload(getPortalProofFileDownload)
portal.preview.proof portalGetById(getPortalProof)
portal.preview.quotes portalGet(listPortalQuotes)
portal.preview.quote_files portalGetById(listPortalQuoteFiles)
portal.preview.quote_file portalFileDownload(getPortalQuoteFileDownload)
portal.preview.quote portalGetById(getPortalQuote)
`);
add('productionBulletReconciliation',`
production.reconciliation.audit auditProductionBullets
production.reconciliation.apply reconcileHistoricalProductionBullet
`);
add('quotes',`
quotes.pricing.calculate priceLineItem resolvePbv2RuntimeDimensions !prepareLineCreateRequest
quotes.export.csv buildCsv storage.getUserQuotesPaginated
quotes.draft.inspect refreshQuoteAggregateTotals storage.getQuoteById GET !generateQuotePdfBytes
quotes.draft.editor_save quoteEditorSaveBodySchema.safeParse saveQuoteEditor
quotes.lines.reorder persistQuoteLineOrder
quotes.admin.list storage.getAllQuotes !csvRows.push
quotes.admin.export storage.getAllQuotes csvRows.push
`);
add('attachments',`
artwork.assets.original resolveOriginalFileAccess
artwork.assets.thumbnail resolveDerivativeFileAccess
artwork.quote_files.list GET enrichAttachmentWithUrls !listQuoteAttachments
artwork.upload.chunk writeUploadChunkFromStream
artwork.upload.finalize finalizeUploadSession
artwork.quote_attachments.list listQuoteAttachments listQuoteAttachments(quoteId)
artwork.quote_files.list listQuoteAttachments listQuoteAttachments(req.params.id)
artwork.quote_attachments.review reviewCustomerUpload
artwork.quote_attachments.promote promoteCustomerUpload
artwork.quote_attachments.download resolveAttachmentDownloadTarget !archive.finalize
`);
add('pbv2OptionGroupTemplates',`
catalog.option_group_template.list ilike conditions.push
catalog.option_group_template.inspect GET getAccessibleTemplate
catalog.option_group_template.extract extractOptionGroupTemplateTree
catalog.option_group_template.edit patchSchema.safeParse getAccessibleTemplate
catalog.option_group_template.clone cloneTemplateIntoTree
catalog.option_group_template.archive POST getAccessibleTemplate !cloneTemplateIntoTree
`);
add('bulkFulfillment',`
fulfillment.bulk.permissions bulkFulfillmentOperations.permissions
fulfillment.bulk.context registry.read(context.id)
fulfillment.bulk.preview registry.read(preview.id)
fulfillment.bulk.apply registry.execute(bulk.id)
`);
add('productionJobs',`
production.jobs.undo_complete executeJob:production.jobs.undo
`);
add('prepress',`
prepress.session.start startSession transitionLineItemWorkflowState
prepress.session.complete completeSession enqueueCompletedFiles
prepress.workflow.send_to_print sendToPrint
prepress.workflow.return_to_prepress findActiveJobForLineItem insertPrepressTimelineLog
`);
add('prepressFiles',`
prepress.files.stage_original stagePrepressOriginal
prepress.files.job_archive sendScopedFileArchive jobArchive
prepress.files.run_archive sendScopedFileArchive runArchive
prepress.files.download downloadLineItemFile
production.jobs.download_file downloadProductionFileForJob
`);
add('orderLineItemFiles',`
artwork.order_line.archive artworkName lineItemArtworkReadResolver.resolveForLineItem
artwork.order_line.list enrichAssetsWithRoles lineItemArtworkReadResolver.resolveForLineItem !artworkName
artwork.order_line.download resolveOriginalFileAccess resolution.artwork.find
artwork.order_line.assign_side assignOrderLineItemArtworkSide
artwork.sets.create createArtworkSet
artwork.sets.quantity updateArtworkSetQuantity
`);
add('search',`organization.search.cross_entity documentNumberMatchesSearch storage.getAllContacts`);
add('pricingAudit',`pricing.audit.inspect analyzeFormula classifyPricingType`);
add('materialsImportExport',`inventory.csv.stage_source stageMaterialCsv !operations.execute`);
add('design',`design.workspace.adjust_time actionType=design_time_adjusted insertDesignAuditLog`);
add('bulkFileRenamer',`artwork.rename.authorize verifyLocalRenameToken`);
add('accountsReceivableReport',`
reports.receivables.inspect nativeArQuery operations.read !buildSimpleXlsx
reports.receivables.export nativeArQuery buildCsv buildSimpleXlsx
`);
add('dailyProductionReport',`
reports.daily_production.inspect operations.read !renderPdf
reports.daily_production.pdf renderPdf pdfViewIsValid
`);
add('platform.ts',`
platform.organizations.finalize_deletion update:organizations deleteState=soft_deleted
platform.organizations.restore update:organizations deleteState=active
`);
add('me.ts',`
organization.memberships.my_orgs resolveActiveOrganization from:userOrganizations
organization.memberships.switch_active setActiveOrgBodySchema.safeParse writePlatformAuditLog
`);
add('billingOwnership',`
billing.ownership.inspect_invoice operations.read(invoiceOwnershipReview.id)
billing.ownership.inspect_order getBillingOwnershipReview from:invoices
billing.ownership.resolve operations.execute(resolveInvoiceOwnershipReview.id)
`);
add('invoiceCustomerRelease',`billing.invoices.release_to_customer operations.execute(releaseInvoiceOperation.id)`);
add('orders',`orders.records.entry_choices staffOps.read(orderEntryChoices.id)`);
add('orderStatusPillCatalog',`
orders.status_configuration.create createStatusPill
orders.status_configuration.edit updateStatusPill
orders.status_configuration.remove deleteStatusPill
orders.status_configuration.set_default setDefaultPill
`);
add('products',`
catalog.exchange.csv_template GET Papa.unparse !storage.getAllProducts
catalog.options.read_tree nativeProducts.read:products.live_configuration
catalog.products.detail GET storage.getProductById !readPbv2OverrideConfig !storage.getProductOptions !productDesignConfigRepository.getByProductId
catalog.overrides.inspect GET readPbv2OverrideConfig
catalog.overrides.validate validateTreeForPublish !writePbv2OverrideConfig !canonicalProductPublishOperations.execute !readPbv2OverrideConfig POST !writeProduct
catalog.overrides.save insert:pbv2TreeVersions writePbv2OverrideConfig
catalog.overrides.toggle update:products readPbv2OverrideConfig validateTreeForPublish !insert:pbv2TreeVersions
catalog.overrides.disable update:products writePbv2OverrideConfig !readPbv2OverrideConfig
`);
add('quoteLineItemFiles',`
artwork.quote_line.asset_list assetRepository.listAssetsForParent enrichAssetsWithRoles
artwork.quote_line.legacy_list GET enrichAttachmentWithUrls temporaryLineFiles
artwork.quote_line.asset_list GET listLineArtwork enrichAssetsWithRoles
artwork.quote_line.derivatives resolveDerivativeFileAccess
`);
add('printerProfiles',`
printing.shipping.destinations supportsShippingDocumentAgent supportsUpsLabelAgent
printing.traveler.destinations GET canAgentServeQueue !supportsShippingDocumentAgent !supportsProfileTestAgent
printing.traveler.preferences GET from:listSettings
printing.traveler.save_preferences PUT insert:listSettings
printing.traveler.direct_job insert:directPrintJobs from:orders !supportsProfileTestAgent
printing.profiles.test_job supportsProfileTestAgent insert:directPrintJobs
printing.profiles.test_status job.lastError.replace from:directPrintJobs
`);
add('productionConfig',`
production.stations.list operations.read:production.stations.list
production.steps.reorder operations.execute(reorder)
`);
add('productionAlerts',`
production.alert_presets.archive update:productionAlertPresets writePresetAudit !productionAlertPresetPatchSchema.safeParse
production.alerts.acknowledge update:productionAlerts writeAlertAudit insert:productionEvents
production.alerts.resolve update:productionAlerts writeAlertAudit !insert:productionEvents
`);
add('quickbooks',`
accounting.quickbooks.list_jobs GET from:accountingSyncJobs conditions.push
accounting.quickbooks.inspect_job GET from:accountingSyncJobs !conditions.push
`);
add('stripe',`payments.stripe.disconnect assertStripeServerConfig update:organizationPaymentSettings`);
add('paymentProvider',`payments.provider.local_configuration operations.read(localStatus.id)`);
add('aiTriageBriefs',`
support.triage.list operations.read(list.id)
support.triage.detail operations.read(detail.id) !generateAiTriageBriefPdfBytes
`);
add('aiReviews',`support.reviews.current operations.read(current.id)`);
add('bugReports.ts',`
support.bugs.list operations.read:bugReports.list
support.bugs.share_text operations.read:bugReports.shareText
support.bugs.detail operations.read:bugReports.detail
support.bugs.edit operations.execute:bugReports.setStatus
support.bugs.add_note operations.execute:bugReports.addNote
support.bugs.notes operations.read:bugReports.notes
support.bugs.screenshot_file fs.access path.resolve
`);
add('organization',`
organization.settings.current GET from:organizations !resolveInventoryPolicyFromOrgPreferences !operations.read
organization.tax.read organizationOps.read(readTax.id)
organization.tax.update organizationOps.execute(updateTax.id)
organization.preferences.file_prefix_tools organizationOps.execute(updatePrefixTools.id)
organization.preferences.inbound_mail organizationOps.execute(updateEmailIntake.id)
inventory.policy.update policyRegistry.execute:inventory.updatePolicy
`);
add('users',`
organization.staff.list registry.read(directory.id)
organization.staff.admin_directory registry.read(adminDirectory.id)
organization.staff.edit_role registry.execute(changeMemberRole.id)
organization.staff.remove_membership registry.execute(removeMembership.id)
`);
add('companySettings',`
organization.company.inspect registry.read(companyOperations.get.id)
organization.company.upload_logo decodeLogoUpload updateLogoReference
organization.company.clear_logo registry.execute(companyOperations.removeLogo.id)
`);
add('customerRelations',`
crm.account_credit.advance operations.execute(record.id)
crm.account_credit.issue operations.execute(issue.id)
crm.account_credit.reverse operations.execute(reverseLot.id)
crm.account_credit.reverse_application operations.execute(reverseAllocation.id)
`);
add('customers',`
crm.customers.deletion_impact operations.read(deleteImpact.id)
crm.merging.selected operations.execute(mergeSelected.id)
crm.merging.duplicate operations.execute(mergeDuplicate.id)
crm.customers.import_csv operations.execute(csvApply.id) operations.read(csvValidate.id)
`);
add('email',`quotes.email.send staffOps.execute(quoteSend.id)`);
add('catalogMigrationLab',`catalog.intake.analyze write:product_intake.start`);
add('quotes',`
quotes.draft.create operations.execute(formCreate.id) operations.execute(createPricedQuote.id)
quotes.draft.editor_save operations.execute(formEdit.id) operations.execute(savePricedQuoteEdit.id)
quotes.workflow.inspect operations.read(quoteWorkflowRead.id)
`);
add('mvpInvoicing',`payments.invoice_payment.void_unscoped operations.execute(voidManualPaymentOperation.id) from:payments`);
add('aiKnowledge',`
knowledge.documents.list handle(list.id) handle:read
knowledge.documents.search handle(search.id) handle:read
knowledge.documents.sync handle(sync.id) handle:execute
knowledge.documents.feedback handle(submit.id) handle:execute
`);
add('groupedStripePayments',`
payments.grouped_stripe.configuration ops.read(groupedCheckoutConfiguration.id) browserCheckoutConfiguration
payments.grouped_stripe.initiate work callback:initiateFullBalanceStripePayment
payments.grouped_stripe.validate work callback:validateGroupedStripePayment
payments.grouped_stripe.confirm work callback:confirmGroupedStripePayment
payments.grouped_stripe.status work callback:readGroupedStripePayment
payments.grouped_stripe.recover work callback:recoverStripeInvoiceClaims
`);
add('materialsImportExport',`
inventory.csv.template operations.read binding:id=materials.importTemplate
inventory.csv.demo operations.read binding:id=materials.importDemo
inventory.csv.field_guide operations.read binding:id=materials.importFieldGuide
`);
add('fulfillment',`
fulfillment.orders.confirm_delivery invoke binding:operation=staff.delivery
fulfillment.orders.archive_completed invoke binding:operation=staff.completedArchive
pickup.tickets.record_retention invoke(staff.archivePickup)
`);
add('orderStatusPillCatalog',`
orders.status_configuration.staff_catalog listStatusPills seedDefaultPillsForOrg !listStatusPills(undefined)
orders.status_configuration.settings_catalog listStatusPills(undefined) seedDefaultPillsForOrg
`);
add('attachments',`
storage.objects.download getTenantObjectKeyCandidates getSignedUrlFromCache fetch !canPortalAccessStorefrontImage
storage.objects.stream canPortalAccessStorefrontImage canReadProductImageKey
artwork.archives.quote GET archive.finalize from:quoteAttachments
artwork.archives.selection POST archive.finalize from:orderAttachments from:quoteAttachments
`);
add('bulkFileRenamer',`
artwork.rename.check_enabled GET isEnabled middleware.assertInternalUser !path.resolve
artwork.rename.download_helper GET isEnabled middleware.assertInternalUser path.resolve
`);
add('system',`
organization.system.status readSystemStatus req.get:host req.get:origin
organization.system.environment readSystemEnvironment req.get:host req.get:origin
`);
add('productionJobs',`
production.jobs.assign_printer bodySchema.safeParse appendEvent update:productionJobs !isCanceledOrder !transitionToStation
production.jobs.reprint isTerminalProductionStatus appendEvent update:productionJobs
`);
add('prepressFiles',`
prepress.files.handles ops.read(listFiles.id)
prepress.files.allocation allocate PATCH
prepress.files.remove bridgeJobs.some update:lineItemFiles
`);
add('catalogSettings',`
organization.variables.create POST isNumberingName registry.execute(numbers.create.id)
organization.variables.edit PATCH editVariable
organization.variables.delete DELETE editVariable
`);
add('companySettings',`
organization.company.save POST save
organization.company.edit PATCH save
`);
add('products',`
catalog.exchange.import productImportV2ApiRequestSchema.safeParse writeProduct
catalog.exchange.export nativeCatalogExport writeProduct
catalog.options.save_draft validateTreeHasBasePrice writeProduct
`);
add('products',`
catalog.options.publish writeProduct:products.publish_configuration
catalog.products.save_live writeProduct:products.edit_live_configuration
`);
add('quotes',`
quotes.lines.add assertQuoteEditable getProductWorkflowDefaults allowedStatus.includes
quotes.lines.temporary runLineCreateRequest readLineCreateResult !assertQuoteEditable
`);
add('localBridge',`printing.agents.download_traveler_installer res.download:PrintersHero-Print-Agent-win-x64.zip`);
add('productionJobs',`production.jobs.record_print_event appendEvent type=ticket_printed`);
add('design',`
design.workflow.send executeExplicitLineItemWorkflowAction toState=needs_design assertParentOrderInProduction
design.workflow.start executeExplicitLineItemWorkflowAction assertParentOrderInProduction !toState=needs_design
design.workflow.return executeExplicitLineItemWorkflowAction toState=needs_design !assertParentOrderInProduction
`);
add('organization',`organization.lifecycle.request_deletion update:organizations actionType=org.delete.requested`);
add('debug',`organization.diagnostics.customer_linkage ops.read(customerLinkageDiagnostic.id) staffActorFromRequest`);
add('quickbooksRecord',`
billing.quickbooks.retry_invoice handle:invoice_retry
billing.quickbooks.enqueue_invoice handle:invoice_queue
billing.quickbooks.sync_invoice handle:invoice_sync
payments.quickbooks.sync_payment handle:payment_sync
`);
add('productPlanning',`planning.analysis.submission_status operations.read:productPlanning.submissionStatus`);
add('customerPortalAccess',`
crm.portal_access.create submitMail:portal.invite_contact
crm.portal_access.resend_invitation submitMail:portal.resend_invite
crm.portal_access.reset_password submitMail:portal.reset_password
`);
add('customerRelations',`crm.contacts.edit operations.execute(contactProfile.id)`);
add('productionBulletReconciliation',`
production.reconciliation.audit auditInput.safeParse operations.read(audit.id)
production.reconciliation.apply nativeApply.safeParse operations.execute(apply.id)
`);
add('bugReports.ts',`support.bugs.screenshot_file scopedLocalScreenshot fs.access`);
add('quotes',`
quotes.draft.inspect operations.read(quoteDetail.id) quoteDetail.read
quotes.lines.add prepareLineCreateRequest operations.execute(addLine.id)
quotes.lines.reorder lineTransport(reorderLine)
quotes.admin.list operations.read(adminQuotes.id) !csvRows.push
quotes.admin.export operations.read(adminQuoteCsv.id) csvRows.push
`);
add('productionAlerts',`
production.alert_presets.archive handle:production.alert_presets.archive
production.alerts.acknowledge handle:production.alerts.acknowledge
production.alerts.resolve handle:production.alerts.resolve
`);
add('users',`
organization.staff.list handle(directory.id)
organization.staff.admin_directory handle(adminDirectory.id)
organization.staff.edit_role handle(changeMemberRole.id)
organization.staff.remove_membership handle(removeMembership.id)
`);
add('orders',`shipping.payer.editor staffOps.read(orderPayerHandoff.id)`);
add('aiTriageBriefs',`
support.triage.pdf operations.read(pdfOperation.id) generateAiTriageBriefPdfBytes pdf.take
support.triage.request operations.execute:support.generateTriageBrief triageBriefFilterSchema.safeParse quota.prepaid
`);
add('bugReports.ts',`
support.bugs.package operations.read(reportPackage.id) archive.finalize packageDelivery.take
support.bugs.screenshot_urls operations.read(screens.id)
support.bugs.screenshot_bytes operations.read(screen.id) image.take scopedLocalScreenshot
`);
add('aiReviews',`
support.reviews.request operations.execute:support.startBugReview quota.prepaid
support.reviews.rerun operations.execute:support.rerunBugReview quota.prepaid
`);
add('quotes',`
quotes.bundles.create lineTransport(groupLines)
quotes.bundles.edit lineTransport(updateBundle)
quotes.bundles.remove_child lineTransport(ungroupLine)
quotes.lines.reparent lineTransport(parentLine)
quotes.lines.edit lineTransport(patchLine)
quotes.lines.remove lineTransport(deleteLine)
`);
add('productionRuns',`
production.runs.list operations.read:production.runs.list
production.runs.create write:create deps.assertInternalUser
production.runs.create_prepress write:createPrepress deps.assertInternalUser
production.run_files.list operations.read:production.runs.files
production.run_files.upload write:uploadFile stageRunOriginal
production.run_files.replace write:replaceFile stageRunOriginal
production.run_files.retire write:retireFile deps.assertInternalUser
production.runs.transition write(input.action) deps.assertInternalUser
production.runs.reconcile_canceled write:reconcile actorIsAdmin
production.runs.return_to_prepress write:returnPrepress deps.assertInternalUser
production.runs.complete_return write:repairReturn actorIsAdmin
production.runs.reopen_completed write:reopen actorIsAdmin
production.runs.repair_handoff write:repairHandoff actorIsAdmin
production.runs.record_outcome write:outcomes deps.assertInternalUser
production.runs.return_selected write:returnMembers deps.assertInternalUser
production.runs.record_progress write:sheetProgress deps.assertInternalUser
`);
add('productionAlerts',`
production.alert_presets.list handle:production.alert_presets.list
production.alert_presets.seed handle:production.alert_presets.seed
production.alert_presets.create handle:production.alert_presets.create
production.alert_presets.edit handle:production.alert_presets.update
production.alerts.list handle:production.alerts.list
production.alerts.create handle:production.alerts.create
`);
add('inboundOrders',`intake.processing.resume write:inbound.resume_submission`);
add('procurement',`
purchasing.payments.check_pdf operations.read:purchase_orders.check_pdf renderNativePurchasePdf
purchasing.payments.check_preview checkPreview staffActorFromRequest
purchasing.documents.current_pdf operations.read:purchase_orders.pdf renderNativePurchasePdf
`);
add('adminStorage',`
storage.settings.read ops.read:storage.settings nativeBrowserData
storage.settings.validate ops.read:storage.validate storageDrafts.capture
storage.settings.save ops.execute:storage.save storageDrafts.capture
storage.settings.activate ops.execute:storage.activate nativeBrowserData
`);
add('jobs',`production.line_workflow.transition staffOps.execute(workflow.id) withOperationalEventScope`);
add('users',`
organization.staff.invite handle(inviteStaff.id)
organization.staff.admin_create handle(createStaff.id)
organization.staff.reset_password handle(resetStaff.id)
`);
add('customerRelations',`
crm.credit_transactions.create operations.execute(addLedger.id)
crm.credit_transactions.edit operations.execute(editLedger.id)
crm.credit_transactions.apply operations.execute(adjustBalance.id)
`);
add('customers',`
crm.customers.create operations.execute(createCustomer.id) canManageCustomerCredit
crm.customers.update operations.execute(editForm.id) operations.execute(customerProfile.id)
`);
add('system',`
artwork.media.list media.read:media.list nativeBrowserData
artwork.media.create media.execute:media.create mediaUploads.capture
artwork.media.remove media.execute:media.delete mediaActor
`);
add('quotes',`
quotes.draft.edit_header lineTransport(patchHeader) legacyHeader.strip
quotes.draft.delete lifecycleRoute(deleteQuoteOperation)
quotes.list_note.read lifecycleRoute(getListNote)
quotes.list_note.save lifecycleRoute(setListNote)
quotes.workflow.transition lifecycleRoute(transitionQuote)
quotes.copy.revision lifecycleRoute(revise)
quotes.lines.temporary operations.execute(tempLine.id) prepareLineCreateRequest
`);
add('search',`organization.search.cross_entity operations.read:search.global`);
add('pricingAudit',`pricing.audit.inspect ops.read(audit.id)`);
add('bulkFileRenamer',`
artwork.rename.check_enabled registry.read(ops.status.id) middleware.assertInternalUser
artwork.rename.download_helper registry.read(ops.handoff.id) path.resolve
`);
add('portalFollowUps',`
crm.portal_followup.list ops.read(list.id) filter.catch
crm.portal_followup.set_status ops.execute(update.id)
`);
add('email',`
communications.email.test reviewedSend(testEmail)
orders.email.send reviewedSend(orderEmail)
communications.gmail.connection staffOps.read(connectionStatus.id)
communications.gmail.disconnect staffOps.execute(disconnectEmail.id)
communications.gmail.from_name staffOps.execute(updateFromName.id)
`);
add('jobs',`production.line_workflow.return_upstream staffOps.execute(upstream.id) withOperationalEventScope`);
add('timeline',`
organization.timeline.aggregate registry.read(timeline.id)
organization.audit.list registry.read(audit.id)
`);
add('customerStatements',`billing.statement.queue_email registry.execute:statements.queueEmail`);
add('importJobs',`
imports.staged.capture stageMaterialCsv !operations.execute
imports.staged.validate operations.execute:importJobs.validate
imports.staged.inspect operations.read:importJobs.read
imports.staged.apply operations.execute:importJobs.apply
`);
add('orderStatusPillCatalog',`
orders.status_configuration.create effect:createStatusPill
orders.status_configuration.edit effect:updateStatusPill
orders.status_configuration.remove effect:deleteStatusPill
orders.status_configuration.set_default effect:setDefaultPill
`);
add('inkMaster',`
printing.ink_printers.list GET effect:service.listInkMasterPrinters
printing.ink_printers.initialize POST effect:service.listInkMasterPrinters effect:service.createInkMasterPrinter
printing.ink_printers.edit PATCH effect:service.updateInkMasterPrinter
printing.ink_printers.activate POST effect:service.setInkMasterPrinterActive
printing.ink_printers.deactivate DELETE effect:service.setInkMasterPrinterActive
printing.ink_specs.list GET effect:service.listInkMasterSpecs
printing.ink_specs.edit PATCH effect:service.updateInkMasterSpec
printing.ink_specs.remove DELETE effect:service.deleteInkMasterSpec
`);
add('jobs',`
production.job_status.list GET effect:repo().getJobStatuses
production.job_status.create POST effect:repo(tx).createJobStatus
production.job_status.edit PATCH effect:repo(tx).updateJobStatus
production.job_status.delete DELETE effect:repo(tx).deleteJobStatus
production.jobs.list GET effect:repo().getJobs
production.jobs.detail GET effect:jobRow
production.jobs.edit PATCH effect:repo(tx).updateJob
production.jobs.add_note POST effect:repo(tx).addJobNote
`);
add('pbv2OptionGroupTemplates',`
catalog.option_group_template.clone effect:cloneTemplateIntoTree
catalog.option_group_template.extract effect:extractOptionGroupTemplateTree
`);
add('design',`
design.queue.list GET effect:resolveActiveProductionOwners
design.workspace.detail GET effect:buildDesignWorkspacePayload
design.workspace.complete POST effect:completeLineItemDesign
`);
add('productionItemLabels',`
printing.item_labels.destinations operations.read(readId)
printing.item_labels.preview operations.read(previewId)
printing.item_labels.queue operations.execute(printId)
`);
add('orderLineItemFiles',`
artwork.order_line.archive registry.read:orderArtwork.archive sendScopedFileArchive
artwork.order_line.list registry.read:orderArtwork.list
artwork.order_line.download registry.read:orderArtwork.source
artwork.order_line.assign_side editRoute:orderArtwork.side
artwork.order_line.attach editRoute:orderArtwork.attach
artwork.order_line.remove editRoute:orderArtwork.remove
artwork.order_line.allocate editRoute:orderArtwork.allocation
`);
add('billingOwnership',`billing.ownership.override operations.execute(overrideOp.id)`);
add('catalogMigrationLab',`
catalog.intake.diagnostics read:product_intake.diagnostics !read:product_intake.inspect
catalog.intake.detail read:product_intake.inspect read:product_intake.diagnostics
catalog.intake.readiness read:product_intake.readiness
`);
add('products',`
catalog.exchange.stage_csv stageProductCsv
catalog.exchange.csv_template nativeProducts.read:products.csv_template
catalog.products.import_csv nativeProducts.execute:products.import_csv
catalog.options.save_draft writeProduct:products.edit_draft_configuration
catalog.overrides.inspect nativeProducts.read:products.override
catalog.overrides.validate nativeProducts.read:products.validate_override
catalog.products.export_csv nativeProducts.read:products.export_csv
catalog.product_options.list nativeProducts.read:products.options
catalog.product_options.create POST writeProduct:products.edit_option kind=create
catalog.product_options.edit PATCH writeProduct:products.edit_option kind=update
catalog.product_options.delete DELETE writeProduct:products.edit_option kind=delete
catalog.overrides.save POST writeProduct:products.edit_override kind=save
catalog.overrides.toggle POST writeProduct:products.edit_override kind=toggle
catalog.overrides.disable POST writeProduct:products.edit_override kind=disable
`);
add('products',`catalog.products.clone_candidates nativeProducts.read:products.clone_candidates`);
add('pbv2OptionGroupTemplates',`
catalog.option_group_template.list GET effect:listTemplates
catalog.option_group_template.inspect GET effect:activeTemplate
catalog.option_group_template.edit PATCH effect:prepareUpdate
catalog.option_group_template.archive POST effect:mutable !effect:prepareUpdate !effect:cloneTemplateIntoTree
`);
import {invokedIntent} from './native-handler-inventory.mjs';
export function reviewedHandler(file,row) {
  if(file==='server/routes/quickbooksRecord.routes.ts'){
    const target={'/api/invoices/:id/retry-qb-sync':'invoice_retry','/api/invoices/:id/qb/queue':'invoice_queue','/api/invoices/:id/qb/sync':'invoice_sync','/api/payments/:id/qb/sync':'payment_sync'}[row.path];
    if(row.method!=='POST'||!target||!row.handlerEvidence.literalCalls.includes('handle:'+target)||!row.guards.includes('isAuthenticated')||!row.guards.includes('tenantContext'))return {ambiguous:[]};
  }
  if(file.endsWith('/platform.ts') && !row.guards.some(g=>g==='requirePlatformAdminOr404'||g==='requirePlatformOperatorOr404'))return {ambiguous:[]};
  if(file.endsWith('/portal.routes.ts') && !((row.method==='GET' && row.guards.includes('denyStaffPreviewMutations'))||row.guards.includes('authorizeStaffPreviewPayment')||row.guards.includes('...portalPricingPreviewMiddlewares')))return {ambiguous:[]};
  if(row.guards.includes('bridgeAuth')) return {ambiguous:[]};
  const evidence=new Set([...row.handlerEvidence.calls,...(row.handlerEvidence.literalCalls ?? []),row.method]);
  const candidates=(rules.get(file) ?? []).filter(r=>r.terms.every(t=>t.startsWith('!')?!evidence.has(t.slice(1)):evidence.has(t)));
  const matches=[...new Map(candidates.map(r=>[r.id,r])).values()];
  if(matches.length!==1) {const definition=!matches.length&&invokedIntent(file,row);return definition?{definition}:{ambiguous:matches.map(m=>m.id)};}
  const {id:semanticId,terms}=matches[0], split=semanticId.lastIndexOf('.');
  return {definition:{id:semanticId.slice(0,split),variant:semanticId.slice(split+1),witness:terms}};
}
