import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {groups,transferReviews} from './transfer-review.mjs';
import {semanticInventory} from './semantic-inventory.mjs';
import {reviewedExclusions} from './strict-owner-gap.mjs';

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
test('handler, downstream effect and caller changes invalidate the exact disposition',()=>{
  const row=routes.find(r=>r.path.endsWith('/finalize'));
  for (const [file,from,to] of [
    ['server/routes/attachments.routes.ts','const finalized = await finalizeUploadSession','await approveAttachment(); const finalized = await finalizeUploadSession'],
    ['server/services/chunkedUploads.ts','meta.status = "finalized"','await linkOrder(); meta.status = "finalized"'],
    ['client/src/lib/uploads/chunkedAttachmentUpload.ts','fetch(args.linkUrl','fetch("/api/new-workflow"'],
  ]) {
    const original=read(file),mutated=original.replace(from,to);
    assert.notEqual(mutated,original);
    assert.equal(transferReviews([row],f=>f===file?mutated:read(f)).size,0);
  }
});
test('no inheritance by shadow, alias, sibling endpoint or another registrar',()=>{
  const row=routes.find(r=>r.path.endsWith('/authorize'));
  for(const candidates of [[row,{...row,at:'other.ts:1'}],[{...row,aliasOf:'POST /api/other'}],[{...row,path:row.path+'/extra'}],[{...row,at:'other.ts:1'}]]) {
    assert.equal(transferReviews(candidates,read).size,0);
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
test('traveler telemetry loses exclusion if the UI or native effect changes',()=>{
  for (const [path,file,from,to] of [
    ['/api/orders/:orderId/traveler-print','server/routes/orders.routes.ts','actionType: "PRINT"','actionType: "QUEUE_PRINT_JOB"'],
    ['/api/orders/:orderId/traveler-print','client/src/pages/order-traveler.tsx','if (orderId) void logTravelerPrint(orderId);','await queuePrintOrder(orderId);'],
  ]) {
    const row=routes.find(r=>r.path===path),source=read(file),changed=source.replace(from,to);
    assert.notEqual(source,changed);
    assert.equal(transferReviews([row],read).size,1);
    assert.equal(transferReviews([row],f=>f===file?changed:read(f)).size,0);
  }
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
