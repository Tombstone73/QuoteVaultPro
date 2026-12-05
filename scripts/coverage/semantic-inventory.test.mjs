import assert from 'node:assert/strict';
import ts from 'typescript';
import {nativeProxyTracer} from './native-proxy.mjs';
import {semanticDispatchCoverage} from './check-staff-surface.mjs';

test('semantic numerator excludes unmapped selectors, body-dispatch ambiguity, and unverified aliases',()=>{
  const a={at:'file:1',transport:'POST /first'},b={at:'file:2',transport:'POST /alias'},c={at:'file:3',transport:'POST /decision'};
  const inventory={operations:[{semanticId:'first',native:[a,b]},{semanticId:'accept',native:[c]},{semanticId:'reject',native:[c]}],remainder:[{}]};
  const rows=[a,c].map(s=>({key:s.transport,at:s.at,ids:['native.run'],declared:['native.run']}));
  assert.deepEqual(semanticDispatchCoverage(inventory,rows).summary,{inventoriedSemanticIds:3,verifiedSemanticIds:0,partiallyVerifiedSemanticIds:1,unmappedSemanticOccurrences:1});
});

test('lexical factory, parsed input and current transaction: only an unavoidable native effect earns proof',()=>{
  const original=`function mount(app){const ops=staffOperationsFor(app);const schema=z.object({id:z.string()}).strict(); const wrap=work=>async(req,res)=>{try{res.json(await work(req))}catch(e){res.status(400).json({error:e.message})}}; const make=id=>wrap(req=>{const a=staffActorFromRequest(req);const args=schema.parse(req.body);return db.transaction(tx=>ops.execute(id,a,args,tx))}); app.post('/api/x',make('x.update'))}`;
  function proof(src){const sf=ts.createSourceFile('fixture.ts',src,ts.ScriptTarget.Latest,true),scope=sf.statements[0];return nativeProxyTracer(scope,'app',new Map([['ops',[]],['staffOperationsFor',['server/operations','staffOperationsFor']],['staffActorFromRequest',['server/operations','staffActorFromRequest']],['db',['server/db','db']],['z',['server/routes/zod','z']]]))(scope.body.statements.at(-1).expression.arguments[1]);}
  assert.deepEqual(proof(original).map(p=>p.id),['x.update']);
  for(const [from,to] of [
    ['ops.execute(id,a,args,tx)','storage.write(args)'],
    ['ops.execute(id,a,args,tx)','req.body.legacy ? storage.write(args) : ops.execute(id,a,args,tx)'],
    ['return db.transaction','const unused=storage.write(args);return db.transaction'],
    ['return db.transaction(tx=>ops.execute(id,a,args,tx))','const declaration=()=>ops.execute(id,a,args,tx);return storage.write(args)'],
    ['ops.execute(id,a,args,tx)','ops.execute(id,a,args,req.body)'],
    ['const a=staffActorFromRequest(req)','const a=req.body.actor'],
    ['res.status(400).json({error:e.message})','res.json(await storage.write(req.body))'],
    ['const args=schema.parse(req.body)','const args=storage.parse(req.body)'],
    ['res.json(await work(req))','const ignored=await work(req);res.json({ok:true})'],
  ])assert.deepEqual(proof(original.replace(from,to)),[],to);
  assert.deepEqual(proof(original.replace('const a=','const id="shadow.update";const a=')).map(p=>p.id),['shadow.update']);
});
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
