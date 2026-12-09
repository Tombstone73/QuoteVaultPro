import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {nativeSiteSourceDigest} from './native-site-source.mjs';
import {checkSemantic} from './semantic-inventory.mjs';

const root=fileURLToPath(new URL('../../',import.meta.url));
const selector=(params={},query={},body={})=>({params,query,body});
const title=selector({reportId:'$ownerReport'},{},{title:'Reviewed'});
// Expected assertions, not evidence. Every one must be produced by the fresh run;
// there is no public strict-mode path to load a supplied or previously saved manifest.
const cases=[
  ['reports.receivables.inspect','GET /api/reports/accounts-receivable','reports.accounts_receivable','owner','read',selector({},{customerId:'$includedCustomer',page:'1',pageSize:'1',sortBy:'invoiceNumber',sortDir:'desc'})],
  ['reports.saved.edit','PATCH /api/ai-reports/:reportId','reports.saved_update','member','denial',title],
  ['reports.saved.edit','PATCH /api/ai-reports/:reportId','reports.saved_update','owner','persisted-write',title],
  ['purchasing.vendors.inspect','GET /api/vendors/:id','vendors.detail','owner','read',selector({id:'$vendor'})],
  ['purchasing.vendors.edit','PATCH /api/vendors/:id','vendors.edit','owner','persisted-write',selector({id:'$vendor'},{},{phone:'5550101010'})],
  ['billing.reminders.update_settings','PUT /api/invoices/reminder-settings','invoices.replaceReminderSettings','owner','persisted-write',selector({},{},{enabled:false,maxReminders:2})],
  ['billing.reminders.settings','GET /api/invoices/reminder-settings','invoices.reminderSettings','owner','read',selector()],
  ['production.job_status.list','GET /api/settings/job-statuses','jobs.statuses.list','owner','read',selector()],
  ['production.job_status.create','POST /api/settings/job-statuses','jobs.statuses.create','owner','persisted-write',selector({},{},{key:'press_ready',label:'Ready for press',position:3,badgeVariant:'secondary',isDefault:false})],
  ['production.job_status.edit','PATCH /api/settings/job-statuses/:id','jobs.statuses.update','owner','persisted-write',selector({id:'$jobStatus'},{},{label:'Ready for finishing',position:2})],
  ['production.job_status.delete','DELETE /api/settings/job-statuses/:id','jobs.statuses.delete','owner','persisted-write',selector({id:'$jobStatus'})],
  ...['set_quantity','add_quantity','subtract_quantity'].map(adjustmentMode=>['inventory.stock.adjust','POST /api/materials/:id/adjust','inventory.adjust','owner','persisted-write',selector({id:'$stockItem'},{},{adjustmentMode,quantity:2.5,reason:'miscount',notes:'Cycle count'})]),
  ['purchasing.orders.record_cost','POST /api/purchase-orders/:id/actual-costs','purchase_orders.actual_cost','owner','persisted-write',selector({id:'$costOrder'},{},{expectedVersion:0,charge:'freight',total:'12.35',final:true,reason:'Carrier statement',reference:'FRT-42',date:'2025-03-07'})],
  ['inventory.csv.list_imports','GET /api/admin/data/materials/imports','materials.listImports','owner','read',selector()],
  ['inventory.csv.import_detail','GET /api/admin/data/materials/imports/:batchId','materials.getImport','owner','read',selector({batchId:'$importBatch'})],
  ['imports.staged.inspect','GET /api/import/jobs/:id','importJobs.read','owner','read',selector({id:'$customerImportJob'})],
  ...['release','start','pause','complete','cancel'].map(action=>[`production.runs.transition.${action}`,'POST /api/production/runs/:runId/transition',`production.runs.${action}`,'owner','persisted-write',selector({runId:'$productionRun'},{},{action,reason:'Fixture review'})]),
  ...['owner','member'].map(role=>['reports.dashboard.summary','GET /api/dashboard/summary','reports.dashboard.summary',role,'read',selector()]),
  ['reports.dashboard.work_value','GET /api/dashboard/work-value','reports.dashboard.work_value','owner','read',selector({},{status:'new',search:'Window banner',page:'1'})],
  ['reports.dashboard.low_inventory','GET /api/dashboard/low-inventory','reports.dashboard.low_inventory','member','read',selector({},{limit:'1'})],
];
function one(values,message){assert.equal(values.length,1,message);return values[0];}

