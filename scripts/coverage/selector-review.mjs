import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import {census} from './staff-surface.mjs';
import {semanticInventory,checkSemantic} from './semantic-inventory.mjs';
import {compare,normalRegistration,semanticDispatchCoverage} from './check-staff-surface.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url)), checkpoint='393f6bdf4';
const before=execFileSync('git',['show',checkpoint+':scripts/coverage/native-intents.evidence.jsonl'],{cwd:root,encoding:'utf8',maxBuffer:32_000_000}).trim().split('\n').map(JSON.parse).flatMap(r=>typeof r.unmapped==='object'?[r.unmapped]:[]).filter(r=>r.disposition==='unresolved');
const source=census(root,new Map(),{semantic:true}),inventory=semanticInventory(source),live=normalRegistration();
const {rows,errors,integrityErrors}=compare(source,live),semantic=semanticDispatchCoverage(inventory,rows);
const {inventoryDigest}=checkSemantic(inventory,null,'write');
const historical=before.map(r=>{const native=inventory.operations.filter(op=>op.native.some(n=>n.transport===r.transport&&n.at.split(':')[0]===r.nativeOwner));const remainder=inventory.remainder.find(x=>x.nativeOwner===r.nativeOwner&&x.transport===r.transport);return {owner:r.nativeOwner,transport:r.transport,semanticIds:native.map(o=>o.semanticId),at:native.flatMap(o=>o.native.filter(n=>n.transport===r.transport).map(n=>n.at)).at(0)??remainder?.at,otherDisposition:remainder?.disposition,unmatched:!native.length&&!remainder};});
const key=r=>`${r.method} ${r.path}`;
function observedBranch(id,sample){
  if(!sample.observedId)return false;
  if(sample.path==='/api/production/runs/:runId/transition')return id===`production.runs.transition.${sample.body.action}`&&sample.observedId===`production.runs.${sample.body.action}`;
  if(sample.path==='/api/customer-portal-onboarding/actions')return ({enable_companies:'crm.portal_onboarding.enable_companies',suspend_portal_users:'crm.portal_onboarding.suspend_users'})[sample.body.action]===id;
  return inventory.operations.filter(op=>op.native.some(n=>n.transport===key(sample))).length===1;
}
const groups={};
for(const rec of semantic.records.filter(r=>r.status!=='all native sites verified')){
  const group=groups[rec.owner]??={};
  for(const site of rec.sites.filter(s=>!s.verified)){
    const r=rows.find(r=>r.key===site.transport&&r.at===site.at);
    const obs=live.selectors.filter(x=>key(x)===site.transport&&observedBranch(rec.semanticId,x));
    const gap=!r?.live?'not observed in this mount':!r.declared.length?'native action without registered transport':obs.length?'selector observed, success/authority not proven':r.declared.length>1?'shared URL requires individual selectors':'verify native target, actor, and result';
    (group[gap]??=[]).push({id:rec.semanticId,transport:site.transport,at:site.at,declared:r?.declared??[]});
  }
}
const extra=live.paths.filter(k=>!source.routes.some(s=>key(s)===k));
const reverse=errors.filter(e=>e.startsWith('contract without')||e.startsWith('contract has no')||e.includes('platform transport'));
const authorityGaps=live.selectors.filter(r=>r.comparedId&&![403,404].includes(r.registryStatus));
const summary={checkpoint,inventoryDigest,cohort:historical.length,classified:historical.filter(r=>r.semanticIds.length||r.otherDisposition&&r.otherDisposition!=='unresolved').length,selectors:live.selectors.length,dispatchObserved:live.selectors.filter(r=>r.observedId).length,preDispatchDenials:live.selectors.filter(r=>!r.observedId).length,authorityGaps,unresolvedCurrent:inventory.remainder.filter(r=>r.disposition==='unresolved').length,sourceIssues:source.issues,runtimeOnly:[...new Set(extra)],canonicalSnapshotPublishable:!integrityErrors.length&&!inventory.errors.length,reverseGaps:reverse,ownerGapCounts:Object.fromEntries(Object.entries(groups).map(([k,v])=>[k,Object.fromEntries(Object.entries(v).map(([label,sites])=>[label,new Set(sites.map(s=>s.id)).size]))]))};
summary.semanticCoverage=semantic.summary;
summary.computedAttachments=source.routes.filter(r=>r.allocation).length;
const report=[summary,...historical.map(h=>({historical:h})),...live.selectors.map(s=>({selector:s})),...source.routes.filter(r=>r.allocation).map(r=>({computedMount:{transport:key(r),allocation:r.allocation,attachment:r.at,guards:r.guards,runtime:live.runtimeSites.filter(s=>s.at===r.allocation&&s.transport===key(r))}})),...extra.map(transport=>({runtimeOnly:transport,sites:live.runtimeSites.filter(r=>r.transport===transport),remedy:'independently resolve computed registrar before assigning intent or parity'})),...Object.entries(groups).map(([owner,failures])=>({owner,failures})),...inventory.remainder.filter(r=>r.disposition==='unresolved').map(r=>({unclassified:r}))].map(r=>JSON.stringify(r)).join('\n')+'\n';
const dest=new URL('./selector-review.evidence.jsonl',import.meta.url);
if(process.argv.includes('--write-evidence'))fs.writeFileSync(dest,report);else if(!fs.existsSync(dest)||fs.readFileSync(dest,'utf8').replaceAll('\r\n','\n')!==report)process.exitCode=1;
console.log(JSON.stringify({...summary,ownerGapCounts:undefined,runtimeOnly:summary.runtimeOnly.length,reverseGaps:reverse.length},null,2));
if(historical.length!==60||summary.classified!==60||!summary.canonicalSnapshotPublishable||authorityGaps.length)process.exitCode=1;
