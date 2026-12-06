import assert from 'node:assert/strict';
export function prepressComparison(rows){
 const test='single proof and final artwork decisions share mounted HTTP, saved GO, reference guards and post-commit repair';
 const selector={sourceKind:'order_attachment',tag:'final_print',artworkSide:'front'};
 return [['assign','assignCustomerArtwork'],['promote','promoteCustomerArtwork']].map(([path,op])=>{
   const transport=`POST /api/prepress/line-item/:lineItemId/${path}-customer-artwork`,id='prepress.'+op;
   const http=rows.filter(r=>r.test===test&&r.transport===transport&&r.status===200);assert.equal(http.length,1);assert.deepEqual(http[0].selectors,selector);
   const go=rows.filter(r=>r.test===test&&r.transport.endsWith('/confirmations')&&r.status===200).flatMap(r=>r.calls).filter(c=>c.method==='execute'&&c.id===id);
   assert.equal(go.length,1,'missing effect or replay created a second write');assert.deepEqual(go[0].selector,selector);assert.ok(go[0].principal&&go[0].role==='admin'&&go[0].inTransaction&&go[0].completed);
   return {transport,id,selector,existingTest:test,httpAt:http[0].at,nativeDispatch:http[0].calls.some(c=>c.method==='execute'&&c.id===id&&c.principal&&c.completed&&c.inTransaction&&c.matched.lineItemId&&c.matched.sourceId&&c.matched.sourceKind&&c.matched.tag&&c.matched.artworkSide),scope:'Existing-source reuse only. Test asserts created:false and exact shared vs copied file identity. No full authorization or newly-created HTTP branch credit.'};
 });
}
