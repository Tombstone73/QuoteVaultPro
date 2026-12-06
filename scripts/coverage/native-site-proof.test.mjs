import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {normalRegistration} from './check-staff-surface.mjs';
import {census} from './staff-surface.mjs';
import {semanticInventory,checkSemantic} from './semantic-inventory.mjs';
import {freshNativeSiteProof,validateNativeSiteEnvelope} from './native-site-proof.mjs';

test('fresh loopback witness joins once and rejects altered source, role, selector, behavior and replay',()=>{
  const root=fileURLToPath(new URL('../../',import.meta.url)), mounted=normalRegistration();
  const inventory=semanticInventory(census(root,new Map(),{semantic:true})),{inventoryDigest}=checkSemantic(inventory,null,'write');
  const proofs=freshNativeSiteProof({inventory,inventoryDigest,mounted});
  assert.equal(proofs.length,27);assert.equal(proofs.filter(p=>p.behavior==='denial').length,1);
  assert.deepEqual(proofs.filter(p=>p.semanticId.startsWith('production.runs.transition.')).map(p=>p.selector.body.action).sort(),['cancel','complete','pause','release','start']);
  const challenge='b'.repeat(64),sourceDigest=proofs[0].sourceDigest,ctx={inventory,mounted,inventoryDigest,sourceDigest,challenge};
  const raw={challenge,sourceDigest,inventoryDigest,rows:proofs.map(({semanticId,sourceDigest,inventoryDigest,...observation})=>observation)};
  for(const mutation of [e=>e.challenge='c'.repeat(64),e=>e.sourceDigest='1'.repeat(64),e=>e.inventoryDigest='2'.repeat(64),
    e=>e.rows[0].at=e.rows[3].at,e=>e.rows[0].role='member',e=>e.rows[1].behavior='persisted-write',e=>e.rows[3].selector.query.view='profile',
     e=>e.rows[3].operation='vendors.get',e=>e.rows[1]=e.rows[2],e=>e.rows.pop(),e=>e.rows[3].verified=true,
     e=>e.rows.find(r=>r.operation==='reports.dashboard.summary'&&r.role==='member').role='owner',
     e=>e.rows.find(r=>r.operation==='reports.dashboard.work_value').selector.query.search='Other job',
     e=>e.rows.find(r=>r.operation==='reports.dashboard.low_inventory').selector.query.limit='25',
    e=>e.rows.find(r=>r.operation==='production.runs.release').selector.body.action='start',
     e=>e.rows.find(r=>r.operation==='production.runs.pause').operation='production.runs.start',
     e=>e.rows.find(r=>r.operation==='inventory.adjust').selector.body.adjustmentMode='subtract_quantity',
     e=>e.rows.find(r=>r.operation==='purchase_orders.actual_cost').selector.body.total='1235']){
    const altered=structuredClone(raw);mutation(altered);assert.throws(()=>validateNativeSiteEnvelope(altered,ctx));
  }
  assert.throws(()=>validateNativeSiteEnvelope(raw,{...ctx,mounted:{...mounted,paths:[...mounted.paths,proofs[0].transport]}}));
});
