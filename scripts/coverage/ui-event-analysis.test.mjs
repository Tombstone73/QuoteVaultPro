import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createUiEventAnalyzer} from './ui-event-analysis.mjs';

const route={method:'POST',path:'/api/jobs/:id/run',at:'routes.ts:12',inlineEventTarget:true,handlerEvidence:{at:'service.ts:80'}};
function analyze(text,{routes=[route],files={}}={}){
  const cache=new Map();files={'client/src/view.tsx':'export {};\n'+text,...files};
  function source(f){if(!(f in files))return null;if(!cache.has(f))cache.set(f,ts.createSourceFile(f,files[f],ts.ScriptTarget.Latest,true));return cache.get(f);}
  let attr;function walk(n){if(ts.isJsxAttribute(n)&&n.name.text==='onClick')attr=n;ts.forEachChild(n,walk);}walk(source('client/src/view.tsx'));
  return createUiEventAnalyzer({source,routes})(attr);
}
const view=`import {actionHook as useAction} from './model';
function View(){const model=useAction();const call=(operation)=>model.mutate(operation);const alias=call;
return <button onClick={()=>alias('run')}/>;}`;
const model="import {useMutation as mutation} from '@tanstack/react-query';\nexport function actionHook(){return mutation({mutationFn:(operation)=>fetch(`/api/jobs/45/${operation}`,{method:'POST'})});}";
test('joins aliased callbacks and imported mutation to a unique source handler',()=>{
  const [kind,proof]=analyze(view,{files:{'client/src/model.ts':model}});
  assert.equal(kind,'ui-native-request',JSON.stringify(proof));assert.deepEqual(proof.effects,[{kind:'request',site:'client/src/model.ts:2',url:'/api/jobs/45/run',transport:'POST /api/jobs/:id/run',registration:route.at,handler:'service.ts:80'}]);
});
test('changed mutation, callback, overlapping attachment or method stays unresolved',()=>{
  for(const [v,m,r] of [[view,model.replace('fetch(', 'record(')],[view,model.replace("'POST'","'PUT'")],[view,model.replace('mutationFn:', 'onSuccess:other,mutationFn:')],[view.replace("'run'",'operation'),model],[view,model,[route,{...route,path:'/api/jobs/45/run'}]],[view.replace('()=>alias(\'run\')',"()=>{alias('run');unknown()}"),model]])assert.equal(analyze(v,{files:{'client/src/model.ts':m},routes:r})[0],'unresolved-event');
});
test('bounded higher-order calls, not callback names or nested dead code',()=>{
  assert.equal(analyze(`const save=()=>{const later=()=>fetch('/api/jobs/45/run',{method:'POST'})};const forward=cb=>cb();<button onClick={()=>forward(save)}/>`)[0],'ui-callback-no-effect');
  assert.equal(analyze(`const save=()=>{};function view(save){return <button onClick={()=>save()}/>}`)[0],'unresolved-event');
  assert.equal(analyze(`const close=()=>{}; const el=<button onClick={(e=save())=>{}}/>`)[0],'unresolved-event');
});
test('DOM event control and concrete router hook only',()=>{
  assert.equal(analyze('<button onClick={ev=>ev.stopPropagation()}/>')[0],'ui-event-control');
  assert.equal(analyze('<Widget onClick={ev=>ev.stopPropagation()}/>')[0],'unresolved-event');
  const nav="import {useLocation as loc} from 'wouter';function View(){const [,go]=loc();return <button onClick={()=>go('/orders')}/>;}";
  assert.equal(analyze(nav)[0],'ui-navigation');assert.equal(analyze(nav.replace('wouter','./other'))[0],'unresolved-event');
});
test('UI-only state requires an inert complete render, not a setter-shaped name',()=>{
  const view=`import {useState as state} from 'react';function View(){const [shown,write]=state(false);return <div><button type="button" onClick={()=>write(true)}>Open</button><span aria-expanded={shown}/></div>}`;
  assert.equal(analyze(view)[0],'ui-display-state');
  for(const changed of [view.replace('<span','<Child'),view.replace('return <div>','afterRender();return <div>'),view.replace('write(true)','write(persist())'),view.replace("'react'","'./local'")])assert.equal(analyze(changed)[0],'unresolved-event');
});
test('query refetch follows the actual queryFn, never the query key',()=>{
  const view=`import {useQuery} from '@tanstack/react-query';function View(){const {refetch:retry}=useQuery({queryKey:['/api/wrong'],queryFn:()=>fetch('/api/jobs/45/run',{method:'POST'})});return <button onClick={()=>retry()}/>}`;
  assert.equal(analyze(view)[0],'ui-native-request');assert.equal(analyze(view.replace(/,queryFn:.*?\)\}/, '}'))[0],'unresolved-event');
  assert.equal(analyze(view.replace('queryFn:','select:'))[0],'unresolved-event');
});
test('changed bindings, competing route expressions and ambiguous effects stay open',()=>{
  assert.equal(analyze(`function close(){} close=persist;<button onClick={close}/>`)[0],'unresolved-event');
  assert.equal(analyze(view.replace('const call=', 'model.mutate=other;const call='),{files:{'client/src/model.ts':model}})[0],'unresolved-event');
  assert.equal(analyze(view,{files:{'client/src/model.ts':model.replace(/fetch\(.*?\)\}/,'undefined}')}})[0],'unresolved-event');
  assert.equal(analyze(`const opts={method:'POST'};opts.method='DELETE';<button onClick={()=>fetch('/api/jobs/45/run',opts)}/>`)[0],'unresolved-event');
  const [kind,proof]=analyze(view,{files:{'client/src/model.ts':model},routes:[route,{...route,path:'?unknown',at:'other:10'}]});assert.equal(kind,'unresolved-event');assert.deepEqual(proof.partial[0].possibleOverlaps,['other:10']);
});
test('real request wrapper and routing dependencies must still match their source',()=>{
  const files={};for(const name of ['queryClient','apiConfig','apiRouting']){const file=`client/src/lib/${name}.ts`;files[file]=fs.readFileSync(new URL('../../'+file,import.meta.url),'utf8');}
  const view=`import {apiRequest as send} from '@/lib/queryClient';<button onClick={()=>send('POST','/api/jobs/45/run')}/>`;
  assert.equal(analyze(view,{files})[0],'ui-native-request');
  const selectors=[{field:'action',values:['publish'],at:'handler.ts:9'}],routes=[{...route,handlerEvidence:{...route.handlerEvidence,discriminators:selectors}}],action=view.replace("/run')","/run',{action:'publish'})");
  assert.equal(analyze(view,{routes,files})[0],'unresolved-event');assert.equal(analyze(action,{routes,files})[1].effects[0].selectors[0].value,'publish');assert.equal(analyze(action.replace('publish','retire'),{routes,files})[0],'unresolved-event');
  for(const [key,before,after] of [['queryClient','await apiFetch(url','await apiFetch("/api/unrelated"'],['apiConfig','return apiUrl(path)','return apiUrl("/api/unrelated")']]){const f=`client/src/lib/${key}.ts`;assert.equal(analyze(view,{files:{...files,[f]:files[f].replace(before,after)}})[0],'unresolved-event');}
});

