import test from 'node:test';
import assert from 'node:assert/strict';
import {prepressComparison} from './direct-path-controls.mjs';
test('native reuse does not inherit replay or creation credit from a matching confirmation',()=>{
 const name='single proof and final artwork decisions share mounted HTTP, saved GO, reference guards and post-commit repair',selector={sourceKind:'order_attachment',tag:'final_print',artworkSide:'front'};
 const rows=['assign','promote'].flatMap(p=>[{transport:`POST /api/prepress/line-item/:lineItemId/${p}-customer-artwork`,test:name,status:200,selectors:selector,calls:[]},{transport:'POST /api/assistant/plans/:planId/confirmations',test:name,status:200,calls:[{id:`prepress.${p}CustomerArtwork`,method:'execute',role:'admin',inTransaction:true,principal:true,completed:true,selector}]}]);
 assert.deepEqual(prepressComparison(rows).map(r=>r.nativeDispatch),[false,false]);
 for(const change of [r=>r[0].status=404,r=>r[0].selectors={...selector,tag:'alternate'},r=>r[1].calls[0].principal=false,r=>r[1].calls[0].selector={...selector,sourceKind:'line_item_original'},r=>r[1].calls[0].inTransaction=false,r=>r.push(r[1])]){const copy=structuredClone(rows);change(copy);assert.throws(()=>prepressComparison(copy));}
});
