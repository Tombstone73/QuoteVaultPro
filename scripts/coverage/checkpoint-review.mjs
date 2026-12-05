import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url)), file='scripts/coverage/native-intents.evidence.jsonl';
const parse=s=>s.trim().split('\n').map(JSON.parse);
const checkpoint='61e224b03';
const before=parse(execFileSync('git',['show',`${checkpoint}:${file}`],{cwd:root,encoding:'utf8',maxBuffer:16_000_000})).flatMap(row=>row.unmapped??[]).filter(r=>r.disposition==='unresolved');
const after=parse(fs.readFileSync(new URL('./native-intents.evidence.jsonl',import.meta.url),'utf8'));
const byOwnerKey=new Map();
for(const row of after){
  for(const n of row.native??(typeof row.unmapped==='object'?[row.unmapped]:[])){
    const key=n.at.split(':')[0]+'#'+n.transport;
    const result={at:n.at,transport:n.transport,review:row.semanticId??n.disposition};
    byOwnerKey.set(key,[...(byOwnerKey.get(key)??[]),result]);
  }
}
const reviews=before.map(r=>{
  let current=byOwnerKey.get(r.nativeOwner+'#'+r.transport);
  if(!current && r.transport.includes('?path')){
    const keys=r.nativeOwner.endsWith('/materialsImportExport.routes.ts')?['GET /api/admin/data/materials/template.csv','GET /api/admin/data/materials/demo.csv','GET /api/admin/data/materials/field-guide.txt']:r.nativeOwner.endsWith('/fulfillment.routes.ts')?['POST /api/fulfillment/orders/:orderId/confirm-delivery','POST /api/fulfillment/orders/:orderId/archive-completed']:[];
    const values=keys.map(k=>byOwnerKey.get(r.nativeOwner+'#'+k));
    if(values.length && values.every(Boolean))current=values.flat();
  }
  return {checkpointAt:r.at,transport:r.transport,current:current??[],status:!current?'not matched; review required':current.some(v=>v.review==='unresolved')?'unresolved':current.some(v=>/^(conditional |classified,)/.test(v.review))?'classified, further review':'classified'};
});
const prior=parse(execFileSync('git',['show','bfdfffd72:scripts/coverage/checkpoint-review.evidence.jsonl'],{cwd:root,encoding:'utf8'}));
const historical=prior.filter(r=>r.status==='classified, further review').map(r=>reviews.find(now=>now.checkpointAt===r.checkpointAt&&now.transport===r.transport));
const summary={checkpoint,inventoryDigest:after[0].inventoryDigest,cohort:reviews.length,historicalAmbiguous:historical.length,resolvedHistoricalAmbiguous:historical.filter(r=>r?.status==='classified').length,status:Object.fromEntries([...new Set(reviews.map(r=>r.status))].map(s=>[s,reviews.filter(r=>r.status===s).length]))};
console.log(JSON.stringify(summary));
if(process.argv.includes('--write-evidence'))fs.writeFileSync(new URL('./checkpoint-review.evidence.jsonl',import.meta.url),[summary,...reviews].map(r=>JSON.stringify(r)).join('\n')+'\n');
if(reviews.length!==221||historical.length!==27||summary.resolvedHistoricalAmbiguous!==27||reviews.some(r=>r.status==='unresolved'||!r.current.length))process.exitCode=1;
