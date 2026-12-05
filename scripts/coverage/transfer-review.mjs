import {createHash} from 'node:crypto';

// Independent source review, not dispatch proof. Pin entire files rather than matching
// a positive callee which would survive the addition of an unrelated business write.
export const groups = [];
function group(route, files, digest, rows) {
  groups.push({files:[`server/routes/${route}.routes.ts`, ...files], digest, rows});
}
group('attachments', ['server/services/chunkedUploads.ts','client/src/lib/uploads/chunkedAttachmentUpload.ts','client/src/components/OrderArtworkPanel.tsx'], '7cb3697b400e350ade8e437196bb19853c596ca5be6c5235135775b71b5d2e7a', [
  ['POST /api/uploads/init','Order/quote attachment selection: preflight the target and create a scoped upload session, not an attachment.'],
  ['PUT /api/uploads/:uploadId/chunks/:chunkIndex','Attachment uploader slices the selected file; the owned session writes a chunk and progress metadata only.'],
  ['POST /api/uploads/:uploadId/finalize','Assemble bytes, checksum and finalize session metadata. uploadAttachmentViaChunked separately posts the returned fileId to linkUrl; draft order promotion is also separate.'],
]);
group('bulkFileRenamer', ['server/services/localRenameAuthorization.ts','server/operations/bulkFileRenamer.ts','client/src/pages/tools/BulkFileRenamerPage.tsx','local-file-renamer/bulk-file-renamer.py'], 'd0e2a743c82fea8b302889eb3c1425dd91d1e00d161c22cfb4703dc526c1624c', [
  ['POST /api/tools/bulk-file-renamer/authorize','Tools > Bulk File Renamer approves the plan in the staff browser. Python rechecks its signature, expiry, plan and tenant feature setting before local rename/undo. This endpoint returns a boolean, not approval or execution.'],
]);
group('materialsImportExport',['server/services/materialCsvSource.ts','client/src/pages/admin/MaterialsImportExport.tsx'],'bc9da9fdc43471971358e9d343dcc429dd6e885defe88ee37f6d13271f167fac',[
  ['POST /api/admin/data/materials/import/source','Materials import control posts to /import. The alternate source endpoint rotates only an expiring actor-owned CSV slot; the separate /import handler invokes materials.stageImport to create a batch.'],
]);
group('importJobs',['server/services/materialCsvSource.ts','client/src/pages/settings/integrations.tsx'],'2af803b949bc4748f5297fa2743b3f27dd6e9e025df8536c9bb78368cb3833c9',[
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

// Missing, shadowed, renamed or changed source leaves the existing semantic gap intact.
export function transferReviews(routes, load) {
  const matches = new Map();
  for (const {files,digest,rows} of groups) {
    const candidates = rows.flatMap(([transport,owner]) => {
      const sites = routes.filter(r => `${r.method} ${r.path}` === transport);
      return sites.length === 1 && !sites[0].aliasOf && sites[0].at.split(':')[0] === files[0] ? [{site:sites[0],transport,owner}] : [];
    });
    if (!candidates.length) continue;
    let current;
    try { current = createHash('sha256').update(JSON.stringify(files.map(file => [file,load(file).replaceAll('\r\n','\n')]))).digest('hex'); }
    catch { continue; }
    if (current !== digest) continue;
    for (const {site,transport,owner} of candidates) matches.set(site.at+'#'+transport,{owner,files,digest});
  }
  return matches;
}