test('application event corpus (opt-in; does not rewrite evidence)',{skip:!process.env.CENSUS_EVENT_CORPUS},async t=>{
  const {census}=await import('./staff-surface.mjs'),{normalRegistration,compare,linkUi}=await import('./check-staff-surface.mjs');
  const c=census(fileURLToPath(new URL('../../',import.meta.url)),new Map(),{semantic:true}),mounted=normalRegistration(),{rows}=compare(c,mounted),ui=linkUi(c.ui,rows,mounted),events=ui.filter(r=>r[1]==='event'),counts={};
  for(const [kind] of events)counts[kind]=(counts[kind]??0)+1;
  assert.equal(events.length,c.ui.filter(r=>r[0]==='event').length);t.diagnostic(JSON.stringify({total:events.length,counts,partial:events.filter(r=>r[0]==='unresolved-event'&&r.at(-1)[1].partial?.some(e=>e.kind==='request')).length,unresolvedUi:ui.filter(r=>r[0].startsWith('unresolved-')).length}));
});

test('staff checker links event proofs only to a unique observed registration',async()=>{
  const {census}=await import('./staff-surface.mjs'),{linkUi,compare}=await import('./check-staff-surface.mjs');
  const root=fileURLToPath(new URL('../../',import.meta.url)),client='client/src/pages/home.tsx',server='server/index.ts',key='POST /api/jobs/:id/run';
  const native=`app.post('/api/jobs/:id/run',(req,res)=>res.json({ok:true}));\napp.post('/api/changed',unknownHandler);`;
  const handlers=`import {useMutation} from '@tanstack/react-query';function View(){const m=useMutation({mutationFn:()=>fetch('/api/jobs/45/run',{method:'POST'})});return <><button onClick={()=>m.mutate()}/><button onClick={()=>m.mutate('x',{onSuccess:other})}/><button onClick={()=>fetch('/api/changed',{method:'POST'})}/><button onClick={()=>{}}/></>}`;
  const c=census(root,new Map([[server,native],[client,handlers]]),{semantic:true}),events=c.ui.filter(s=>s[0]==='event'&&s[1].startsWith(client+':'));
  const mounted={paths:[key,'POST /api/changed'],contracts:[],unresolved:[],runtimeSites:[{transport:key,at:server+':1',stack:['<anonymous>']}]},{rows}=compare(c,mounted);
  const results=linkUi(events,rows,mounted);assert.deepEqual(results.map(r=>r[0]),['ui-native-request','unresolved-event','unresolved-event','ui-callback-no-effect']);
  assert.equal(results[1].at(-1)[1].partial[0].registration,server+':1');
  for(const changed of [{...mounted,runtimeSites:[]},{...mounted,runtimeSites:[{...mounted.runtimeSites[0],at:server+':9'}]},{...mounted,paths:[...mounted.paths,'POST /api/jobs/45/run']},undefined])assert.equal(linkUi(events,rows,changed)[0][0],'unresolved-event');
});
