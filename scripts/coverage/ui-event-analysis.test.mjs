import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {createUiEventAnalyzer} from './ui-event-analysis.mjs';

const route={method:'POST',path:'/api/jobs/:id/run',at:'routes.ts:12',inlineEventTarget:true,handlerEvidence:{at:'service.ts:80'}};
function analyze(text,{routes=[route],files={},event='onClick',first=false}={}){
  const cache=new Map();files={'client/src/view.tsx':'export {};\n'+text,...files};
  function source(f){if(!(f in files))return null;if(!cache.has(f))cache.set(f,ts.createSourceFile(f,files[f],ts.ScriptTarget.Latest,true));return cache.get(f);}
  let attr;function walk(n){if(ts.isJsxAttribute(n)&&n.name.text===event&&(!first||!attr))attr=n;ts.forEachChild(n,walk);}walk(source('client/src/view.tsx'));
  return createUiEventAnalyzer({source,routes,clientFiles:Object.keys(files)})(attr);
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
test('wrapper provenance follows the actual forwarded prop and refuses overrides and escape',()=>{
  const v=`import {Box as B} from './controls';<B onClick={e=>e.stopPropagation()}/>`;
  const box=`function Inner({onClick:cb}){return <button onClick={cb}/>};export function Box({...rest}){return <Inner {...rest}/>}`;
  const opts=s=>({files:{'client/src/controls.tsx':s}});
  assert.equal(analyze(v,opts(box))[0],'ui-event-control');
  for(const bad of [box.replace('return <button','cb(fake);return <button'),box.replace('onClick={cb}','onClick={other}'),box.replace('{...rest}/>','{...rest} onClick={other}/>')])assert.equal(analyze(v,opts(bad))[0],'unresolved-event');
});
test('private component callback instances must all close; exported or spread owners stay open',()=>{
  const component=`function Row({command:run}){return <button onClick={run}/>}`;
  const invocation=`<Row command={()=>fetch('/api/jobs/45/run',{method:'POST'})}/>`;
  assert.equal(analyze(component+invocation)[0],'ui-native-request');
  for(const v of ['export '+component+invocation,component+invocation+'; <Row command={other}/>',component+invocation.replace('command=', '{...unknown} command=')])assert.equal(analyze(v)[0],'unresolved-event');
});
test('exported callbacks join concrete aliased JSX owners but remain open-world',()=>{
  const child=`export function Widget({save:run}){return <button onClick={run}/>}`,parent=`import {Widget as W} from './view';export const Form=()=> <W save={()=>fetch('/api/jobs/45/run',{method:'POST'})}/>`;
  const run=s=>analyze(child,{files:{'client/src/owner.tsx':s}});const [status,p]=run(parent);assert.equal(status,'unresolved-event');assert.ok(p.ownership.some(e=>e.kind==='rendered-callback-owner'&&e.closedWorld===false));assert.ok(p.ownership.some(e=>e.kind==='possible-request'&&e.via.some(v=>v.includes('owner.tsx'))));
  for(const s of [parent.replace('./view','./unrelated'),parent.replace('save=', '{...hidden} save='),parent.replace('save=', 'other=')])assert.ok(!run(s)[1].ownership.some(e=>e.kind==='possible-request'));
});
test('state consumer graph preserves later payloads and effects rather than excluding a draft edit',()=>{
  const closed=`import {useState,useEffect} from 'react';function Panel(){const [shown,set]=useState(false);const [draft,edit]=useState('');return <><button onClick={()=>set(true)}/><dialog open={shown}><input value={draft} onChange={e=>edit(e.currentTarget.value)}/></dialog></>}`;
  for(const event of ['onClick','onChange'])assert.equal(analyze(closed,{event})[0],'ui-display-state');
  const changed=closed.replace('return <>',`useEffect(()=>{fetch('/api/jobs/45/run',{method:'POST',body:JSON.stringify({draft})})},[draft]);return <>`);
  const [status,proof]=analyze(changed,{event:'onChange'});assert.equal(status,'unresolved-event');const reads=proof.ownership.find(e=>e.kind==='react-state-target').consumers;assert.ok(reads.some(e=>e.detail==='JSON.stringify'));assert.ok(reads.some(e=>e.detail==='useEffect'));
});
test('form submit follows validated owner but cannot ignore a resolver, watch or changed target',()=>{
  const v=`import {useForm} from 'react-hook-form';function View(){const f=useForm();return <form onSubmit={f.handleSubmit(data=>fetch('/api/jobs/45/run',{method:'POST',body:data}))}/>} `;
  const run=s=>analyze(s,{event:'onSubmit'});const [status,p]=run(v);assert.equal(status,'ui-native-request');assert.equal(p.effects[0].payload.outcome,'not witnessed');
  for(const s of [v.replace('useForm()','useForm({resolver:remote})'),v.replace('return <form','f.watch(sync);return <form'),v.replace('fetch(', 'other('),v.replace('react-hook-form','other')])assert.equal(run(s)[0],'unresolved-event');
});
test('form field and focus owners are recorded without claiming a business outcome',()=>{
  const v=`import {Controller,useForm} from 'react-hook-form';function V(){const f=useForm();return <Controller name="amount" control={f.control} render={({field:item})=><input onChange={e=>item.onChange(e.target.value)}/>}/>} `;
  const [status,p]=analyze(v,{event:'onChange'});assert.equal(status,'unresolved-event');assert.equal(p.ownership.find(e=>e.kind==='controlled-form-field').field,'amount');assert.ok(!analyze(v.replace('react-hook-form','other'),{event:'onChange'})[1].ownership.some(e=>e.kind==='controlled-form-field'));
  const focus=`import {useRef} from 'react';function V(){const ref=useRef(null);return <><input ref={ref} onFocus={save}/><button onClick={()=>ref.current?.focus()}/></>}`;
  const [k,proof]=analyze(focus);assert.equal(k,'unresolved-event');assert.equal(proof.ownership.find(e=>e.kind==='focus-ref').targets[0].tag,'input');
});
test('invalid-submit callback is an alternative, not unconditional request proof',()=>{
  const request="()=>fetch('/api/jobs/45/run',{method:'POST'})";
  for(const callbacks of [`()=>{},${request}`,`${request},()=>{}`]){
    const s=`import {useForm} from 'react-hook-form';function V(){const f=useForm();return <form onSubmit={f.handleSubmit(${callbacks})}/>}`;
    const [kind,proof]=analyze(s,{event:'onSubmit'});assert.equal(kind,'unresolved-event');assert.ok(proof.ownership.some(e=>e.kind==='possible-request'));
  }
});
test('staff adjust-inventory field gestures retain form, submit and field-specific consumers only',()=>{
  const source=fs.readFileSync(new URL('../../client/src/components/AdjustInventoryForm.tsx',import.meta.url),'utf8');
  const edge=(src,first)=>{const [kind,proof]=analyze(src,{event:'onValueChange',first});assert.equal(kind,'unresolved-event');return proof.ownership.find(e=>e.kind==='form-field-write');};
  for(const [first,field] of [[true,'adjustmentMode'],[false,'reason']]){
    const e=edge(source,first);assert.equal(e.field,field);assert.equal(e.outcome,'not witnessed');assert.deepEqual(new Set(e.consumers.map(c=>c.kind)),new Set(['watch','getValues','handleSubmit']));
  }
  for(const changed of [source.replace('"react-hook-form"','"./other"'),source.replace('form.setValue("reason"','form.setValue(dynamic'),source.replace('const reason =','form.setValue = other; const reason =')])assert.equal(edge(changed,false),undefined);
});
test('conditional requests retain candidates, not credit; dead nested callbacks do not become effects',()=>{
  const v="function V({id,ready}){return <button onClick={()=>{if(ready)fetch(`/api/jobs/${id}/run`,{method:'POST',body:id});const later=()=>fetch('/api/dead');}}/>}";
  const [k,p]=analyze(v);assert.equal(k,'unresolved-event');const sites=p.ownership.filter(e=>e.kind==='possible-request');assert.equal(sites.length,1);assert.equal(sites[0].urlPattern,'/api/jobs/{dynamic}/run');assert.equal(sites[0].candidates[0].registration,route.at);assert.ok(sites[0].body);
  assert.ok(!analyze(v.replace('if(ready)','if(false)'))[1].ownership.some(e=>e.kind==='possible-request'));
});
test('DOM event control and concrete router hook only',()=>{
  assert.equal(analyze('<button onClick={ev=>ev.stopPropagation()}/>')[0],'ui-event-control');
  assert.equal(analyze('<Widget onClick={ev=>ev.stopPropagation()}/>')[0],'unresolved-event');
  const nav="import {useLocation as loc} from 'wouter';function View(){const [,go]=loc();return <button onClick={()=>go('/orders')}/>;}";
  assert.equal(analyze(nav)[0],'ui-navigation');assert.equal(analyze(nav.replace('wouter','./other'))[0],'unresolved-event');
  const browser=`<button onClick={()=>window.location.assign('/orders?sort=date')}/>`;assert.equal(analyze(browser)[0],'ui-navigation');assert.equal(analyze(browser.replace("'/orders?sort=date'","'/api/orders'"))[0],'unresolved-event');assert.equal(analyze('const window=other;'+browser)[0],'unresolved-event');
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
  const open=events.filter(r=>r[0]==='unresolved-event'),facts=r=>r.at(-1)[1].ownership??[],owners={},targets=new Set();let attached=0,body=0;
  for(const r of open){const f=facts(r);for(const k of new Set(f.map(e=>e.kind)))owners[k]=(owners[k]??0)+1;const bindings=f.filter(e=>e.confirmedAttachment);if(bindings.length)attached++;if(bindings.some(e=>e.body))body++;for(const b of bindings)targets.add(b.candidates[0].transport+' @ '+b.confirmedAttachment);}
  const substantive=open.filter(r=>facts(r).some(e=>e.kind!=='forwarded-control'));
  assert.equal(events.length,c.ui.filter(r=>r[0]==='event').length);t.diagnostic(JSON.stringify({uiSites:ui.length,total:events.length,counts,openWithHandlerOrConsumer:substantive.length,openWithoutHandlerOrConsumer:open.filter(r=>!facts(r).some(e=>e.kind!=='forwarded-control')).length,owners,attachedEvents:attached,attachedPayloadEvents:body,distinctAttachments:targets.size,unresolvedUi:ui.filter(r=>r[0].startsWith('unresolved-')).length}));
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
