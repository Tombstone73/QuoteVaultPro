import assert from 'node:assert/strict';
import test from 'node:test';
import express from 'express';
import { z } from 'zod';
import { staffOperationsFor, defineStaffRead } from '../../server/operations';
import { census } from './staff-surface.mjs';
import { compare, linkUi, normalRegistration } from './check-staff-surface.mjs';
import { expressTransports } from './express-transports.mjs';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

test('direct mount bypass and stale normal registration fail in opposite directions', () => {
  const app = express(), router = express.Router();
  const registry = staffOperationsFor(app);
  const fixture = (id:string,path:string) => defineStaffRead({id,transports:[{method:'GET',path}],description:id,
    input:z.object({}).strict(),available:()=>true,authorize:()=>{},read:()=>({})});
  registry.register(fixture('sample.read','/api/sample'));
  registry.register(fixture('sample.retired','/api/retired'));
  router.get('/sample', (_req,res)=>res.end());
  router.post(['/bypass','/alias'], (_req,res)=>res.end()); // actual unregistered transport
  app.use('/api',router);
  const source = `const router=express.Router(); router.get('/sample',isAuthenticated,handle); router.post(['/bypass','/alias'],isAuthenticated,handle); app.use('/api',router);`;
  const native = census(fileURLToPath(new URL('../../',import.meta.url)),new Map([['server/index.ts',source]]));
  const {rows,errors} = compare(native,{...expressTransports(app),contracts:registry.coverage()});
  assert.deepEqual(errors,[`contract without confirmed native mount: sample.retired -> GET /api/retired`,`declared but no verified handler -> native dispatch: GET /api/sample -> sample.read @ server/index.ts:1`,`business-candidate without normal contract: POST /api/bypass @ server/index.ts:1`]);
  assert.equal(rows.find(r=>r.key==='POST /api/alias').category,'alias');
  assert.deepEqual(rows.find(r=>r.key==='GET /api/sample').ids,[]);
  assert.deepEqual(linkUi([['call','client.ts:2','apiRequest','POST /api/bypass']],rows)[0].slice(0,2),['transport-reference',['POST /api/bypass']]);
});

test('registered variant writers lose all proxy credit when only their native handler calls revert to direct storage', async(t)=>{
  const root=fileURLToPath(new URL('../../',import.meta.url)), file='server/routes/products.routes.ts';
  const source=readFileSync(new URL('../../'+file,import.meta.url),'utf8');
  const {registerProductRoutes}=await import('../../server/routes/products.routes');
  const app=express(), gate=(_req:unknown,_res:unknown,next:()=>void)=>next();
  registerProductRoutes(app,{isAuthenticated:gate,isAdmin:gate,isAdminOrOwner:gate,requireOrgOwnerAdmin:gate,tenantContext:gate});
  const contracts=staffOperationsFor(app).coverage().filter(c=>c.id==='products.edit_variant').map(op=>({...op,kind:staffOperationsFor(app).kindOf(op.id)}));
  assert.equal(contracts.length,1);
  const mounted={...expressTransports(app),contracts};
  const checks=(src:string)=>{
    const native=census(root,new Map([[file,src]]));
    return compare(native,mounted).rows.filter(r=>r.declared.includes('products.edit_variant'));
  };
  const valid=checks(source);
  assert.equal(valid.length,3);
  assert.ok(valid.every(r=>r.ids.includes('products.edit_variant')&&r.proof.some(p=>p.via.some(v=>v.includes('writeProduct')))));
  const wrongBranch=checks(source.replace("change:{kind:'update',variantId:req.params.id,fields}","change:{kind:'delete',variantId:req.params.id,fields}"));
  assert.deepEqual(wrongBranch.filter(r=>r.ids.length===0).map(r=>r.key),['PATCH /api/products/:productId/variants/:id']);
  const mutated=source.replace(/writeProduct\(req,'products\.edit_variant',\{[^\n;]*?kind:'(create|update|delete)'[^\n;]*?\}\)/g,(_s,kind)=>`storage.${kind}ProductVariant(req.body)`);
  const bypass=checks(mutated);
  assert.equal(bypass.length,3);
  assert.ok(bypass.every(row=>row.live && row.declared.length===1 && !row.ids.length));
  const {db}=await import('../../server/db');
  const tx=Object.freeze({});
  t.mock.method(db,'transaction',async (work:Function)=>work(tx));
  const observed=t.mock.method(staffOperationsFor(app),'execute'); // call through, not a replacement gateway
  for (const {method,path} of contracts[0].transports) {
    const route=app._router.stack.find((s:any)=>s.route?.path===path && s.route.methods[method.toLowerCase()]).route;
    const res:any={status(){return this;},json(){return this;}};
    await route.stack.at(-1).handle({user:{id:'actor'},organizationId:'org',actorOrgRole:'member',params:{id:'variant',productId:'product'},get:()=>null,body:{}},res);
  }
  assert.deepEqual(observed.mock.calls.map(c=>[c.arguments[0],(c.arguments[2] as any).change.kind,c.arguments[3]===tx]),[['products.edit_variant','create',true],['products.edit_variant','update',true],['products.edit_variant','delete',true]]);
});

