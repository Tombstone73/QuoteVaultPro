import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { census } from './staff-surface.mjs';
import {compositionSource} from './composition-source.mjs';
import {expectedAttachmentStack} from './attachment-stack.mjs';
import {reviewedExclusions} from './strict-owner-gap.mjs';
import {mountedUiEvent} from './ui-event-analysis.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export function normalRegistration({testDirectMount=false} = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|systemroot|windir|temp|tmp|home|userprofile)$/i.test(k)));
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/coverage/mounted-operations.ts', ...(testDirectMount ? ['--test-direct-mount'] : [])], {
    cwd:root, encoding:'utf8', timeout:180000, maxBuffer:8_000_000,
    env:{...env, NODE_ENV:'test', AUTH_PROVIDER:'standard', DATABASE_URL:'postgres://unused:unused@127.0.0.1:1/census', SESSION_SECRET:'offline-census-only', DOTENV_CONFIG_PATH:'__nonexistent_census_env__'},
  });
  const json = result.stdout?.split(/\r?\n/).find(s => s.startsWith('CENSUS_RESULT '));
  if (result.status !== 0 || !json) throw Error(`normal registration failed: ${result.error ?? result.stderr ?? result.status}`);
  return JSON.parse(json.slice(14));
}

export function classify(r) {
  if (r.path.includes('?') && !r.path.endsWith(':id?')) return ['unknown', 'unresolved path expression'];
  if (r.refusal) return ['disabled', 'handler only returns a fixed refusal: '+r.refusal];
  if (r.aliasOf) return ['alias', 'same path-array registration and handler as ' + r.aliasOf];
  if (r.at.includes('/platform.ts:')) {
    const roles = r.guards.includes('requirePlatformAdminOr404') ? 'platform administrator' : r.guards.includes('requirePlatformOperatorOr404') ? 'platform administrator or developer' : null;
    return roles ? ['platform-only', `fresh DB platform flag required: ${roles}; tenant roles do not confer authority`] : ['unknown','platform bootstrap or reauthentication: no tenant role inferred'];
  }
  if (r.at.includes('epsCallback.routes') || /\/(?:webhook|callback)$/.test(r.path) || r.guards.includes('bridgeAuth')) return ['callback', 'provider callback path, EPS registrar or bridge agent authentication'];
  if(r.developmentOnly&&r.guards.includes('tenantContext')&&r.handlerEvidence?.literalCalls.includes('ops.read(customerLinkageDiagnostic.id)'))return ['business-candidate','DEV only: tenant context and current staff actor passed to scoped customer-linkage diagnostic; not exercised by standard mount'];
  if (/\/(?:localAuth|replitAuth)\.ts:|\/(?:auth\.routes|platform|mcpBugReports\.routes)\.ts:/.test(r.at) || ['*','/api/health','/objects/health'].includes(r.path)) return ['infra', 'auth, platform, protocol, diagnostics, health or preflight registrar'];
  if (r.at.includes('/portal.routes.ts:') && (r.guards.includes('authorizeStaffPreviewPayment') || r.guards.includes('...portalPricingPreviewMiddlewares') || (r.method==='GET' && r.guards.includes('denyStaffPreviewMutations')))) return ['unknown', 'portal context permits a staff-preview branch; actor-specific business equivalence unreviewed'];
  if (/^\/api\/(?:portal\/proof\/|guest\/|shared\/reports\/)/.test(r.path) || r.guards.some(g=>/portalContext|\.\.\.portal(?:Payment|PricingPreview)?Middlewares/.test(g)) || /\/(?:invites|customerPortalInvitePublic\.routes)\.ts:/.test(r.at)) return ['external', 'portal context, token endpoint or public invite registrar'];
  if (/\/(?:developerPortalImpersonation\.routes|assistantExecution\.routes|assistant\.routes)\.ts:/.test(r.at)) return ['infra', 'diagnostic impersonation or Assistant conversation/review transport; not the underlying tenant action'];
  if (r.guards.some(g => /tenantContext|isAuthenticated|assertInternalUser|requireOrg/.test(g))) return ['business-candidate', 'authenticated native route; semantic equivalence and eligibility not inferred'];
  return ['unknown', 'no reviewed exclusion or recognized staff guard'];
}

