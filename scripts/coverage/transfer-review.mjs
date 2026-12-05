import {createHash} from 'node:crypto';
import ts from 'typescript';

const importPage='client/src/pages/settings/integrations.tsx';
// Follow the rendered import controls, not an occurrence of a URL elsewhere on the page.
function importCaller(text) {
  const sf=ts.createSourceFile(importPage,text,ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
  const components=sf.statements.filter(s=>ts.isFunctionDeclaration(s)&&s.name?.text==='SettingsIntegrations');
  if(sf.parseDiagnostics.length || components.length!==1) throw Error('Ambiguous integrations source');
  const statements=components[0].body.statements;
  const bindings=new Set(['handleImportFile','validateImportMutation','applyImportMutation','importCsvText','importFilename','lastImportJobId','importResource','importApplyMode']);
  const declarations=statements.filter(s=>ts.isVariableStatement(s)&&s.declarationList.declarations.some(d=>{
    const name=ts.isArrayBindingPattern(d.name)?d.name.elements[0]?.name:d.name;
    return name && ts.isIdentifier(name) && bindings.has(name.text);
  }));
  const controls=[];
  const usesBinding=node=>(ts.isIdentifier(node)&&bindings.has(node.text))||!!ts.forEachChild(node,usesBinding);
  function visit(n) {
    if(ts.isParenthesizedExpression(n)) return visit(n.expression);
    if(!ts.isJsxElement(n)&&!ts.isJsxSelfClosingElement(n)) return;
    const tag=ts.isJsxElement(n)?n.openingElement:n;
    if(usesBinding(tag.attributes)) controls.push(tag.getText(sf));
    if(ts.isJsxElement(n)) n.children.forEach(visit);
  }
  const returns=statements.filter(ts.isReturnStatement);
  if(returns.length!==1) throw Error('Ambiguous integrations render');
  visit(returns[0].expression);
  return [...declarations.map(d=>d.getText(sf)),...controls];
}

// Independent source review, not dispatch proof. Pin entire files rather than matching
// a positive callee which would survive the addition of an unrelated business write.
export const groups = [];
function group(route, files, digest, rows, disposition='source-pinned attended transfer') {
  groups.push({files:[`server/routes/${route}.routes.ts`, ...files], digest, rows,disposition});
}
group('portal',['server/services/portal.service.ts','server/services/portalPaymentAvailability.ts','server/services/portalAuthorization.ts','server/middleware/authorizeStaffPreviewPayment.ts','server/routes/developerPortalImpersonation.routes.ts','server/routes.ts','server/tenantContext.ts'],'ef465a94967ebfa44d888eaedd193045a3b7973dd9d3a1c6f709dc27473df788',[
  ['GET /api/portal/invoices/:id/payments/stripe/runtime-config','assertCustomerCheckoutAccess rejects staff preview; requirePortalAction separately rejects developer impersonation before any provider readiness read.'],
  ['POST /api/portal/invoices/:id/payments/stripe/create-intent','assertCustomerCheckoutAccess rejects staff preview before single-invoice checkout initiation.'],
  ['POST /api/portal/payments/stripe/create-intent','Same explicit service-boundary denial before grouped initiation; does not apply to validation, release or reconciliation.'],
],'source-pinned customer checkout; staff preview denied');
const attachmentGuards=['server/tenantContext.ts','server/localAuth.ts','server/replitAuth.ts','server/routes.ts'];
group('mvpInvoicing',['server/routes.ts','server/tenantContext.ts','server/localAuth.ts','server/replitAuth.ts','server/operations/stripeCheckoutConfiguration.ts','server/services/stripePaymentDiagnostics.ts','shared/stripePaymentDiagnostics.ts','client/src/lib/stripePaymentDiagnostics.ts','client/src/components/payments/StripePayDialog.tsx'],'5ac1ce848e4baa07b3e652e7ed15f5e3b2159d7b22ae77e944978975296cb917',[
  ['POST /api/invoices/:id/payments/stripe/diagnostics','Existing staff membership and owner/admin guard; scope selects only the tenant invoice ID. Rate-limited schema-validated browser events go to application logs. No readiness query, account lookup, claim renewal or payment action.'],
],'source-pinned staff checkout telemetry');
group('portal',['server/routes/developerPortalImpersonation.routes.ts','server/tenantContext.ts','server/middleware/authorizeStaffPreviewPayment.ts','server/services/portalAuthorization.ts','server/services/staffPortalPreviewService.ts','server/services/portal.service.ts','server/services/stripePaymentDiagnostics.ts','shared/stripePaymentDiagnostics.ts','client/src/lib/stripePaymentDiagnostics.ts','client/src/components/payments/StripePayDialog.tsx'],'5aab44e0db4ff9cdef13a76c37905a9e5f9864b15f0ffbedbd53f447bd6b823a',[
  ['POST /api/portal/invoices/:id/payments/stripe/diagnostics','Attended checkout emits bounded element/viewport events without awaiting or retrying. After payment and invoice visibility guards, stripeDiagnosticHandler writes application logs and returns 204. Not provider readiness, claim renewal, or a staff diagnostic query.'],
]);
group('attachments',[...attachmentGuards,'server/services/chunkedUploads.ts','server/utils/fileStorage.ts','shared/quoteWorkflow.ts','server/storage/orders.repo.ts','client/src/lib/uploads/chunkedAttachmentUpload.ts','client/src/components/OrderArtworkPanel.tsx'],'1e9487cee142efd7f41ea8668228c5c796659d4ba02239b2a1b469210a53e733',[
  ['PUT /api/uploads/:uploadId/chunks/:chunkIndex','Authenticated existing membership; loadOwnedUpload verifies actor and organization. Only a bounded part and session progress are written.'],
  ['POST /api/uploads/:uploadId/finalize','Existing membership; parent ownership, quote editability and owned-session target are rechecked. Assembly, checksum and cleanup do not link an attachment; the uploader posts fileId to linkUrl separately.'],
]);
group('attachments',[...attachmentGuards,'server/services/customerPortalAccessService.ts','server/services/portalStorefront.service.ts','server/utils/orgKeys.ts','server/objectAcl.ts','server/objectStorage.ts','server/supabaseStorage.ts','server/lib/supabaseObjectHelpers.ts','server/lib/signedUrlCache.ts','server/services/localStoragePath.ts','server/storage/storageProviderConfig.repo.ts','server/services/storage/StorageRegistry.ts',...['LocalFilesystem','TitanManaged','Supabase','S3Compatible'].map(n=>`server/services/storage/adapters/${n}StorageAdapter.ts`),'client/src/lib/apiConfig.ts'],'b96335302137789e3b926874bc20991de081e211549df4e6341781e1b1baca77',[
  ['GET /objects/:objectPath(*)','Byte response and cache metadata only: staff uses read-only membership resolution; customer image visibility, tenant key rules, provider hints, local fallback and GCS read permission remain native. Not a proof of tenant isolation for legacy keys or publication authority.'],
],'source-pinned object byte delivery');
group('bulkFileRenamer', ['server/services/localRenameAuthorization.ts','server/operations/bulkFileRenamer.ts','client/src/pages/tools/BulkFileRenamerPage.tsx','local-file-renamer/bulk-file-renamer.py'], 'd0e2a743c82fea8b302889eb3c1425dd91d1e00d161c22cfb4703dc526c1624c', [
  ['POST /api/tools/bulk-file-renamer/authorize','Tools > Bulk File Renamer approves the plan in the staff browser. Python rechecks its signature, expiry, plan and tenant feature setting before local rename/undo. This endpoint returns a boolean, not approval or execution.'],
]);
group('materialsImportExport',['server/services/materialCsvSource.ts','client/src/pages/admin/MaterialsImportExport.tsx'],'bc9da9fdc43471971358e9d343dcc429dd6e885defe88ee37f6d13271f167fac',[
  ['POST /api/admin/data/materials/import/source','Materials import control posts to /import. The alternate source endpoint rotates only an expiring actor-owned CSV slot; the separate /import handler invokes materials.stageImport to create a batch.'],
]);
group('importJobs',['server/services/materialCsvSource.ts',importPage],'fc1a12b205da5c089655689d3dd434951d7cb42d3a2943ccc70c67851e23ab16',[
  ['POST /api/import/jobs/source','Integrations import control requests /validate. Source capture only replaces an expiring actor-owned CSV; validation and application are independent job actions.'],
]);
group('procurement',['server/services/purchasing/purchaseOrderPdfDelivery.ts','client/src/components/PurchaseOrderCheckDialog.tsx'],'80daf10af8b9d1975ee25e414557a2534807f225de882ab71b774a857f4e2778',[
  ['GET /api/purchase-orders/:id/check-pdf/:previewId','PurchaseOrderCheckDialog requests check creation with print offsets via POST. GET rechecks actor, admin role, PO and expiry, and sends only a previously rendered preview. Does not render a new check or record payment.'],
]);
group('procurement',['server/services/purchasing/vendorDocumentStage.ts','client/src/hooks/usePurchaseOrders.ts'],'64a0ba1cd4b6626feaed676b5c81313c9942b0c01b406bd2f19029417842fc0c',[
  ['POST /api/purchase-orders/vendor-documents/stage','Receive original into one expiring purchaser/organization slot. The separate vendor document POST calls purchase_orders.apply_vendor_document, not the staging endpoint.'],
]);
group('prepressFiles',['server/operations/prepressOriginals.ts','client/src/pages/PrepressProductionPageV2.tsx'],'4c5991dcfad97ed65c091f7052cd8f7664b55ea7016e99254d935ceac580d72d',[
  ['POST /api/prepress/line-item/:lineItemId/staged-original','Prepress upload control submits an original. Staging stores bytes and rotates a scoped receipt only; the separate protected upload/replace changes the line relationship.'],
]);
group('orders',['client/src/pages/order-traveler.tsx','client/src/hooks/useProduction.ts'],'119dfa9dff141f56fcf29fbb7eaa33ad3c73a802a1ee31b498cefb82b7fff3c9',[
  ['POST /api/orders/:orderId/traveler-print','Telemetry: Print Traveler calls window.print(), then fire-and-forget logTravelerPrint. The scoped POST inserts PRINT audit history for opening the dialog; it neither sends a print job nor proves paper was printed.'],
]);

// A fresh census supplies the source loader, including its in-memory mutation overrides.
groups.push({files:['server/routes/me.ts','server/operations/organizationSelector.ts','server/operations/organizationDiscovery.ts','server/services/platformAuditLogService.ts','client/src/pages/SelectOrgPage.tsx','client/src/components/OrgSwitcher.tsx','client/src/lib/api/me.ts','client/src/lib/finishOrgSelection.ts','server/operations/nativeBrowserDelivery.ts','shared/nativeBrowserRoutes.ts'],
  digest:'32753c20b6a4fd4d041cec8349c882a5271cdad59f76caa557e2131058d19f1c',disposition:'source-pinned attended organization scope selection',
  rows:[['POST /api/me/active-org','Authenticated browser sets its user’s last active membership and audits the choice. GO opens the selector only; no tenant business write, change of authenticated identity, or switch dispatch credit.']]});
// These are positive effect witnesses, never exclusions or shared-dispatch proof.
const connectionEffects = [
  ['quickbooks','GET /api/integrations/quickbooks/callback','quickbooksService.exchangeCodeForTokens','persist the authoritative QuickBooks realm connection'],
  ['fulfillment','GET /api/integrations/ups/callback','completeUpsAuthorization','consume pending authorization and persist UPS credentials'],
  ['inboundOrders','GET /api/inbound-orders/email/mailboxes/gmail/callback','emailMailboxSettingsService.connectGmailMailbox','connect or reconnect the selected inbound mailbox'],
  ['email','GET /api/email/google/callback','storage.upsertGmailConnection','persist the organization sender connection'],
  ['chatGptConnection','GET /api/ai/connections/chatgpt/oauth/login','ory.acceptOAuth2LoginRequest','authenticate the personal provider challenge using the existing staff session'],
  ['chatGptConnection','GET /api/ai/connections/chatgpt/oauth/consent','ory.getOAuth2ConsentRequest','display personal consent scopes and establish a CSRF-bound pending choice'],
  ['chatGptConnection','POST /api/ai/connections/chatgpt/oauth/consent','ory.acceptOAuth2ConsentRequest','accept or reject a personal provider access grant'],
];
export function attendedEffect(file,row) {
  const match=connectionEffects.find(([route,key,call])=>file===`server/routes/${route}.routes.ts` && `${row.method} ${row.path}`===key && row.handlerEvidence.calls.includes(call));
  return match && `conditional attended authorization: ${match[3]}; no dispatch credit`;
}

export function transferSourceDigest(files,load) {
  return createHash('sha256').update(JSON.stringify(files.map(file=>{
    const text=load(file).replaceAll('\r\n','\n');
    return [file,file===importPage ? importCaller(text) : text];
  }))).digest('hex');
}

// Missing, shadowed, renamed or changed source leaves the existing semantic gap intact.
export function transferReviews(routes, load) {
  const matches = new Map();
  for (const {files,digest,rows,disposition} of groups) {
    const candidates = rows.flatMap(([transport,owner]) => {
      const sites = routes.filter(r => `${r.method} ${r.path}` === transport);
      return sites.length === 1 && !sites[0].aliasOf && sites[0].at.split(':')[0] === files[0] ? [{site:sites[0],transport,owner}] : [];
    });
    if (!candidates.length) continue;
    let current;
    try { current = transferSourceDigest(files,load); }
    catch { continue; }
    if (current !== digest) continue;
    for (const {site,transport,owner} of candidates) matches.set(site.at+'#'+transport,{owner,files,digest,disposition});
  }
  return matches;
}
