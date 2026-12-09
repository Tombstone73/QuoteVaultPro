import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {census} from './staff-surface.mjs';
import {groups,transferReviews} from './transfer-review.mjs';
import {byteDigest,byteSites,travelerSite} from './byte-witness.mjs';
import {semanticInventory} from './semantic-inventory.mjs';
import {reviewedExclusions} from './strict-owner-gap.mjs';
import {checkoutCallers} from './checkout-callers.mjs';

const read = file => readFileSync(new URL('../../'+file,import.meta.url),'utf8');
const routes=groups.flatMap(({files,rows})=>rows.map(([k])=>{
  const [method,path]=k.split(' ');
  return {method,path,at:files[0]+':1',guards:[],handlerEvidence:{calls:[],literalCalls:[]}};
}));
test('pinned evidence removes transport from the intent denominator, not a verified operation',()=>{
  const transfers=transferReviews(routes,read);
  assert.equal(transfers.size,routes.length);
  const inventory=semanticInventory({routes,transfers,uiRequests:[],issues:[]},[]);
  assert.deepEqual(inventory.operations,[]);
  assert.equal(reviewedExclusions(inventory).size,routes.length);
});
test('only the three byte handlers are excluded; changed effects restore their exact native intents',()=>{
  const registrar='server/routes/attachments.routes.ts';
  const targets=new Map([
    ['GET /objects/:objectPath(*)',['storage.objects.stream','objectReadContext','canPortalAccessStorefrontImage']],
    ['PUT /api/uploads/:uploadId/chunks/:chunkIndex',['artwork.upload.chunk','existingTenantContext','loadOwnedUpload']],
    ['POST /api/uploads/:uploadId/finalize',['artwork.upload.finalize','existingTenantContext','finalizeUploadSession']],
  ]);
  const root=fileURLToPath(new URL('../../',import.meta.url));
  const changed=new Map();
  for(const [file,from,to] of [
    [registrar,'const finalized = await finalizeUploadSession','await approveAttachment(); const finalized = await finalizeUploadSession'],
    [registrar,'return objectStorageService.downloadObject(objectFile, res);','await changeAcl(); return objectStorageService.downloadObject(objectFile, res);'],
    ['server/services/chunkedUploads.ts','meta.status = "finalized"','await linkOrder(); meta.status = "finalized"'],
    ['server/tenantContext.ts','if (!user?.id)','if (false)'],
    ['client/src/lib/uploads/chunkedAttachmentUpload.ts','fetch(args.linkUrl','fetch("/api/new-workflow"'],
  ]){
    const original=changed.get(file)??read(file),mutated=original.replace(from,to);
    assert.notEqual(mutated,original);changed.set(file,mutated);
  }
  for(const overrides of [new Map(),changed]) {
    const source=census(root,overrides,{semantic:true});
    const inventory=semanticInventory(source), exclusions=reviewedExclusions(inventory);
    for(const [transport,[id,guard,call]] of targets){
      const rows=source.routes.filter(r=>`${r.method} ${r.path}`===transport);
      assert.equal(rows.length,1,transport);
      const [row]=rows,key=row.at+'#'+transport;
      assert.equal(row.at.split(':')[0],registrar);
      assert.ok(row.guards.includes('isAuthenticated') && row.guards.includes(guard),transport);
      assert.ok(row.handlerEvidence.calls.includes(call),call);
      assert.equal(inventory.operations.some(o=>o.semanticId===id && o.native.some(n=>n.at===row.at && n.transport===transport)),overrides.size>0,id);
      assert.equal(source.transfers.has(key)&&exclusions.has(key),!overrides.size,key);
    }
  }
});
test('no inheritance by shadow, alias, sibling endpoint or another registrar',()=>{
  const row=routes.find(r=>r.path.endsWith('/authorize'));
  for(const candidates of [[row,{...row,at:'other.ts:1'}],[{...row,aliasOf:'POST /api/other'}],[{...row,path:row.path+'/extra'}],[{...row,at:'other.ts:1'}]]) {
    assert.equal(transferReviews(candidates,read).size,0);
  }
});
test('import source pins the file selection, validate/apply controls, native stage handler and CSV write, not EPS settings',()=>{
  const row=routes.find(r=>r.path==='/api/import/jobs/source'),page='client/src/pages/settings/integrations.tsx';
  for(const [file,from,to,expected] of [
    [page,'Save EPS Settings','Save processor settings',1],
    [page,'setImportCsvText(text);','setImportCsvText(text.trim());',0],
    [page,'onClick={() => validateImportMutation.mutate()}','onClick={() => applyImportMutation.mutate()}',0],
    [page,"fetch('/api/import/jobs/validate'","fetch('/api/import/jobs/source'",0],
    ['server/routes/importJobs.routes.ts','await stageMaterialCsv(a,body.csvData,body.sourceFilename)}','await applyImport(a,body)}',0],
    ['server/services/materialCsvSource.ts','await executor.insert(sources)','await executor.insert(materials)',0],
  ]) {
    const original=read(file),mutated=original.replace(from,to);
    assert.notEqual(mutated,original);
    assert.equal(transferReviews([row],f=>f===file?mutated:read(f)).size,expected,from);
  }
});
test('provider effect under an OAuth callback is not ceremony, nor is a lookalike route',()=>{
  const row={method:'GET',path:'/api/email/google/callback',at:'server/routes/email.routes.ts:224',guards:[],handlerEvidence:{calls:['oauth2Client.getToken','storage.upsertGmailConnection'],literalCalls:[]}};
  const lookalike={...row,path:'/api/another/callback'};
  const i=semanticInventory({routes:[row,lookalike],uiRequests:[],issues:[]},[]);
  assert.equal(reviewedExclusions(i).size,0);
  assert.match(i.remainder[0].disposition,/persist the organization sender connection/);
  assert.equal(i.remainder[1].disposition,'unresolved');
});
test('traveler telemetry exclusion fails closed on a provisioning guard, additional effect or changed print control',()=>{
  assert.equal(byteDigest(travelerSite,read),travelerSite[3]);
  for (const [path,file,from,to] of [
    ['/api/orders/:orderId/traveler-print','server/routes/orders.routes.ts','actionType: "PRINT"','actionType: "QUEUE_PRINT_JOB"'],
    ['/api/orders/:orderId/traveler-print','server/routes/orders.routes.ts','traveler-print", isAuthenticated, existingTenantContext','traveler-print", isAuthenticated, tenantContext'],
    ['/api/orders/:orderId/traveler-print','server/tenantContext.ts','existingTenantContext = resolveTenantContext(false)','existingTenantContext = resolveTenantContext(true)'],
    ['/api/orders/:orderId/traveler-print','server/routes/orders.routes.ts','const userName = [req.user?.firstName','await enqueuePrintJob(orderId); const userName = [req.user?.firstName'],
    ['/api/orders/:orderId/traveler-print','client/src/pages/order-traveler.tsx','if (orderId) void logTravelerPrint(orderId);','await queuePrintOrder(orderId);'],
  ]) {
    const row={method:'POST',path,at:'server/routes/orders.routes.ts:1'},source=read(file),changed=source.replace(from,to);
    assert.notEqual(source,changed);
    assert.equal(transferReviews([row],read).size,1);
    assert.equal(transferReviews([row],f=>f===file?changed:read(f)).size,0);
    assert.notEqual(byteDigest(travelerSite,f=>f===file?changed:read(f)),travelerSite[3]);
  }
});
test('unrelated registrar edits do not invalidate byte sites; staged prepress is never byte delivery',()=>{
  const file='server/routes/attachments.routes.ts';
  const changed=read(file).replace('/api/objects/acl','/api/unrelated-publication-control');
  assert.notEqual(changed,read(file));
  for(const site of byteSites)assert.equal(byteDigest(site,f=>f===file?changed:read(f)),site[3]);
  assert.equal(transferReviews([{method:'POST',path:'/api/prepress/line-item/:lineItemId/staged-original',at:'server/routes/prepressFiles.routes.ts:1'}],read).size,0);
});
test('grouped checkout validation remains an open intent, including if it gains an initiation effect',()=>{
  const row={method:'POST',path:'/api/portal/payments/stripe/validate',at:'server/routes/portal.routes.ts:425',guards:['authorizeStaffPreviewPayment'],handlerEvidence:{calls:['portalPost(validatePortalGroupedStripePayment)'],literalCalls:[]}};
  const file='server/services/billing/groupedStripePaymentOperations.ts',source=read(file);
  const mutated=source.replace('const expected = stripeBatchExpectedBalances','await initiateGroupedStripePayment(input); const expected = stripeBatchExpectedBalances');
  assert.notEqual(mutated,source);
  for(const body of [source,mutated]) {
    const transfers=transferReviews([row],f=>f===file?body:read(f));
    assert.equal(transfers.size,0);
    const i=semanticInventory({routes:[row],uiRequests:[],issues:[],transfers},[]);
    assert.deepEqual(i.operations.map(o=>o.semanticId),['portal.preview.grouped_validate']);
    assert.equal(reviewedExclusions(i).size,0);
  }
});

