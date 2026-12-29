import assert from 'node:assert/strict';
import ts from 'typescript';
import {nativeProxyTracer} from './native-proxy.mjs';
import {loopMounts} from './loop-mounts.mjs';
import {semanticDispatchCoverage} from './check-staff-surface.mjs';
import {compositionFailures,nativeBranchMatches} from './check-staff-surface.mjs';
import {compositionSource} from './composition-source.mjs';
import {reviewedHandler} from './reviewed-handlers.mjs';
test('inspection failure cleanup is not the explicit impersonation-end action',()=>{
  const file='server/routes/developerPortalImpersonation.routes.ts';const row=(method,selector)=>({method,path:'/api/portal/impersonation/session',guards:[],handlerEvidence:{calls:['ops.read','endDeveloperPortalImpersonation'],literalCalls:['ops.read:platform.portal_diagnostics.'+selector]}});
  assert.equal(reviewedHandler(file,row('GET','inspect')).definition.variant,'inspect');
  assert.ok(!reviewedHandler(file,row('GET','end')).definition);
  assert.equal(reviewedHandler(file,{...row('POST','end'),path:'/api/portal/impersonation/end'}).definition.variant,'end');
});
test('QuickBooks queue pull and push do not inherit the standalone jobs trigger intent',()=>{
  const file='server/routes/quickbooks.routes.ts';
  const row=(path,calls,literalCalls=[])=>({method:'POST',path,guards:['isAuthenticated','tenantContext','isAdminOrOwner'],handlerEvidence:{calls,literalCalls}});
  const worker='syncWorker.triggerJobProcessing';
  for(const action of ['pull','push']) {
    const endpoint=`/api/integrations/quickbooks/sync/${action}`;
    const handler=reviewedHandler(file,row(endpoint,['operations.execute',worker],[`operations.execute:quickbooks.queue_${action}`]));
    assert.equal(handler.definition.id,'accounting.quickbooks');
    assert.equal(handler.definition.variant,action);
    assert.equal(reviewedHandler(file,row(endpoint,[worker])).definition,undefined);
  }
  const trigger=reviewedHandler(file,row('/api/integrations/quickbooks/jobs/trigger',[worker,'resolveQuickBooksPreferencesFromOrgPreferences','runQuickBooksSyncWorkerForOrg']));
  assert.equal(trigger.definition.variant,'trigger_job');
});
test('platform authority cannot be inferred from registration, wrong role, selector or absent step-up',()=>{
  const key='PATCH /api/platform/orgs/:orgId',id='platform.organizations.update',row={at:'server/routes/platform.ts:1',method:'PATCH',path:key.slice(6),guards:['requirePlatformOperatorOr404','requireStepUp'],handlerEvidence:{calls:['editPlatformOrganization']}};
  const witness={id,transport:key,role:'operator',kind:'protected',selector:'editPlatformOrganization',stepUp:true};
  const run=(r,ws)=>compare({routes:[r],issues:[]},{paths:[key],unresolved:[],platformAuthority:ws,contracts:[{id,kind:'protected',transports:[{method:r.method,path:r.path}]}]});
  assert.deepEqual(run(row,[witness]).integrityErrors,[]);assert.deepEqual(run(row,[witness]).rows[0].ids,[]);
  for(const [r,w] of [[row,[]],[row,[{...witness,role:'admin'}]],[row,[{...witness,selector:'wrong'}]],[{...row,guards:row.guards.slice(0,1)},[witness]]])assert.match(run(r,w).integrityErrors.join(),/separate platform-authority proof/);
});
import {reviewedExclusions,ownerGaps} from './strict-owner-gap.mjs';
test('reviewed handoffs do not grant parity to business branches sharing a URL',()=>{
  const remainder=[{at:'s.ts:1',transport:'GET /api/x',disposition:'provider OAuth callback'},{at:'s.ts:2',transport:'GET /api/x',disposition:'conditional staff preview read'}];
  const inventory={operations:[],remainder},r=at=>({key:'GET /api/x',at,live:true,declared:[],ids:[],guards:'tenantContext'});
  assert.deepEqual([...reviewedExclusions(inventory).keys()],['s.ts:1#GET /api/x']);
  const result=ownerGaps(inventory,[r('s.ts:1'),r('s.ts:2')],[],{});
  assert.equal(result.summary.normalizedOpenSites,1);assert.deepEqual(result.rows[0].verified,[]);assert.equal(result.rows[1].category,'conditional or equivalence review');
});
test('override and option writes require the actual selector of the mounted action',()=>{
  const override={method:'POST',path:'/api/products/:productId/pbv2/override/save'},option={method:'PATCH',path:'/api/products/:productId/options/:id'};
  for(const [r,id,right,wrong] of [[override,'products.edit_override','save','toggle'],[option,'products.edit_option','update','delete']]){
    assert.ok(nativeBranchMatches(r,{id,literals:{'change.kind':right}}));assert.ok(!nativeBranchMatches(r,{id,literals:{'change.kind':wrong}}));assert.ok(!nativeBranchMatches(r,{id}));
  }
});