const key = r => `${r.method} ${r.path}`;
export function nativeBranchMatches(r,p){
  if(['products.edit_variant','products.edit_option'].includes(p.id))return !!p.literals?.['change.kind']&&p.literals['change.kind']==={POST:'create',PATCH:'update',DELETE:'delete'}[r.method];
  if(p.id==='products.edit_override')return r.method==='POST'&&['save','disable','toggle'].includes(p.literals?.['change.kind'])&&r.path.endsWith('/override/'+p.literals['change.kind']);
  return true;
}
// Transportless projections must have observed, one-hop leaves. Never use a
// composition or its own registration as an HTTP witness for another node.
export function compositionFailures(source,mounted,sourceEvidence){
  const trace=mounted.compositionTrace??{edges:{},staff:{},errors:[]},errors=[...trace.errors];
  const contracts=new Map(mounted.contracts.map(c=>[c.id,c]));
  const expected=sourceEvidence??(mounted.compositionTrace?compositionSource():{edges:{},errors:[]});errors.push(...expected.errors);
  for(const c of mounted.contracts.filter(c=>!c.transports?.length)){
    const deps=trace.edges[c.id];
    if(c.kind!=='read'||!deps?.length){errors.push(`contract has no native transport or independently traced composition: ${c.id}`);continue;}
    if(!expected.edges[c.id]?.length||JSON.stringify([...deps].sort())!==JSON.stringify([...expected.edges[c.id]].sort()))errors.push(`composition dependency trace differs from source: ${c.id}`);
    for(const dep of deps){const leaf=contracts.get(dep);
      if(!leaf||leaf.kind!=='read'||!leaf.transports?.length||Object.hasOwn(trace.edges,dep)){errors.push(`missing or circular composition dependency: ${c.id} -> ${dep}`);continue;}
      const witness=trace.staff[dep]?.some(k=>leaf.transports.some(t=>key(t)===k)&&mounted.paths.filter(p=>p===k).length===1&&source.routes.some(r=>key(r)===k&&r.guards.some(g=>/isAuthenticated/.test(g))&&r.guards.some(g=>/tenantContext/.test(g))));
      if(!witness)errors.push(`no independent mounted staff witness: ${c.id} -> ${dep}`);
    }
  }
  for(const id of Object.keys(trace.edges))if(!contracts.has(id)||contracts.get(id).transports?.length)errors.push(`composition trace is not bound to installed projection: ${id}`);
  for(const id of Object.keys(expected.edges))if(!Object.hasOwn(trace.edges,id))errors.push(`source composition not observed: ${id}`);
  return errors;
}
export function compare(c, mounted, exclusions=new Map()) {
  const staticKeys = new Set(c.routes.map(key)), live = new Set(mounted.paths), owners = new Map(), errors = [...c.issues, ...mounted.unresolved,...compositionFailures(c,mounted)];
  const kinds = new Map(mounted.contracts.map(op=>[op.id,op.kind]));
  for(const sample of mounted.selectors??[])if(sample.comparedId&&![403,404].includes(sample.registryStatus)) errors.push(`HTTP denies ${sample.role} but registry denial not established: ${sample.path} -> ${sample.comparedId}`);
  for (const op of mounted.contracts) {
    for (const t of op.transports ?? []) {
      const k = key(t);
      if (!staticKeys.has(k) || !live.has(k)) errors.push(`contract without confirmed native mount: ${op.id} -> ${k}`);
      // Opening the selector is not dispatch of the browser's chosen org. The
      // route still needs its independent source-pinned disposition below.
      if (t.kind==='attended-selector' && op.id==='organization.openMembershipSelector' && k==='POST /api/me/active-org') continue;
      owners.set(k,[...(owners.get(k) ?? []),op.id]);
    }
  }
  for (const k of live) if (!staticKeys.has(k)) errors.push(`mounted but missing from source census: ${k}`);
  for(const row of c.routes.filter(r=>r.allocation)){const sites=(mounted.runtimeSites??[]).filter(s=>s.at===row.allocation&&s.transport===key(row));if(sites.length!==1||!sites[0].stack.length||sites[0].stack.length!==row.guards.length+1||row.expectedStack&&JSON.stringify(sites[0].stack)!==JSON.stringify(expectedAttachmentStack(row.expectedStack)))errors.push(`computed source handler differs from runtime attachment: ${key(row)} @ ${row.allocation}`);}
  for(const w of mounted.httpReadParity??[])if(!w.passed || !owners.get(w.transport)?.includes(w.id))errors.push(`HTTP vs gateway fixture failed: ${w.transport} -> ${w.id}: ${w.error??'unbound operation'}`);
  const rows = c.routes.map(r => {
    const k = key(r), declared = owners.get(k) ?? (r.aliasOf && owners.get(r.aliasOf)) ?? [];
    const proof = (r.proxy ?? []).filter(p=>declared.includes(p.id) && p.kind===kinds.get(p.id) && live.has(k) && mounted.paths.filter(path=>path===k).length===1 && !r.at.includes('/platform.ts:') && r.guards.some(g=>g==='isAuthenticated'||g.endsWith('.isAuthenticated')) && r.guards.some(g=>g==='tenantContext'||g.endsWith('.tenantContext')) && nativeBranchMatches(r,p));
    const paired=(mounted.httpReadParity??[]).filter(w=>w.transport===k&&w.passed&&w.variant==='single'&&declared.length===1&&declared[0]===w.id&&kinds.get(w.id)==='read'&&mounted.paths.filter(path=>path===k).length===1&&staticKeys.has(k)&&!r.at.includes('/platform.ts:'));
    for(const w of paired)proof.push({id:w.id,kind:'read',via:['paired HTTP + application.dispatch',w.fixture],paired:true});
    const ids = [...new Set(proof.map(p=>p.id))];
    let [category, why] = classify(r);
    const disposition=exclusions.get(r.at+'#'+k);
    if(disposition&&!declared.length&&['unknown','business-candidate'].includes(category)){category='reviewed-nonbusiness';why=disposition;}
    if (r.at.includes('/platform.ts:'))for(const id of declared){const w=mounted.platformAuthority?.find(w=>w.transport===k&&w.id===id),e=r.handlerEvidence;
      if(!w||!live.has(k)||kinds.get(id)!==w.kind||!r.guards.includes(w.role==='admin'?'requirePlatformAdminOr404':'requirePlatformOperatorOr404')||r.guards.includes('requireStepUp')!==w.stepUp||![...e?.calls??[],...e?.literalCalls??[]].includes(w.selector))errors.push(`tenant registry declares platform transport without separate platform-authority proof: ${k} -> ${id}`);
    }
    if (ids.length && ['business-candidate','unknown'].includes(category)) { category='verified-proxy'; why='mounted handler dispatches the declared ID on the native per-app registry'; }
    return {key:k, category, why, at:r.at, live:live.has(k), ids, declared, proof, wrapperFlow:r.wrapperFlow, guards:r.guards.join(', ')};
  });
  const integrityErrors = [...errors];
  for (const r of rows) {
    for(const id of r.declared) if(!r.ids.includes(id)) errors.push(`declared but no verified handler -> native dispatch: ${r.key} -> ${id} @ ${r.at}`);
    if (!r.declared.length && ['unknown','business-candidate'].includes(r.category)) errors.push(`${r.category} without normal contract: ${r.key} @ ${r.at}`);
  }
  return {rows, errors, integrityErrors};
}

