// Witnesses below name actual native handler call expressions, not registered transports.
// Each method and role qualifier is mandatory. These rows never grant parity credit.
const families=new Map();
function register(file,lines){families.set('server/routes/'+file+'.routes.ts',lines.trim().split('\n').map(line=>{const [verb,selector,intent,...also]=line.trim().split(/\s+/);return {verb,selector,intent:intent==='='?selector.slice(selector.indexOf(':')+1):intent,also};}));}
register('printerProfiles',`
GET operations.read:printing.ticket.destinations = assertDirectPrintStaff
POST operations.execute:printing.ticket.queue = assertDirectPrintStaff printRequestKey
GET operations.read:printing.item_tag.destinations = assertDirectPrintStaff
POST operations.execute:printing.item_tag.queue = assertDirectPrintStaff printRequestKey
GET operations.read:printing.jobs.selected_status =
GET operations.read:printing.jobs.history = @isAdminOrOwner
GET operations.read:printing.shipping.destinations =
POST operations.execute:printing.shipping.document = printRequestKey
POST operations.execute:printing.shipping.ups_label = printRequestKey
GET operations.read:printing.profiles.list =
GET operations.read:printing.traveler.destinations =
GET operations.read:printing.traveler.preferences =
PUT operations.execute:printing.traveler.save_preferences =
POST operations.execute:printing.traveler.direct_job = printRequestKey
POST operations.execute:printing.traveler.pickup_job = printRequestKey
POST operations.execute:printing.profiles.create = @isAdminOrOwner
PATCH operations.execute:printing.profiles.edit = @isAdminOrOwner
POST operations.execute:printing.profiles.test_job = @isAdminOrOwner printRequestKey
GET operations.read:printing.profiles.test_status = @isAdminOrOwner
DELETE operations.execute:printing.profiles.delete = @isAdminOrOwner
POST operations.execute:printing.profiles.mark_used =
`);
register('productionJobs',`
GET operations.read(history.id) production.jobs.completed_history
GET operations.read:production.jobs.location =
GET operations.read:production.jobs.detail production.jobs.workspace_detail
POST executeJob:production.jobs.route =
PATCH executeJob:production.jobs.assign_printer =
POST executeJob:production.correction.return_prepress =
POST executeJob:production.correction.return =
POST executeJob:production.jobs.bulk_start =
PATCH executeJob:production.jobs.bulk_status =
PATCH executeJob:production.jobs.bulk_assign_printer =
GET operations.read:production.ink.options =
POST executeJob:production.ink.issue =
POST executeJob:production.jobs.recover_legacy =
POST executeJob:production.jobs.reprint =
POST executeJob:production.jobs.record_print_event =
POST executeJob:production.reprints.line =
PUT executeJob:production.jobs.record_media =
POST executeJob:production.jobs.add_shop_note =
PATCH executeJob:production.jobs.set_status =
`);
register('localBridge',`
GET read(bridge.pairing) printing.agents.pairing_instructions
GET read(bridge.listAgents) printing.agents.list
GET read(bridge.previewReplacement) printing.agents.replacement_preview
POST execute(bridge.reassign) printing.agents.reassign_profiles
POST execute(bridge.revoke) printing.agents.revoke
GET read(bridge.copyJobs) storage.bridge.copy_jobs
GET read(bridge.readDestination) storage.destinations.inspect
POST execute(bridge.saveDestination) storage.destinations.upsert
DELETE execute(bridge.disableDestination) storage.destinations.disable
GET download(bridge.legacyPackage) printing.agents.legacy_package
GET download(bridge.travelerPackage) printing.agents.traveler_package
`);
register('quickbooks',`
GET operations.read:quickbooks.submission_result accounting.quickbooks.submission_status
POST executeNativeQuickBooks:disconnect accounting.quickbooks.disconnect
POST operations.execute:quickbooks.queue_pull accounting.quickbooks.pull
POST operations.execute:quickbooks.queue_push accounting.quickbooks.push
GET quickbooks.preview_invoices accounting.quickbooks.preview_invoice_import
POST quickbooks.import_invoices accounting.quickbooks.import_invoices
POST quickbooks.inspect_import accounting.quickbooks.import_inspection
GET quickbooks.preview_customers accounting.quickbooks.preview_customer_import
GET quickbooks.debug_invoice accounting.quickbooks.inspect_invoice
GET quickbooks.debug_customer_search accounting.quickbooks.inspect_customer_search
GET quickbooks.debug_customer accounting.quickbooks.inspect_customer
`);
register('products',`
POST nativeProducts.execute:products.stage_csv catalog.exchange.stage_csv
GET nativeProducts.read:products.list_catalog catalog.products.list
GET nativeProducts.read:products.preview_storefront_enablement catalog.storefront.preview_enable
GET nativeProducts.read:pricing.preview_variables pricing.reference.variables
GET nativeProducts.read:pricing.preview_reference pricing.reference.formula_language
POST nativeProducts.read(productSandboxPreview.id) pricing.preview.calculate
POST nativeProducts.execute(descriptionOperation) catalog.products.generate_description
GET nativeProducts.read(productSummary.id) catalog.products.detail
GET nativeProducts.read:products.design_config catalog.design.read
PUT writeProduct:products.save_design_config catalog.design.update
DELETE writeProduct:products.delete catalog.products.delete
`);
register('productionConfig',`
GET operations.read:production.config.read production.configuration.inspect
POST operations.execute:production.configuration.repair =
GET operations.read:production.steps.list =
POST operations.execute:production.steps.create =
PATCH operations.execute:production.steps.edit =
GET operations.read:production.line_rules.list production.line_rules.read
PUT operations.execute:production.line_rules.edit =
POST operations.execute:production.intake.from_line =
POST operations.read:production.intake.preview =
POST writeReviewedIntake(reviewed) production.intake.apply_review
POST writeOrderSchedule(traceId) production.intake.schedule
`);
register('billingOwnership',`
POST operations.read(requirement.id) orders.customer_transfer.requirement
POST operations.read(previewTransfer.id) orders.customer_transfer.preview
POST operations.execute(applyTransfer.id) orders.customer_transfer.transfer
GET operations.read(orderReview.id) billing.ownership.inspect_order
`);
register('orderLineItemFiles',`
POST registry.execute(repair.id) artwork.order_line.repair_relationships
POST registry.execute(createSet.id) artwork.sets.create
PATCH registry.execute(updateSet.id) artwork.sets.quantity
`);
register('staffPortalPreview',`
POST lifecycle:start portal.preview.start requireInternalPreviewActor
GET lifecycle:inspect portal.preview.inspect requireInternalPreviewActor requirePreviewSessionOwner
POST lifecycle:end portal.preview.end requireInternalPreviewActor requirePreviewSessionOwner
`);
register('paymentProvider',`
GET operations.read(currencyEvidenceRead) payments.eps_merchant.inspect_currency
POST stageMerchantEvidence(req.body) payments.eps_merchant.stage_currency_evidence
POST operations.execute(currencyEvidenceApply) payments.eps_merchant.apply_currency_evidence
POST readEps:payments.prepareHostedEps payments.hosted.prepare
POST applyEps:payments.startHostedEps payments.hosted.request_session
POST readEps:payments.hostedEpsStatus payments.hosted.request_status
POST readEps:payments.hostedAttestations payments.hosted.attestations
POST applyEps:payments.applyHostedAttestation payments.hosted.apply_attestation
POST stageHostedAttestation(body) payments.hosted.stage_attestation
POST operations.bindAttendedPost(epsBrowserStart) payments.hosted.browser_start
POST operations.bindAttendedPost(epsBrowserResult) payments.hosted.browser_record_result
`);
register('groupedStripePayments',`
POST ops.bindAttendedPost(groupedBrowserStart) payments.grouped_stripe.initiate
POST ops.bindAttendedPost(groupedBrowserValidate) payments.grouped_stripe.validate
POST ops.bindAttendedPost(groupedBrowserConfirm) payments.grouped_stripe.confirm
POST ops.bindAttendedPost(groupedBrowserStatus) payments.grouped_stripe.status
POST ops.bindAttendedPost(selectionRecoveryBrowser) payments.grouped_stripe.recover_selection
`);
register('fulfillment',`
GET invoke(evidence.connect) shipping.ups.connect_handoff
GET invoke(ups.handoff) shipping.ups.workspace_handoff
GET invoke(ups.savedRates) shipping.ups.saved_rates
GET invoke(ups.submissionStatus) shipping.ups.submission_status
`);
register('organization',`
GET readCurrentOrg(req.organizationId) organization.settings.current
GET preferences.read.id organization.preferences.read
GET readListSettings.id organization.list_settings.read
PUT saveListSettings.id organization.list_settings.save
POST attendedLifecycle(resetTransactional.id) organization.reset.review_transactional
POST attendedLifecycle(resetQuickBooks.id) organization.reset.review_import
DELETE attendedLifecycle(requestDeletion.id) organization.lifecycle.review_deletion
`);
register('stripe',`
POST operations.execute(stripeConnect.id) payments.stripe.start_onboarding
POST operations.execute(disconnect.id) payments.stripe.disconnect
`);
register('pricing',`
POST submit:pricing.create_formula pricing.formula.create
PATCH submit:pricing.edit_formula pricing.formula.edit
POST submit:pricing.create_template pricing.template.create
PATCH submit:pricing.edit_template pricing.template.edit
`);
register('aiReports',`POST operations.read(history.id) reports.customers.history`);
register('customerPortalAccess',`GET operations.read:portal.exportOnboarding crm.portal_onboarding.export`);
register('developerPortalImpersonation',`GET ops.read:platform.portal_diagnostics.access platform.portal_diagnostics.access`);
register('orders',`POST staffOps.read(investigateOrderEntry.id) orders.entry.check_fields
GET staffOps.read(previousOrderEntry.id) orders.entry.load_previous`);
register('quotes',`POST operations.read(calculatedProductPrice.id) quotes.pricing.calculate`);
register('catalogMigrationLab',`POST read(catalogAnalyze.id) catalog.migration.analyze`);
register('bulkFulfillment',`GET registry.read(permissions.id) fulfillment.bulk.permissions`);
register('companySettings',`POST registry.execute(companyOperations.replaceLogo.id) organization.company.replace_logo`);
register('aiFoundation',`PATCH registry.execute(editAiSettings.id) organization.ai.configure`);

