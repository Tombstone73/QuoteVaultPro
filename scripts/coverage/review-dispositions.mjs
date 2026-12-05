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