export function linkUi(ui, rows, mounted) {
  const normalize = s => s.replace(/:[\w]+/g, ':param');
  const index = new Map();
  for (const r of rows) { const k=normalize(r.key); index.set(k,[...new Set([...(index.get(k) ?? []), r.key])]); }
  return ui.map(site => {
    const [kind,,fn,transport] = site;
    if (kind === 'page') return ['navigation', ...site];
    if (kind === 'event') {const proof=mountedUiEvent(site[5],rows,mounted);return [proof[0],...site.slice(0,5),proof];}
    if(kind==='spread'&&site[3])return [site[3][0],...site];
    if(kind==='call'&&site[6])return [site[6][0],...site]; // constituent requests are independently resolved or fail
    if(kind==='link'&&fn==='href'&&/^(['"])(?:\/(?!\/|api(?:\/|\b))|#)[^'"]*\1$/.test(transport))return ['navigation-href',...site];
    if (kind === 'api-reference') return ['path-reference',...site];
    if (kind !== 'call' || !transport) return [kind === 'call' && /^use/.test(fn) ? 'unresolved-hook' : 'unresolved-'+kind,...site];
    const matches = index.get(normalize(transport)) ?? [];
    return [matches.length === 1 ? 'transport-reference' : 'unresolved-transport',matches,...site];
  });
}

// The denominator comes solely from the handler/UI census. A shared URL with
// multiple body actions is not branch proof; never fan one dispatch out to N IDs.
export function semanticDispatchCoverage(inventory, rows) {
  const site=n=>n.at+'#'+n.transport, intentsBySite=new Map();
  for(const op of inventory.operations)for(const n of op.native){const k=site(n);if(!intentsBySite.has(k))intentsBySite.set(k,new Set());intentsBySite.get(k).add(op.semanticId);}
  const mounted=new Map(rows.map(r=>[r.at+'#'+r.key,r]));
  const records=inventory.operations.map(op=>{
    const sites=op.native.map(n=>{const k=site(n),r=mounted.get(k);return {transport:n.transport,at:n.at,dispatchIds:r?.ids??[],verified:intentsBySite.get(k).size===1 && r?.ids.length===1 && r.declared.length===1};});
    return {semanticId:op.semanticId,owner:op.owner,status:sites.every(s=>s.verified)?'all native sites verified':sites.some(s=>s.verified)?'some native sites verified':'unverified',sites};
  });
  return {records,summary:{inventoriedSemanticIds:records.length,verifiedSemanticIds:records.filter(r=>r.status==='all native sites verified').length,partiallyVerifiedSemanticIds:records.filter(r=>r.status==='some native sites verified').length,unmappedSemanticOccurrences:inventory.remainder.length}};
}

async function main() {
  const c = census(root,new Map(),{semantic:true});
  let mounted;
  try { mounted = normalRegistration(); }
  catch (e) {
    // Never turn a failed mount into zero contracts or silently lose the independent evidence.
    console.error(e.message);
    mounted = {contracts:[], paths:[], unresolved:['NORMAL MOUNT FAILED: contract coverage unavailable']};
  }
  const {semanticInventory,checkSemantic}=await import('./semantic-inventory.mjs');
  const inventory=semanticInventory(c),{rows,errors,integrityErrors}=compare(c,mounted,reviewedExclusions(inventory)),ui=linkUi(c.ui,rows,mounted),semantics=semanticDispatchCoverage(inventory,rows);
  const {inventoryDigest,evidence:intentReport}=checkSemantic(inventory,null,'write');
  semantics.summary.inventoryDigest=inventoryDigest;
  semantics.summary.unverifiedByOwner={};
  for(const r of semantics.records)if(r.status!=='all native sites verified')semantics.summary.unverifiedByOwner[r.owner]=(semantics.summary.unverifiedByOwner[r.owner]??0)+1;
  integrityErrors.push(...inventory.errors);errors.push(...inventory.errors);
  const counts = values => Object.fromEntries([...new Set(values)].sort().map(v => [v,values.filter(x=>x===v).length]));
  const mountOK = !mounted.unresolved.includes('NORMAL MOUNT FAILED: contract coverage unavailable');
  if(mountOK&&!process.argv.includes('--check-drift')){
    const {freshNativeSiteProof}=await import('./native-site-proof.mjs');
    try{
      const observed=freshNativeSiteProof({inventory,inventoryDigest,mounted});
      for(const w of observed)console.log(JSON.stringify({transactionWitness:w}));
    }catch(error){errors.push(`transaction parity unavailable: ${error.message}`);console.error(errors.at(-1));}
  }
  const summary = {occurrences:rows.length, distinctTransports:new Set(rows.map(r=>r.key)).size, liveTransports:mountOK ? new Set(mounted.paths).size : null, declaredContracts:mountOK ? mounted.contracts.length : null, verifiedProxyTransports:mountOK ? new Set(rows.filter(r=>r.ids.length).map(r=>r.key)).size : null, distinctStaffCandidateTransports:new Set(rows.filter(r=>['unknown','business-candidate','verified-proxy'].includes(r.category)).map(r=>r.key)).size, routeClasses:counts(rows.map(r=>r.category)), uiSites:counts(c.ui.map(r=>r[0])), uiClasses:counts(ui.map(r=>r[0])), routeCheckFailures:errors.length};
  summary.inventoryDigest=inventoryDigest;
  summary.unresolvedUiSites=ui.filter(r=>r[0].startsWith('unresolved-')).length;
  summary.unresolvedEventsWithRequestCandidates=ui.filter(r=>r[0]==='unresolved-event'&&r.at(-1)?.[1]?.partial?.some(e=>e.kind==='request')).length;
  summary.pairedHttpReadCases=(mounted.httpReadParity??[]).filter(w=>w.passed).length;
  summary.pairedUniqueSiteTransports=rows.filter(r=>r.proof.some(p=>p.paired)).length;
  summary.tracedCompositions=mountOK?Object.keys(mounted.compositionTrace.edges).length:null;
  summary.tracedCompositionLeaves=mountOK?Object.keys(mounted.compositionTrace.staff).length:null;
  console.log(JSON.stringify(summary,null,2));
  console.log(JSON.stringify(mountOK?semantics.summary:{semanticDispatchCoverage:null}));
  const semanticReport=[JSON.stringify(mountOK?semantics.summary:{semanticDispatchCoverage:null}),...semantics.records.map(r=>JSON.stringify(r))].join('\n')+'\n';
  const semanticDest=new URL('./semantic-dispatch.evidence.jsonl',import.meta.url);
  const report = [JSON.stringify(summary),...(mounted.httpReadParity??[]).map(w=>JSON.stringify(['http-vs-gateway',w])),...Object.entries(mounted.compositionTrace?.edges??{}).map(([id,deps])=>JSON.stringify(['composition',id,deps.map(dep=>[dep,mounted.compositionTrace.staff[dep]])])), ...rows.map(r => JSON.stringify(['route',r.key,r.category,r.at,r.why,r.guards,mountOK ? r.live : null,r.ids,r.declared,r.proof])), ...mounted.contracts.map(op=>JSON.stringify(['contract',op])), ...c.middleware.map(r=>JSON.stringify(['middleware',...r])), ...ui.map(r=>JSON.stringify(['ui',...r])), ...errors.map(e=>JSON.stringify(['gap',e]))].join('\n')+'\n';
  const dest = new URL('./staff-surface.evidence.jsonl',import.meta.url);
  for(const [file,content] of [[new URL('./native-intents.evidence.jsonl',import.meta.url),intentReport],[semanticDest,semanticReport],[dest,report]]){
    if(process.argv.includes('--write-evidence')&&mountOK&&!integrityErrors.length){const tmp=new URL(file.href+'.'+process.pid+'.tmp');fs.writeFileSync(tmp,content);fs.renameSync(tmp,file);}
    else if(!fs.existsSync(file)||fs.readFileSync(file,'utf8').replaceAll('\r\n','\n')!==content){console.error('Evidence drift: '+file.pathname);process.exitCode=1;}
  }
  const blocking = process.argv.includes('--check-drift') ? integrityErrors : errors;
  if (blocking.length) {console.error(blocking.slice(0,8).join('\n')); process.exitCode=1;}
  if (!process.argv.includes('--check-drift') && ui.some(r=>r[0].startsWith('unresolved-'))) {
    console.error('Unresolved UI evidence remains; see uiClasses and individual source locations.'); process.exitCode=1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error=>{console.error(error);process.exitCode=1;});
