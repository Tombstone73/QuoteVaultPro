// Normalize only rows already inspected by the independent semantic census.
// An unregistered business handler is a binding gap, not necessarily missing domain logic.
const nonStaff=new Set(['fixed refusal','machine-authenticated local agent','provider OAuth callback','public bearer report retrieval','developer fixture; conditional nonproduction','event transport subscription','public portal onboarding','guest-token invoice access or payment','OAuth handoff or consent protocol','one-time token-bound platform bootstrap; not an organization role','password reauthentication; no platform role granted','token-bound customer proof viewer or response','invitation token holder; not a staff invitation-management action','provider-signed payment observation','customer-identity scoped legacy portal handler','CORS transport negotiation','EPS callback refusal; no payment posting','OIDC session lifecycle','local identity, invitation password or session lifecycle','authenticated identity or password self-service','OAuth resource discovery or scoped MCP transport','Assistant conversation transport, not underlying native action','Assistant review lifecycle, not underlying native action','customer mutation; staff preview denied']);
for(const reason of ['guarded deprecated production write; authorized request still refused','compatibility acknowledgement after scoped line lookup; no artwork finalized','local authentication configuration or sign-in redirect','host and timestamp object-serving probe','application environment health probe'])nonStaff.add(reason);
nonStaff.add('source-pinned attended transfer');
nonStaff.add('source-pinned attended organization scope selection');
nonStaff.add('source-pinned credential receipt redemption');
nonStaff.add('source-pinned private input capture');
nonStaff.add('source-pinned customer checkout; staff preview denied');
nonStaff.add('source-pinned object byte delivery');
nonStaff.add('source-pinned staff checkout telemetry');
nonStaff.add('source-pinned traveler dialog telemetry');
nonStaff.add('authenticated organization-scoped legacy screenshot byte delivery');
export function reviewedExclusions(inventory){const result=new Map();for(const row of inventory.remainder)if(nonStaff.has(row.disposition))result.set(row.at+'#'+row.transport,row.disposition);return result;}
export function ownerGaps(inventory,rows,ui,mounted,tx=[]){
  const bySite=new Map(),out=[],group={},strict=new Set(),site=(at,k)=>at+'#'+k;
  for(const op of inventory.operations)for(const n of op.native){const k=site(n.at,n.transport);if(!bySite.has(k))bySite.set(k,[]);bySite.get(k).push({id:op.semanticId,owner:op.owner,n});}
  const rem=new Map(inventory.remainder.map(r=>[site(r.at,r.transport),r]));
  for(const r of rows){const k=site(r.at,r.key),ops=bySite.get(k)??[],other=rem.get(k),pg=tx.filter(w=>w.transport===r.key),inspected=(mounted.selectors??[]).filter(s=>`${s.method} ${s.path}`===r.key);
    const labels=[];
    if(!r.live)labels.push('conditional mount not exercised');
    if(!ops.length&&nonStaff.has(other?.disposition))labels.push('reviewed non-business or nonstaff transport');
    else if(r.category==='platform-only')labels.push('platform actor, not tenant grant');
    else if(!ops.length&&r.category==='alias')labels.push('same-handler alias; inspect primary binding');
    else if(!r.live&&ops.some(o=>o.id==='organization.diagnostics.customer_linkage')&&r.why?.startsWith('DEV only:'))labels.push('conditional DEV tenant diagnostic; standard mount cannot prove dispatch');
    else if(!r.declared.length){
      if(ops.length)labels.push('missing staff contract binding');
      else if(!other||other.disposition==='unresolved')labels.push('unclassified handler; investigate before assigning work');
      else labels.push('conditional or equivalence review');
    }else if(r.ids.length!==r.declared.length||ops.length>1){
      if(pg.length)labels.push('transaction scenario witnessed, other variants or authority unverified');
      else if(inspected.some(s=>s.observedId))labels.push('selector observed, successful effect or authority unverified');
      else if(r.declared.length>1||ops.length>1)labels.push('shared route requires separate branch proof');
      else {const handler=ops[0]?.n.handler??other?.handler;
        if(handler?.calls.some(s=>/^(?:registry|operations|ops|staffOps)\.(?:read|execute)$/.test(s)))labels.push('source contains native registry call: target, validation, result or persistence not proven');
        else if(handler?.calls.some(s=>/^(?:storage\.|db\.(insert|update|delete)|\w+(?:Service|Repository)\.)/.test(s)))labels.push('inspect direct native service path for possible bypass');
        else {const edges=(r.wrapperFlow?.edges??[]).filter(e=>e.actor==='server/operations#staffActorFromRequest($request)'&&e.method!=='preview'&&r.declared.includes(e.id.startsWith('"')?JSON.parse(e.id):null));
          if(edges.length)labels.push('source-resolved wrapper dispatch edge; verify dominance, response and effect');
          else labels.push('resolve wrapper then prove native effect');}}
    }else if(!ops.length)labels.push('semantic join unresolved');
    else labels.push('verified dispatch');
    const category=labels.at(-1),owners=[...new Set(ops.map(o=>o.owner))];if(!owners.length)owners.push(r.at.split('/').at(-1).split(':')[0]);
    const record={transport:r.key,at:r.at,owners,category,conditions:labels.slice(0,-1),semanticIds:ops.map(o=>o.id),declared:r.declared,verified:r.ids,handlerEvidence:ops[0]?.n.witness??ops[0]?.n.handler?.calls??other?.handler?.calls??[],disposition:other?.disposition,guards:r.guards,ui:[...new Set(ops.flatMap(o=>o.n.ui.map(u=>u.at)))],unprovenContracts:r.declared.filter(id=>!r.ids.includes(id)),transactionScenarios:pg};
    if(r.wrapperFlow&&r.declared.length&&!r.ids.length)record.wrapperFlow=r.wrapperFlow;
    out.push(record);for(const owner of owners){group[owner]??={};group[owner][category]=(group[owner][category]??0)+1;}
    if(!['verified dispatch','reviewed non-business or nonstaff transport','platform actor, not tenant grant'].includes(category)||r.ids.length!==r.declared.length)strict.add(k);
  }
  const unresolvedUi=ui.filter(r=>r[0].startsWith('unresolved-'));
  return {summary:{nativeOccurrences:rows.length,normalizedOpenSites:strict.size,ownerSiteCounts:group,unresolvedUi:unresolvedUi.length,txScenarioCount:tx.length},rows:out,unresolvedUi,compositions:mounted.compositionTrace?.edges??{}};
}
