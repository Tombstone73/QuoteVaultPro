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
accounting.quickbooks.trigger_job syncWorker.triggerJobProcessing
accounting.quickbooks.worker_status syncWorker.getWorkerStatus
accounting.quickbooks.authorize quickbooksService.getAuthorizationUrlForOrganization
accounting.quickbooks.disconnect quickbooksService.disconnectConnectionForOrganization
accounting.quickbooks.pull quickbooksService.queueSyncJobsForOrganization:pull
accounting.quickbooks.push quickbooksService.queueSyncJobsForOrganization:push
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
reports.dashboard.summary getDashboardSummary
reports.dashboard.work_value getWorkValuePage
reports.dashboard.low_inventory getLowInventoryDashboardItems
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
reports.operations.summary computeOperationalSummary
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
artwork.quote_line.attach assetRepository.createAsset storageApplicationService.finalizeUpload
artwork.quote_line.regenerate_images generateImageDerivatives !assetRepository.createAsset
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
quotes.list_note.save insert:quoteListNotes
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
support.bugs.create insert:bugReports insert:auditLogs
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
support.bugs.upload_screenshot storeScreenshot BusBoy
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
crm.portal_onboarding.companies operations.read:portal.companies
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
export function reviewedHandler(file,row) {
  if(row.guards.includes('bridgeAuth')) return {ambiguous:[]};
  const evidence=new Set([...row.handlerEvidence.calls,...(row.handlerEvidence.literalCalls ?? []),row.method]);
  const matches=(rules.get(file) ?? []).filter(r=>r.terms.every(t=>t.startsWith('!')?!evidence.has(t.slice(1)):evidence.has(t)));
  if(matches.length!==1) return {ambiguous:matches.map(m=>m.id)};
  const {id:semanticId,terms}=matches[0], split=semanticId.lastIndexOf('.');
  return {definition:{id:semanticId.slice(0,split),variant:semanticId.slice(split+1),witness:terms}};
}