test('compositions require source edges, installed read leaves and independent staff handler traces',()=>{
  const source={routes:[{method:'GET',path:'/api/native',guards:['isAuthenticated','tenantContext']}]};
  const projected={id:'projection',transports:[],kind:'read'},leaf={id:'native',transports:[{method:'GET',path:'/api/native'}],kind:'read'};
  const trace={edges:{projection:['native']},staff:{native:['GET /api/native']},errors:[]};
  const mounted={contracts:[projected,leaf],compositionTrace:trace,paths:['GET /api/native']};
  const expected={edges:{projection:['native']},errors:[]};
  assert.deepEqual(compositionFailures(source,mounted,expected),[]);
  for(const m of [{...mounted,contracts:[projected]}, {...mounted,paths:[]},{...mounted,compositionTrace:{...trace,staff:{}}},{...mounted,contracts:[...mounted.contracts,{...projected,id:'invented'}]},
    {...mounted,compositionTrace:{...trace,edges:{projection:['projection']}}}, {...mounted,contracts:[projected,{...leaf,kind:'protected'}]}]) assert.ok(compositionFailures(source,m,expected).length);
  assert.ok(compositionFailures(source,mounted,{edges:{projection:['native','untested']},errors:[]}).length);
  assert.ok(compositionFailures({...source,routes:[{...source.routes[0],guards:[]}]},mounted,expected).length);
});

test('composition source follows a same-scope named reader and fails closed on an unresolved reader',()=>{
  const source=`function register(ops) {
    async function named(actor, input) { return ops.readWithReceipt('native.leaf', actor, input); }
    ops.registerComposedRead(defineStaffRead({id:'example.project',read:named}));
  }`;
  assert.deepEqual(compositionSource(source),{edges:{'example.project':['native.leaf']},errors:[]});
  assert.deepEqual(compositionSource(source.replace('read:named','read:unknownReader')),{edges:{},errors:['unresolved composition body']});
});

test('loop mounts follow handler attachment, not declared paths, verbs or unselected entries',()=>{
  const fixture=`import {defineStaffRead} from '../operations';
    const a=defineStaffRead({transports:[{method:'GET',path:'/active'},{method:'POST',path:'/metadata-only'}]});
    const b=defineStaffRead({transports:[{method:'GET',path:'/not-mounted'}]});
    function mount(app){for(const op of [a,b]){registry.register(op);if(op===b)continue;
      const t=op.transports[0];const route=app.route(t.path);
      route[t.method.toLowerCase()](async(req,res)=>res.json(read(req)));}}`;
  function scan(src){const sf=ts.createSourceFile('server/routes/fixture.ts',src,ts.ScriptTarget.Latest,true);return loopMounts(sf.statements.at(-1),'app',()=>assert.fail('unexpected import'));}
  const original=scan(fixture);assert.deepEqual(original.issues,[]);assert.deepEqual(original.sites.map(s=>[s.method,s.path]),[['GET','/active']]);
  assert.deepEqual(scan(fixture.replace('route[t.method.toLowerCase()](async(req,res)=>res.json(read(req)));','')).sites,[]);
  assert.deepEqual(scan(fixture.replace('route[t.method.toLowerCase()]','route.post')).sites.map(s=>s.method),['POST']);
  assert.deepEqual(scan(fixture.replace('app.route(t.path)','app.route("/different")')).sites.map(s=>s.path),['/different']);
  assert.match(scan(fixture.replace('read(req)','different(req)')).sites[0].handler.getText(),/different\(req\)/);
  assert.ok(scan(fixture.replace('async(req,res)=>res.json(read(req))','missingHandler')).issues.length);
});