test('customer checkout exclusions fail closed on broader access or siblings',()=>{
  for(const [path,file,before,after] of [
    ['/api/portal/invoices/:id/payments/stripe/diagnostics','server/services/stripePaymentDiagnostics.ts','write({ ...authorized','await renewPaymentClaim(authorized); write({ ...authorized'],
    ['/api/invoices/:id/payments/stripe/diagnostics','server/services/stripePaymentDiagnostics.ts','write({ ...authorized','await refreshAccount(authorized); write({ ...authorized'],
    ['/api/invoices/:id/payments/stripe/diagnostics','server/routes/mvpInvoicing.routes.ts','stripeDiagnosticLimiter, isAuthenticated, existingTenantContext','stripeDiagnosticLimiter, isAuthenticated, tenantContext'],
    ['/api/portal/invoices/:id/payments/stripe/runtime-config','server/services/portalAuthorization.ts','if (req.developerPortalImpersonation) throw new PortalPermissionError();','if (false) throw new PortalPermissionError();'],
    ['/api/portal/invoices/:id/payments/stripe/create-intent','server/services/portal.service.ts','export async function createPortalStripePaymentIntent(req: Request, invoiceId: string) {','export async function createPortalStripePaymentIntent(req: Request, invoiceId: string) { await createProviderIntent();'],
    ['/api/uploads/:uploadId/chunks/:chunkIndex','server/tenantContext.ts','existingTenantContext = resolveTenantContext(false)','existingTenantContext = resolveTenantContext(true)'],
    ['/api/uploads/:uploadId/finalize','server/services/chunkedUploads.ts','meta.status = "finalized"','await linkOrder(); meta.status = "finalized"'],
    ['/objects/:objectPath(*)','server/routes/attachments.routes.ts','if (!allowed) return res.status(403)','if (false) return res.status(403)'],
    ['/api/portal/payments/stripe/create-intent','server/services/portalPaymentAvailability.ts','if (req.staffPortalPreview) throw new PortalPermissionError();','if (false) throw new PortalPermissionError();'],
  ]){const r=routes.find(r=>r.path===path),s=read(file);assert.ok(s.includes(before));assert.equal(transferReviews([r],read).size,1);assert.equal(transferReviews([r],p=>p===file?s.replace(before,after):read(p)).size,0);}
  for(const path of ['/api/portal/payments/stripe/confirm','/api/artwork/file-records/:fileRecordId/content','/api/objects/acl'])assert.equal(transferReviews([{method:'POST',path,at:'server/routes/attachments.routes.ts:1'}],read).size,0);
});
test('reviewed 45a15da7 staff reads and writes do not inherit exclusions from checkout siblings',()=>{
  for(const [method,path,file] of [
    ['GET','/api/portal/cart','portal'],
    ['POST','/api/invoices/customer-payment/stripe/runtime-config','groupedStripePayments'],
    ['POST','/api/invoices/customer-payment/stripe/validate','groupedStripePayments'],
    ['GET','/api/invoices/:id/payments/stripe/runtime-config','mvpInvoicing'],
    ['POST','/api/invoices/:id/payments/stripe/validate','mvpInvoicing'],
  ]) assert.equal(transferReviews([{method,path,at:`server/routes/${file}.routes.ts:1`}],read).size,0,path);
});
test('only an exact original checkout caller counts; a reviewed sibling is not its replacement',()=>{
  const original=checkoutCallers(read),k='POST /api/invoices/customer-payment/stripe/confirm';assert.ok(original.some(r=>r.transport===k));
  const mutant=checkoutCallers(p=>p.endsWith('/StripePayDialog.tsx')?read(p).replace("'/api/portal/payments/stripe'}/confirm`","'/api/portal/payments/stripe'}/reconcile-reviewed`"):read(p));
  assert.ok(!mutant.some(r=>r.transport===k));assert.ok(mutant.some(r=>r.transport.endsWith('/reconcile-reviewed')));
});
