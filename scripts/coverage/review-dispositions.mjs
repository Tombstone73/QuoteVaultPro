// These are row classifications, not semantic IDs. In particular two adapters
// calling the same service might still differ in target, inputs or response.
const reviews = [
  ['attachments.routes','deleteQuoteAttachmentWithCleanup','customer-scoped quote attachment deletion; compare attachment and legacy-file identities'],
  ['printerProfiles.routes','listDirectPrintJobDiagnostics','direct-print diagnostics; compare queue filters and response shape'],
  ['orders.routes','updateOrderFulfillmentStatus','duplicate mount of legacy order fulfillment status; confirm shadowing and authority'],
  ['fulfillment.routes','updateOrderFulfillmentStatus','duplicate mount of legacy order fulfillment status; confirm shadowing and authority'],
  ['mvpInvoicing.routes','postManual','manual payment posting using canonical method resolution; inspect invoice selection and legacy adapter equivalence'],
  ['products.routes','getPbv2PricingVariableDefinitions','pricing variable dictionary or extended pricing reference; compare response shape'],
  ['products.routes','storage.duplicateProduct','product duplication adapters; inspect source-ID resolution and copy policy'],
  ['products.routes','canonicalProductConfigurationOperations.execute','multi-intent product PATCH; resolve request-specific metadata, pricing, lifecycle and material branches'],
  ['quotes.routes','cloneQuoteToDraft','quote copy or revision; inspect source status, audit and revision linkage'],
  ['quoteLineItemFiles.routes','resolveOriginalFileAccess','quote/line-scoped original file delivery; compare redirect, proxy and line-only membership policy'],
  ['prepress.routes','buildPrepressMaterialsEffectivePayload','prepress materials projection; distinguish planned/effective fields before normalizing'],
  ['prepress.routes','updatePrepressProductionDestination','shared prepress destination writer; compare legacy print-type input'],
  ['customerRelations.routes','canonicalCustomerContactOperations.createContact','basic native or expanded administrative contact creation; branch depends on body and role'],
  ['customerRelations.routes','operations.execute(createContact.id)','contact creation across customer-scoped and directory adapters; verify target and role branches'],
  ['customerPortalAccess.routes','execute:portal.enable_companies','onboarding action dispatcher; distinguish enable, suspend and mail branches by validated body'],
  ['customerStatements.routes','load','current receivables statement or email draft from scoped statement loader; separate projection from delivery'],
];
export function reviewedDisposition(file,r) {
  const {calls,reference,literalCalls:lits}=r.handlerEvidence;
  const has=k=>calls.includes(k)||lits.includes(k)||reference===k;
  const pending=why=>'classified, semantic equivalence pending: '+why;
  if(file.endsWith('/bugReports.ts') && r.method==='GET' && r.path==='/api/bug-reports/screenshot/file/:bugReportId/:filename' && ['isAuthenticated','tenantContext','requireOrgAdmin'].every(g=>r.guards.includes(g)) && ['scopedLocalScreenshot','imageExtension','fs.readFile'].every(has) && !calls.some(k=>/^(?:db\.|operations\.)/.test(k)))return 'authenticated organization-scoped legacy screenshot byte delivery';
  if(file.endsWith('/inkMaster.routes.ts')&&r.method==='POST'&&has('effect:apply')&&has('registry.execute'))return pending('calculator create command; captured service callback target is not yet verified end to end');
  if(file.endsWith('/staffPortalPreview.routes.ts')&&has('bindPreviewReads')&&has('staffActorFromRequest'))return pending('session-bound preview handoff read. No start/end/payment effect demonstrated');
  if(file.endsWith('/attachments.routes.ts')&&has('allocateQuoteArtwork'))return pending('validated line attachment allocation; direct helper path, not registry execution');
  if(file.endsWith('/attachments.routes.ts')&&has('applyQuoteVisibility'))return pending('staff-only visibility edit through direct helper; confirm matching registry actor and response');
  if(file.endsWith('/products.routes.ts')&&has('writeProduct:products.patch'))return pending('generic product form PATCH; enumerate combinations of allowed metadata, lifecycle, pricing and material changes');
  if(file.endsWith('/products.routes.ts')&&has('nativeProducts.execute:products.import_csv'))return pending('staged CSV apply; distinguish artifact stage, validation and commit');
  if(file.endsWith('/quotes.routes.ts')&&has('lifecycleRoute(duplicate)'))return pending('quote duplication via copyQuoteOperation(false); source and artwork mode still require individual selector witnesses');
  if(file.endsWith('/bulkFileRenamer.routes.ts')&&reference==='servePlan(true)')return pending('approved plan token issuance after conflict checks; preview alone cannot authorize rename');
  if(file.endsWith('/bulkFileRenamer.routes.ts')&&reference==='servePlan(false)')return pending('preview only, collision checks return 422; no authorization token');
  if(file.endsWith('/orderStatusPillCatalog.routes.ts')&&has('effect:listStatusPills'))return pending(r.guards.includes('isAdminOrOwner')?'settings catalog with org admin gate, includes inactive pills':'state-filtered active catalog; confirm identical projected output for alias');
  if(file.endsWith('/design.routes.ts')&&has('effect:executeExplicitLineItemWorkflowAction'))return pending('design transition with runtime from-state preconditions; verify transition-specific target before proxy credit');
  if(file.endsWith('/design.routes.ts')&&has('effect:insertDesignAuditLog'))return pending('design session/note/time write; source audit emission visible, action-specific effect not yet verified');
  if(file.endsWith('/prepress.routes.ts') && has('finalized=false') && has('from:orderLineItems') && !lits.some(k=>/^(insert|update|delete):/.test(k)))return 'compatibility acknowledgement after scoped line lookup; no artwork finalized';
  for(const [owner,witness,reason] of reviews) if(file.endsWith('/'+owner+'.ts') && has(witness))return 'classified, semantic equivalence pending: '+reason;
  if(file.endsWith('/productionJobs.routes.ts') && !calls.length && has('assertInternalUser(req)') && (has('res.status:410')||has('res.status:409')))return 'guarded deprecated production write; authorized request still refused';
  if(file.endsWith('/organization.routes.ts')&&has('actionType=org.disable.requested')&&has('res.status:501'))return 'disable-request audit only; organization disable not implemented';
  if(file.endsWith('/localAuth.ts') && (has('provider=standard')||has('res.redirect:/api/auto-login')))return 'local authentication configuration or sign-in redirect';
  if(file.endsWith('/attachments.routes.ts')&&r.path==='/objects/health' && has('req.get:host') && calls.every(f=>f==='req.get'))return 'host and timestamp object-serving probe';
  if(file.endsWith('/portal.routes.ts')&&has('getPortalCustomerQuoteDebug') && r.guards.includes('requireNonProductionStaff'))return 'conditional non-production tenant staff diagnostic';
  if(file.endsWith('/system.routes.ts') && has('getAppEnv') && has('getCookieDomain'))return 'application environment health probe';
  return null;
}