// Parsing is separate for adversarial fixtures. The checker calls only freshNativeSiteProof.
export function validateNativeSiteEnvelope(envelope,{inventory,inventoryDigest,mounted,sourceDigest,challenge}){
  for(const [k,v] of Object.entries({challenge,inventoryDigest,sourceDigest})){
    assert.match(v,/^[\da-f]{64}$/);assert.equal(envelope[k],v,`stale witness ${k}`);
  }
  assert.equal(checkSemantic(inventory,null,'write').inventoryDigest,inventoryDigest,'inventory provenance');
  assert.equal(envelope.rows.length,cases.length,'missing or extra native observations');
  return cases.map(([semanticId,transport,operation,role,behavior,selector])=>{
    const observed=one(envelope.rows.filter(w=>w.transport===transport&&w.operation===operation&&w.role===role&&w.behavior===behavior&&(operation!=='inventory.adjust'||w.selector.body.adjustmentMode===selector.body.adjustmentMode)),'missing or duplicate scoped observation: '+operation);
    const {at}=observed;assert.deepEqual(observed,{at,transport,operation,role,behavior,selector},'unexpected selector or extra witness fields');
    const branch=semanticId.startsWith('production.runs.transition.');
    const site=one(inventory.operations.flatMap(o=>o.native.filter(n=>n.at===at&&n.transport===transport&&(!branch||o.semanticId===semanticId)).map(n=>({o,n}))), 'ambiguous native inventory site');
    if(branch)assert.ok(site.n.handler?.discriminators?.some(d=>d.field==='action'&&d.values.includes(selector.body.action)),'missing native action discriminator');
    assert.equal(site.o.semanticId,semanticId,'incorrect native branch');assert.ok(!site.n.aliasOf,'alias not exercised');
    one(mounted.paths.filter(p=>p===transport),'nonunique normal mount');
    // Router-local allocations may omit a mount prefix. The full path above and
    // independently observed source location must both match, not a suffix alone.
    one(mounted.runtimeSites.filter(s=>s.at===at&&(s.transport===transport||s.transport===transport.replace(' /api/',' /'))),'native registrar source mismatch');
    one(mounted.contracts.filter(c=>c.id===operation&&c.kind===(behavior==='read'?'read':'protected')&&c.transports.some(t=>`${t.method} ${t.path}`===transport)),'operation not mounted at this branch');
    return {semanticId,at,transport,operation,role,behavior,selector,sourceDigest,inventoryDigest};
  });
}

export function freshNativeSiteProof({inventory,inventoryDigest,mounted,sourceBefore}){
  const sourceDigest=nativeSiteSourceDigest(), challenge=randomBytes(32).toString('hex');
  if(sourceBefore!==undefined)assert.equal(sourceDigest,sourceBefore,'source changed during strict census');
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>/^(path|systemroot|comspec|temp|tmp|home|userprofile|lang|appdata|localappdata)$/i.test(k)));
  const child=spawnSync(process.execPath,['scripts/coverage/run-native-site-witnesses.mjs','--strict-challenge',challenge,inventoryDigest],{cwd:root,env,encoding:'utf8',maxBuffer:4_000_000});
  if(child.error||child.status!==0)throw Error(`Disposable PG witness failed: ${child.error??child.stderr??child.status}`);
  assert.equal(nativeSiteSourceDigest(),sourceDigest,'source changed between mount and witness');
  return validateNativeSiteEnvelope(JSON.parse(child.stdout),{inventory,inventoryDigest,mounted,sourceDigest,challenge});
}