register('proofing',`
POST operations.read(combinedReview.id) proofing.combined.review_sources
POST stageCombinedTx proofing.combined.stage_render combinedReview.input.safeParse
POST createCombinedTx proofing.combined.publish_draft combinedInput.safeParse
POST stageSingleDraft proofing.version.stage_single_render renderInput.safeParse
POST sendNewProofTx proofing.version.create_and_send deliverQueuedStaffProof
POST cancelStaffProof proofing.version.cancel
POST earlyReleaseTx proofing.production.release_early earlyReleaseBody.safeParse
POST manualApprovalTx proofing.approval.manual_override manualApprovalBody.safeParse @isAdmin
POST bulkManualApprovalTx proofing.approval.bulk_override bulkManualApprovalBody.safeParse @isAdmin
POST markNotRequiredTx proofing.approval.not_required markNotRequiredBody.safeParse @isAdmin
`);
register('prepress',`
GET readQueue(parsed.data) prepress.workspace.queue
GET plannedMaterials(req.params.lineItemId) prepress.materials.planned
GET effectiveMaterials(req.params.lineItemId) prepress.materials.effective
GET materialAvailability(req.params.lineItemId) prepress.materials.availability
GET history.id prepress.workspace.history
GET specSheet(req.params.lineItemId) prepress.workspace.spec_sheet
POST sendBack.execute prepress.workflow.return_to_prepress correctionInput.safeParse
`);
register('prepressFiles',`
POST stageProductionCopy prepress.files.stage_production_copy artInput.safeParse
POST normalizeFinalProductionArtworkAllocations prepress.files.normalize_allocations
POST retireFinal prepress.files.remove
GET thumbnailProjection prepress.files.thumbnail
POST repairFile prepress.files.queue_preview
`);
register('attachments',`
GET assetTicket storage.objects.download
GET quoteOriginalAccess(attachment) artwork.quote_attachments.download_proxy
GET quoteArchiveManifest(quoteId) artwork.archives.quote sendScopedFileArchive
GET decodeSelection artwork.archives.download_selection sendScopedFileArchive validTransferDigest(revision)
POST sendScopedFileArchive artwork.archives.selection
POST recordNativeQuoteLink(req.body) artwork.quote_files.add generateImageDerivatives
POST recordNativeQuoteLink(req.body) artwork.quote_attachments.add inserted.push update:quoteAttachments
POST legacyObjectSelection storage.objects.set_acl @platformIsAdmin
`);
register('artworkAccess',`
POST recover artwork.file.recover_derivative middleware.assertInternalUser
GET registry.read:artwork.selectContent artwork.file.select_content middleware.assertInternalUser
`);
register('catalogSettings',`
POST variableForm:create organization.variables.create
PATCH variableForm:edit organization.variables.edit
DELETE variableForm:delete organization.variables.delete
`);
function extend(file,lines){const key='server/routes/'+file+'.routes.ts',before=families.get(key);register(file,lines);families.set(key,[...before,...families.get(key)]);}
extend('quickbooks',`GET listJobs accounting.quickbooks.list_jobs @isAdminOrOwner
GET jobDetail accounting.quickbooks.inspect_job @isAdminOrOwner`);
extend('organization',`GET organizationOps.read(preferenceOps.read.id) organization.preferences.read
PUT organizationOps.execute(preferenceOps.update.id) organization.preferences.update
GET organizationOps.read(readListSettings.id) organization.list_settings.read
PUT organizationOps.execute(saveListSettings.id) organization.list_settings.save`);
extend('groupedStripePayments',`POST callback:ops.read(prepareGroupedCard.id) payments.grouped_review.prepare
POST callback:ops.read(groupedCardStatus.id) payments.grouped_review.batch_status
POST callback:ops.read(groupedRequestStatus.id) payments.grouped_review.request_status
POST callback:reviewed(startGroupedCard) payments.grouped_review.preview_start
POST callback:reviewed(reconcileGroupedCard) payments.grouped_review.preview_reconcile
POST callback:reviewed(releaseGroupedCard) payments.grouped_review.preview_release
POST callback:ops.read(selectionRecoveryStatus.id) payments.grouped_review.recovery_status`);
// Additional factory cases require BOTH the handler body and the literal argument
// at its source binding. Selector-to-ID table alone cannot classify a route.
export function factoryIntent(file,row,load){
  const has=t=>row.handlerEvidence.calls.includes(t),guard=t=>row.guards.includes(t),bare=f=>load(f).replace(/\s+/g,'');
  if(!guard('isAuthenticated')||!guard('tenantContext'))return;
  const found=(id,witness)=>{const p=id.lastIndexOf('.');return {id:id.slice(0,p),variant:id.slice(p+1),witness:[row.method,...witness,...row.guards.map(g=>'@'+g)]};};
  if(file==='server/routes/mvpInvoicing.routes.ts'&&row.method==='POST'&&has('operations.preview')&&has('operations.read')&&has('suffix.endsWith')&&has('staffActorFromRequest')){
    const base='/api/invoices/:id/payments/stripe/',suffix=row.path.slice(base.length);
    const selectors={prepare:['prepareInvoiceCard','prepare'],status:['invoiceCardStatus','status'],'start-reviewed':['startInvoiceCard','preview_start'],'reconcile-reviewed':['reconcileInvoiceCard','preview_reconcile']};
    const spec=Object.hasOwn(selectors,suffix)&&selectors[suffix];if(!row.path.startsWith(base)||!spec)return;
    const body=bare(file),map=bare('server/operations/singleCardCheckout.ts'),key=suffix.includes('-')?`'${suffix}'`:suffix;
    if(body.includes('for(const[suffix,op]ofObject.entries(singlePaths))app.post(`/api/invoices/:id/payments/stripe/${suffix}`')&&body.includes("suffix.endsWith('-reviewed')?awaitoperations.preview(op,a,input):awaitoperations.read(op,a,input)")&&body.includes('input={...req.body,invoiceId:req.params.id}')&&map.includes(`${key}:'payments.${spec[0]}'`))return found('payments.invoice_card_review.'+spec[1],['Object.entries(singlePaths)',`${key}:payments.${spec[0]}`,suffix.endsWith('-reviewed')?'operations.preview':'operations.read','invoiceId from URL']);
  }
  if(file==='server/routes/fulfillment.routes.ts'&&row.method==='POST'&&has('form.capture')&&has('staffActorFromRequest')){
    const specs=[['ups-payer','savePayer','parseUpsPayerInput','payer',false],['map-packages','mapPackages','assignments.parse','package_mapping',false],['retire-sample','retireSample','retire.parse','sample_retirement',true],['external-cancellation','reportExternalCancellation','cancel.parse','external_cancellation',true],['carrier-adjustments','recordCarrierAdjustment','adjustment.parse','carrier_adjustment',true]];
    const form=bare('server/operations/upsEvidence.ts'),handler=bare(file);
    for(const [suffix,op,parse,intent,admin] of specs){const lines=form.split(/(?=\w+:captured\()/);const part=lines.find(l=>l.includes(`captured('ups.${op}',`));if(!part?.includes(`/${suffix}`)||!part.includes(parse)||!part.includes(`,${admin},`)||guard('requireOrgOwnerAdmin')!==admin)continue;
      if(row.path.endsWith(`/${suffix}/capture`)&&handler.includes("form.capture(staffActorFromRequest(req),req.params.shipmentId,req.params.purchaseId??'',req.body)")&&form.includes('drafts.capture(a,{shipmentId,purchaseId,body:parse(body)})'))return found('shipping.capture.'+intent,[`form capture: ups.${op}`,parse,'actor-bound drafts.capture; not apply']);}
  }
  if(file==='server/routes/aiFoundation.routes.ts'&&row.method==='GET'&&has('registry.read')&&has('staffActorFromRequest')){
    const admin=guard('requireOrgOwnerAdmin'),member=admin?'aiSettings':'aiCapabilities';if(row.path===(admin?'/api/ai/settings':'/api/ai/capabilities')&&bare(file).includes('[[aiCapabilities,[]],[aiSettings,[requireOrgOwnerAdmin]]]')&&bare(file).includes('registry.read(operation.id,staffActorFromRequest(req),{})'))return found(admin?'organization.ai.settings':'organization.ai.capabilities',[member,'operation.id','empty input','role-specific tuple']);
  }
}
export function invokedIntent(file,row){
  const h=row.handlerEvidence,terms=new Set([...(h.literalCalls??[]),...h.calls,h.reference,...row.guards.map(g=>'@'+g)]);
  for(const edge of row.wrapperFlow?.edges??[])if(edge.actor==='server/operations#staffActorFromRequest($request)'&&/^"[a-zA-Z_\d.]+"$/.test(edge.id))terms.add(JSON.parse(edge.id));
  const policies=row.guards.join(' ');
  const custom=(test,id,witness)=>{if(test){const i=id.lastIndexOf('.');return {id:id.slice(0,i),variant:id.slice(i+1),witness:[row.method,...witness,...row.guards.map(g=>'@'+g)]};}};
  if(file==='server/routes/localBridge.routes.ts'&&row.method==='POST'&&['deps.isAuthenticated','deps.requireOrgOwnerAdmin'].every(g=>row.guards.includes(g))){
    const register='ops.execute(bridge.registerAgent.id)',activate='ops.execute(bridge.activateAgent.id)';
    if(row.guards.includes('deps.tenantContext')&&terms.has(activate))return terms.has(register)?custom(true,'printing.agents.register_and_pair',[register,activate]):custom(true,'printing.agents.issue_credential',[activate]);
    if(row.guards.includes('existingTenantContext')&&terms.has('bridge.receiveBrowserCredential'))return custom(true,'printing.agents.receive_credential',['bridge.receiveBrowserCredential']);
    if(row.guards.includes('existingTenantContext')&&terms.has('capture(req)'))return custom(true,'storage.destinations.capture',['capture(req)']);
  }
  if(file==='server/routes/chatGptConnection.routes.ts'&&['member','ownerAdmin'].every(g=>row.guards.includes(g))){for(const [method,term,id,tenant] of [['GET','readStatus(req)','organization.connection.inspect','tenantContext'],['POST','revokeHandler(true)','organization.connection.stage_revocation','existingTenantContext'],['POST','revokeHandler(false)','organization.connection.revoke','tenantContext']])if(row.method===method&&terms.has(term)&&row.guards.includes(tenant))return custom(true,id,[term,'member and ownerAdmin session checks']);}
  if(file==='server/routes/aiFoundation.routes.ts'&&row.method==='POST'&&['isAuthenticated','existingTenantContext','requireOrgOwnerAdmin'].every(g=>row.guards.includes(g))&&terms.has('captureAiSettings(req.body)')&&terms.has('staffActorFromRequest'))return custom(true,'organization.ai.capture_settings',['captureAiSettings(req.body)','staffActorFromRequest']);
  if(file==='server/routes/me.ts'&&row.method==='GET'&&terms.has('readMyOrgSelection(userId)')&&terms.has('req.isAuthenticated'))return custom(true,'organization.memberships.my_orgs',['readMyOrgSelection(userId)','req.isAuthenticated']);
  if(file==='server/operations/orderDocuments.ts'&&row.method==='GET'&&row.guards.includes('auth')&&row.guards.includes('tenant')&&terms.has('deliver:packing'))return custom(true,'orders.packing_slip.download',['deliver:packing']);
  if(file==='server/services/fulfillment/orderStaffActions.ts'&&row.method==='PATCH'&&terms.has('managers.available')&&terms.has('registry.execute(manualStatus.id)')&&row.guards.includes('tenantContext'))return custom(true,'fulfillment.manual_status.change_nonterminal',['managers.available','registry.execute(manualStatus.id)']);
  if(!/isAuthenticated/.test(policies)||!/tenantContext/.test(policies)||row.guards.includes('bridgeAuth'))return;
  if(file==='server/operations/paymentReadiness.ts')for(const [id,family] of [['payments.stripe.connection_status','payments.stripe_readiness'],['payments.provider.settings','payments.routing_readiness']]){
    const method=row.method==='POST'?'ops.execute(checkId)':'ops.read(options.id)';if(terms.has('options.id='+id)&&terms.has(method))return custom(true,family+(row.method==='POST'?'.request_check':'.inspect'),[method,'options.id='+id]);}
  if(file==='server/routes/localBridge.routes.ts'&&row.method==='POST'&&terms.has('execute(bridge.saveDestination)'))return custom(true,'storage.destinations.upsert',['execute(bridge.saveDestination)']);
  if(file==='server/routes/prepress.routes.ts'&&row.method==='GET'&&row.wrapperFlow?.edges?.some(e=>e.id.includes('id:"prepress.history"')&&e.method==='read'))return custom(true,'prepress.workspace.history',['bound history read']);
  const candidates=families.get(file)?.filter(r=>row.method===r.verb&&[r.selector,...r.also].every(s=>terms.has(s)))??[];
  if(candidates.length!==1)return;const r=candidates[0],cut=r.intent.lastIndexOf('.');
  return {id:r.intent.slice(0,cut),variant:r.intent.slice(cut+1),witness:[r.verb,r.selector,...r.also,...row.guards.map(g=>'@'+g)]};
}
