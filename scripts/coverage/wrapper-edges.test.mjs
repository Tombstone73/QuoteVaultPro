import assert from 'node:assert/strict';
import test from 'node:test';
import ts from 'typescript';
import {nativeProxyTracer} from './native-proxy.mjs';
import {wrapperEdges} from './wrapper-edges.mjs';

test('named imported decorator binds request, input, output and lexical delegate; rejects fallback, shadow and projection mutations',()=>{
  const route=`import {wrap} from './helpers';import {staffOperationsFor} from '../operations';function mount(app){const ops=staffOperationsFor(app);app.get('/x/:id',auth,tenant,wrap(ops,'x.detail'));}`;
  const helper=`import {staffActorFromRequest as actor} from '../operations';export const wrap=(ops,id)=>(async(req,res)=>{const a=actor(req);const input={id:req.params.id};const result=await ops.read(id,a,input);return res.json({data:result});});`;
  function run(body){const sf=(file,src)=>ts.createSourceFile(file,src,ts.ScriptTarget.Latest,true);const root=sf('server/routes/fixture.ts',route),scope=root.statements.at(-1),h=scope.body.statements.at(-1).expression.arguments.at(-1);const load=p=>{assert.equal(p,'server/routes/helpers.ts');return sf(p,body);};return {proof:nativeProxyTracer(scope,'app',new Map([['wrap',['server/routes/helpers','wrap']],['staffOperationsFor',['server/operations','staffOperationsFor']]]),load)(h),trace:wrapperEdges(scope,'app',load)(h)};}
  const base=run(helper);assert.deepEqual(base.proof.map(p=>[p.id,p.actor,p.inputShape,p.projection]),[['x.detail','staffActorFromRequest(request)','{id:request.params.id}','{data:$result}']]);assert.ok(base.proof[0].via.some(v=>v.includes('server/routes/helpers.ts')));assert.equal(base.trace.edges[0].actor,'server/operations#staffActorFromRequest($request)');
  for(const [a,b] of [['actor(req)','req.body.actor'],['ops.read(id,a,input)','(req.query.raw?storage.read(input):ops.read(id,a,input))'],['{data:result}','{data:result,private:true}'],['const a=actor(req);','const actor=()=>req.body.actor;const a=actor(req);'],['const input={id:req.params.id};','const input=storage.write(req.body);']])assert.deepEqual(run(helper.replace(a,b)).proof,[],b);
  assert.notEqual(run(helper.replace('req.params.id','req.body.id')).proof[0].inputShape,base.proof[0].inputShape);
});