test('every mounted platform management route denies org owner without current DB platform flags',async(t)=>{
  const {registerPlatformRoutes}=await import('../../server/routes/platform'),{db}=await import('../../server/db');
  const app=express();staffOperationsFor(app).useMembershipCheck((await import('../../server/operations/currentStaffMembership')).hasCurrentStaffMembership);registerPlatformRoutes(app);
  const {platformAuthority}=await import('./platform-authority');const receipts=await platformAuthority(app);assert.equal(receipts.length,16);
  const denied=t.mock.method(db,'select',()=>({from:()=>({where:()=>({limit:async()=>[{admin:false,developer:false,accountType:'INTERNAL_USER',role:'employee'}]})})}));
  const routes=app._router.stack.find((s:any)=>s.handle?.stack)?.handle.stack.filter((s:any)=>s.route).map((s:any)=>s.route);
  assert.ok(routes.length>=20);
  for(const route of routes){
    if(['/bootstrap-admin','/reauth'].includes(route.path))continue;
    const gate=route.stack[0].handle;
    let status=0,advanced=false;
    await gate({user:{id:'tenant-owner',role:'owner',isPlatformAdmin:true},orgRole:'owner',isAuthenticated:()=>true},{status(n:number){status=n;return this;},json(){}},()=>{advanced=true;});
    assert.equal(status,404,route.path);assert.equal(advanced,false);
  }
  assert.equal(denied.mock.callCount(),routes.length-2);
  assert.equal(staffOperationsFor(app).coverage().length,receipts.length);
});

test('real pricing and knowledge factories: registry calls through to tenant-scoped repository or input rejection',async(t)=>{
  const {registerPricingRoutes}=await import('../../server/routes/pricing.routes');
  const {registerAiKnowledgeRoutes}=await import('../../server/routes/aiKnowledge.routes');
  const {SharedRepository}=await import('../../server/storage/shared.repo');
  const {DrizzleAssistantKnowledgeRepository}=await import('../../server/storage/assistantKnowledge.repo');
  const {db}=await import('../../server/db');
  const app=express(),gate=(_req:any,_res:any,next:()=>void)=>next();
  registerPricingRoutes(app,{isAuthenticated:gate,tenantContext:gate,isAdmin:gate});
  registerAiKnowledgeRoutes(app,{isAuthenticated:gate,tenantContext:gate,requireOrgOwnerAdmin:gate});
  const registry=staffOperationsFor(app),observed=t.mock.method(registry,'read');
  const repo=t.mock.method(SharedRepository.prototype,'getPricingFormulaById',async()=>({id:'formula-probe'}));
  const docs=t.mock.method(DrizzleAssistantKnowledgeRepository.prototype,'listDocuments',async()=>[]);
  const status=t.mock.method(DrizzleAssistantKnowledgeRepository.prototype,'status',async()=>({count:0}));
  const membership=t.mock.method(db,'select',()=>({from:()=>({where:()=>({limit:async()=>[{role:'owner'}]})})}));
  async function get(path:string,params:object,query:object,role='member'){
    const route=app._router.stack.find((s:any)=>s.route?.path===path&&s.route.methods.get).route;
    const response:any={code:200,status(code:number){this.code=code;return this;},json(body:unknown){this.body=body;return this;}};
    await route.stack.at(-1).handle({params,query,get:()=>null,user:{id:'actor'},organizationId:'org',actorOrgRole:role},response);return response;
  }
  const found=await get('/api/pricing-formulas/:id',{id:'formula-probe'},{});
  assert.deepEqual(found.body,{id:'formula-probe'});assert.deepEqual(repo.mock.calls[0].arguments,['org','formula-probe']);
  const rejected=await get('/api/ai/knowledge/search',{},{q:''});
  assert.ok(rejected.code>=400);assert.deepEqual(observed.mock.calls.map(c=>[c.arguments[0],c.arguments[1].organizationId,c.arguments[2]]),[['pricing.inspect_formula','org',{id:'formula-probe'}],['knowledge.search','org',{q:''}]]);
  const allowed=await get('/api/ai/knowledge',{}, {},'owner');
  assert.equal(allowed.code,200);assert.deepEqual(allowed.body,{data:[],status:{count:0}});
  assert.deepEqual(docs.mock.calls[0].arguments,[{organizationId:'org'}]);
  assert.deepEqual(status.mock.calls[0].arguments,['org']);assert.ok(membership.mock.callCount()>0);
  assert.equal(observed.mock.calls[2].arguments[0],'knowledge.list');
});

