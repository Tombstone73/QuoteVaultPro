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
