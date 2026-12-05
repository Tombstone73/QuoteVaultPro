import assert from 'node:assert/strict';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {census} from './staff-surface.mjs';
import {semanticInventory,checkSemantic} from './semantic-inventory.mjs';
import {classify} from './check-staff-surface.mjs';

const fixture=fileURLToPath(new URL('./fixtures',import.meta.url));
const defs=[['read','GET /api/items/:id'],['edit','PATCH /api/items/:id'],['decide','POST /api/items/action']].map(([variant,transport])=>({variant,transport,id:'items.record',registrar:'server/index.ts'}));
const src=census(fixture,new Map(),{semantic:true});
const inventory=semanticInventory(src,defs);

test('same-handler alias, independent CRUD actions, validated body decisions, hook and dynamic remainder',()=>{
  assert.equal(inventory.summary.sourceTransportKeys,5);
  assert.deepEqual(inventory.operations.map(o=>o.semanticId),['items.record.decide.reject','items.record.decide.reopen','items.record.edit','items.record.read']);
  const native=inventory.operations.at(-1).native;
  assert.equal(native.length,2);
  assert.equal(native[0].ui[0].caller,'useItem');
  assert.equal(native[1].aliasOf,'GET /api/items/:id');
  assert.match(inventory.remainder[0].transport,/dynamicPath/);
  assert.equal(inventory.remainder[0].classification,'unknown');
});

test('fixed refusals are not business operations; staff-enabled portal previews stay visible',()=>{
  const root='server/index.ts';
  const rejected=census(fixture,new Map([[root,`app.post('/api/retired', auth, (req,res) => { return res.status(409).json({code:'DISABLED'}); });`]]),{semantic:true});
  assert.equal(classify(rejected.routes[0])[0],'disabled');
  assert.match(semanticInventory(rejected,[{...defs[0],registrar:root,transport:'POST /api/retired'}]).errors.join(),/only returns a refusal/);
  assert.equal(classify({method:'POST',path:'/api/portal/payments',at:'server/routes/portal.routes.ts:1',guards:['portalContext','authorizeStaffPreviewPayment']})[0],'unknown');
});

test('PR baseline accepts saved debt; strict fails; direct bypass, stale selector and spurious merge are detected',()=>{
  const prior=checkSemantic(inventory,null,'write').evidence;
  assert.deepEqual(checkSemantic(inventory,prior,'baseline').errors,[]);
  assert.ok(checkSemantic(inventory,prior,'strict').errors.length);
  const changed={...src,routes:[...src.routes,{...src.routes[1],path:'/api/unregistered',aliasOf:null}]};
  assert.match(checkSemantic(semanticInventory(changed,defs),prior,'baseline').errors.join(),/drift/);
  assert.match(semanticInventory(src,[...defs,{...defs[0],transport:'POST /api/gone'}]).errors.join(),/stale/);
  assert.match(semanticInventory(src,defs.map(d=>d.variant==='edit'?{...d,variant:'read'}:d)).errors.join(),/without same named/);
});