test('upstream stock and quote reads preserve operational facts without retired prices or payer accounts',async()=>{
  const {httpReadParity}=await import('./http-read-parity');
  const {registerRoutes}=await import('../../server/routes');
  const app=express();await registerRoutes(app);
  for(const id of ['inventory.lowStock','quotes.admin_list']){
    const [result]=await httpReadParity(app,id);assert.equal(result.passed,true,result.error);
  }
});

test('paired HTTP proof rejects identical JSON from bypass and gateway-only projection drift',async(t)=>{
  const {httpReadParity}=await import('./http-read-parity');
  const {registerRoutes}=await import('../../server/routes');
  const {AccountingRepository}=await import('../../server/storage/accounting.repo');
  const app=express();await registerRoutes(app);
  const path='/api/purchase-orders/:id/payments',id='purchase_orders.payments';
  const probe=async()=>{const [r]=await httpReadParity(app,id);return r;};
  assert.equal((await probe()).passed,true);
  const layer=app._router.stack.find((s:any)=>s.route?.path===path&&s.route.methods.get).route.stack.at(-1);
  const bypass=t.mock.method(layer,'handle',async(req:any,res:any)=>res.json({success:true,data:await new AccountingRepository().getPurchaseOrderPayments(req.organizationId,req.params.id)}));
  assert.equal((await probe()).passed,false);bypass.mock.restore();
  const reg=staffOperationsFor(app),original=reg.readWithReceipt.bind(reg);
  const changed=t.mock.method(reg,'readWithReceipt',async(...args:Parameters<typeof original>)=>({...await original(...args),data:{different:true}}));
  assert.equal((await probe()).passed,false);changed.mock.restore();
});

test('paired scenarios reject a swapped delegate, omitted owner gate and raw browser projection on the gateway',async(t)=>{
  const {httpReadParity}=await import('./http-read-parity');
  const {registerRoutes}=await import('../../server/routes');
  const app=express();await registerRoutes(app);
  const probe=async(id:string)=>(await httpReadParity(app,id))[0];
  const stack=(path:string)=>app._router.stack.find((s:any)=>s.route?.path===path&&s.route.methods.get).route.stack;
  const reg=staffOperationsFor(app),read=reg.read.bind(reg),receipt=reg.readWithReceipt.bind(reg);
  for(const id of ['customers.contacts','timeline.audit_logs','media.list'])assert.equal((await probe(id)).passed,true,id);
  const swapped=t.mock.method(reg,'read',async(...a:Parameters<typeof read>)=>read(a[0]==='customers.contacts'?'customers.notes':a[0],a[1],a[2]));
  assert.equal((await probe('customers.contacts')).passed,false);swapped.mock.restore();
  const guard=stack('/api/audit-logs').at(-2);const bypass=t.mock.method(guard,'handle',(_req:any,_res:any,next:()=>void)=>next());
  assert.equal((await probe('timeline.audit_logs')).passed,false);bypass.mock.restore();
  const leaked=t.mock.method(reg,'readWithReceipt',async(...a:Parameters<typeof receipt>)=>{const out=await receipt(...a);return {...out,data:(out.data as any[]).map(v=>({...v,url:'https://example.invalid/private'}))};});
  assert.equal((await probe('media.list')).passed,false);leaked.mock.restore();
});

test('ordinary full application detects extra Express endpoint with untouched gateway and registry', () => {
  const native=census(fileURLToPath(new URL('../../',import.meta.url)));
  const mounted=normalRegistration({testDirectMount:true});
  assert.ok(mounted.contracts.length>0,'must exercise the real application registration');
  const {integrityErrors}=compare(native,mounted);
  assert.ok(integrityErrors.includes('mounted but missing from source census: POST /api/census-direct-mount-probe'));
});
