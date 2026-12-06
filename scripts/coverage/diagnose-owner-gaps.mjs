// Offline diagnostic only. No producer imports, mount, database, or evidence writes.
import fs from 'node:fs';
import {pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';

const group=(map,key,value)=>{if(!map.has(key))map.set(key,[]);map.get(key).push(value);};
const counts=map=>Object.fromEntries([...map].map(([key,items])=>[key,items.length]));
const site=(transport,at)=>`${transport} @ ${at}`;
const proofCategories=new Set(['source contains native registry call: target, validation, result or persistence not proven','source-resolved wrapper dispatch edge; verify dominance, response and effect','selector observed, successful effect or authority unverified','transaction scenario witnessed, other variants or authority unverified']);

export function diagnose(records,surface){
  const [header,...entries]=records, routes=new Map(), failures=new Map(), aliases=new Map(), semantics=new Map(), classes=new Map(), gestures=new Map(), uiKinds=new Map();
  for(const {route:r} of entries)if(r){const key=site(r.transport,r.at);assert(!routes.has(key),`duplicate ${key}`);routes.set(key,r);}
  assert.equal(routes.size,header.nativeOccurrences);
  for(const row of surface){if(row[0]!=='route'||row[2]!=='alias')continue;
    const [,transport,,at,why]=row,prefix='same path-array registration and handler as ';assert(why.startsWith(prefix));
    // Companion snapshot line numbers drift. Require both exact transports at
    // the same unique strict registration in the same source file.
    const matches=[...routes.values()].filter(r=>r.transport===transport&&r.at.replace(/:\d+$/,'')===at.replace(/:\d+$/,'')&&routes.has(site(why.slice(prefix.length),r.at)));
    if(matches.length===1)aliases.set(site(transport,matches[0].at),site(why.slice(prefix.length),matches[0].at));
  }
  const gestureEvidence=new Map(),gesturesByOperation=new Map(),contractFailures=new Map(),bindingCandidates=[];
  for(const {rawGap,ui} of entries){if(rawGap){
    const match=/^declared but no verified handler -> native dispatch: (.+) -> (.+) @ (.+)$/.exec(rawGap), absent=/^(?:unknown|business-candidate) without normal contract: (.+) @ (.+)$/.exec(rawGap);
    assert(match||absent,`unrecognized failure: ${rawGap}`);
    const key=match?site(match[1],match[3]):site(absent[1],absent[2]),r=routes.get(key);assert(r,`orphan ${rawGap}`);
    if(match){assert(r.unprovenContracts.includes(match[2]));group(contractFailures,match[2],key);}else assert(!r.declared.length);
    group(failures,key,rawGap);
  }else if(ui){group(uiKinds,ui[0],ui);if(ui[0]==='unresolved-event'){
    const label=`${ui[2]} ${ui[3]}.${ui[4]}`,edges=ui.at(-1)?.[1]?.ownership??[],ids=new Set();group(gestures,ui[4],label);
    const requests=edges.filter(e=>e.kind==='possible-request'),attached=requests.filter(e=>e.confirmedAttachment);
    for(const e of attached){const c=e.candidates.find(c=>c.registration===e.confirmedAttachment);assert(c);const route=routes.get(site(c.transport,c.registration));assert(route);for(const id of route.semanticIds)ids.add(id);}
    for(const id of ids)group(gesturesByOperation,id,label);
    group(gestureEvidence,attached.length?'attached request; gesture outcome unresolved':requests.length?'candidate request only':edges.some(e=>e.kind!=='forwarded-control')?'owner or consumer only':'no substantive owner recorded',label);
  }}}
  assert.equal([...failures.values()].flat().length,header.strictRouteFailures);
  assert.equal([...uiKinds.values()].reduce((n,v)=>n+v.length,0),header.unresolvedUi);
  const open=[...routes].filter(([,r])=>!['verified dispatch','reviewed non-business or nonstaff transport','platform actor, not tenant grant'].includes(r.category)||r.unprovenContracts.length);
  assert.equal(open.length,header.normalizedOpenSites);
  assert(entries.every(e=>!e.httpScenario||e.httpScenario.passed===true),'failed/unknown scenario: inspect actual counterexample before classifying');
  const aliasGroups=new Map(),categoryGroups=new Map();let noSemanticId=0;
  for(const [key,r] of open){for(const id of new Set(r.semanticIds))group(semantics,id,key);if(!r.semanticIds.length)noSemanticId++;
    if(r.category==='missing staff contract binding')bindingCandidates.push({site:key,semanticIds:r.semanticIds,configuredOnly:!!r.configuredMount});
    group(categoryGroups,r.category,key);if(aliases.has(key))group(aliasGroups,aliases.get(key),key);
    // A missing declaration is observable on this mount; it is not a counterexample
    // to behavioral parity. A possible bypass likewise is not a demonstrated bypass.
    group(classes,proofCategories.has(r.category)?'proof-only finding':'unresolved',key);
  }
  const examples=map=>Object.fromEntries([...map].map(([k,v])=>[k,v[0]]));
  return {summary:{strictRouteFailures:header.strictRouteFailures,rawGapSites:failures.size,normalizedOpenSites:open.length,
    distinctUnprovenDeclaredContracts:contractFailures.size,distinctSemanticOperations:semantics.size,withoutSemanticId:noSemanticId,semanticSiteMemberships:[...semantics.values()].reduce((n,v)=>n+v.length,0),
    explicitOpenAliases:[...aliasGroups.values()].flat().length,aliasRegistrations:aliasGroups.size,unresolvedUi:header.unresolvedUi,
    gestureEvidence:counts(gestureEvidence),topGestures:Object.fromEntries(Object.entries(counts(gestures)).sort((a,b)=>b[1]-a[1]).slice(0,8)),uiKinds:counts(uiKinds),routeFindings:{'demonstrated behavioral mismatch':0,...counts(classes)},categories:counts(categoryGroups),
    categoryExamples:examples(categoryGroups),gestureExamples:examples(gestureEvidence),bindingCandidates},operations:Object.fromEntries(semantics),contracts:Object.fromEntries(contractFailures),aliases:Object.fromEntries(aliasGroups),failures:Object.fromEntries(failures),gestureCounts:counts(gestures),gestures:Object.fromEntries(gestures),gesturesByOperation:Object.fromEntries(gesturesByOperation),findings:Object.fromEntries(classes)};
}
export function savedDiagnosis(){const load=name=>fs.readFileSync(new URL(name,import.meta.url),'utf8').trimEnd().split(/\r?\n/).map(line=>JSON.parse(line));return diagnose(load('./strict-owner-gaps.evidence.jsonl'),load('./staff-surface.evidence.jsonl'));}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){const report=savedDiagnosis();console.log(JSON.stringify(process.argv.includes('--details')?report:report.summary,null,2));}