test('conditional operation metadata cannot hide a changed or untraceable mount',()=>{
  const fixture=`import {defineStaffRead} from '../operations';
    function operation(name){return defineStaffRead({transports:[{method:'GET',path:'/native'}],
      ...(name==='public' && {mcpRead:{project:v=>v}})});}
    function mount(app){for(const op of [operation('public')]){
      const {method,path}=op.transports[0];const route=app.route(path);
      route[method.toLowerCase()](auth,(req,res)=>res.json(read(req)));}}`;
  const scan=source=>loopMounts(ts.createSourceFile('server/routes/fixture.ts',source,ts.ScriptTarget.Latest,true).statements.at(-1),'app',()=>assert.fail('unexpected import'));
  const original=scan(fixture);
  assert.deepEqual(original.issues,[]);
  assert.deepEqual(original.sites.map(s=>[s.method,s.path]),[['GET','/native']]);
  for(const replacement of ["{transports:[{method:'POST',path:'/different'}]}",'{read:otherRead}','unknownMetadata(name)']) {
    const unresolved=scan(fixture.replace('{mcpRead:{project:v=>v}}',replacement));
    assert.equal(unresolved.issues.length,1);
    assert.deepEqual(unresolved.sites,[]);
  }
});

test('constant operation/guard tuples preserve exact role gates and require a trailing handler',()=>{
  const code=`import {defineStaffRead} from '../operations';const a=defineStaffRead({transports:[{path:'/a'}]}),b=defineStaffRead({transports:[{path:'/b'}]});
    function mount(app,middleware){const {auth,tenant,admin}=middleware;for(const [op,guards] of [[a,[]],[b,[admin]]] as const){app.get(op.transports[0].path,auth,tenant,...guards,async(req,res)=>res.json(await registry.read(op.id,req,{})));}}`;
  function scan(src){const sf=ts.createSourceFile('server/routes/fixture.ts',src,ts.ScriptTarget.Latest,true);return loopMounts(sf.statements.at(-1),'app',()=>assert.fail('unexpected import'));}
  const {sites,issues}=scan(code);assert.deepEqual(issues,[]);assert.deepEqual(sites.map(s=>[s.path,s.expectedStack]),[['/a',['auth','tenant','<anonymous>']],['/b',['auth','tenant','admin','<anonymous>']]]);
  for(const [a,b] of [['async(req,res)=>res.json(await registry.read(op.id,req,{}))','missingHandler'],['op.transports[0].path','dynamicPath(op.transports[0].path)'],['[b,[admin]]','[b,makeGuards()]'],[',async(req,res)=>res.json(await registry.read(op.id,req,{}))','']]){const result=scan(code.replace(a,b));assert.ok(result.issues.length,b);assert.deepEqual(result.sites,[]);}
  const c={routes:sites.map(s=>({...s,aliasOf:null})),issues:[]};const mounted={contracts:[],paths:['GET /a','GET /b'],unresolved:[],runtimeSites:sites.map(s=>({at:s.allocation,transport:'GET '+s.path,stack:s.expectedStack}))};
  assert.deepEqual(compare(c,mounted).integrityErrors,[]);
  assert.match(compare(c,{...mounted,paths:[...mounted.paths,'GET /invented']}).integrityErrors.join(),/missing from source census/);
  assert.match(compare(c,{...mounted,runtimeSites:[mounted.runtimeSites[0],{...mounted.runtimeSites[1],stack:['auth','tenant','notAdmin','<anonymous>']}]}).integrityErrors.join(),/differs from runtime attachment/);
});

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
import {classify,compare} from './check-staff-surface.mjs';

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
