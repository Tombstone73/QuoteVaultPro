import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {census} from './staff-surface.mjs';
import {classify} from './check-staff-surface.mjs';
import {reviewed} from './native-intents.mjs';
import {reviewedHandler} from './reviewed-handlers.mjs';
import {reviewedDisposition} from './review-dispositions.mjs';

const normalize = k => k.replace(/:[\w]+/g, ':param');
const keyOf = (file, transport) => `${file}#${transport}`;
const groupBy = (rows,key) => {
  const result = new Map();
  for (const row of rows) { const k=key(row); if (!result.has(k)) result.set(k,[]); result.get(k).push(row); }
  return result;
};

// This stage never reads registry metadata (including the already-generated census).
// Missing direct UI evidence is a visible gap, not grounds to exclude a native intent.
export function semanticInventory(source, definitions = reviewed) {
  const errors=[...source.issues], operations=new Map(), remainder=[], used=new Set();
  const selectors=groupBy(definitions,d=>keyOf(d.registrar,d.transport));
  for (const [k,v] of selectors) if (v.length!==1) errors.push('duplicate reviewed selector: '+k);
  const sourceKeys=groupBy(source.routes,r=>normalize(`${r.method} ${r.path}`));
  const requests=groupBy(source.uiRequests,r=>normalize(r.transport));
  const distinctTransportKeys=new Set(), mappedTransportKeys=new Set();
  for (const row of source.routes) {
    const file=row.at.split(':')[0], transport=`${row.method} ${row.path}`, normalized=normalize(transport);
    distinctTransportKeys.add(transport);
    const decision=row.adapterDecision;
    const selector=keyOf(file,row.aliasOf ?? transport), rule=reviewedHandler(file,row), definition=decision?{witness:decision.must}:selectors.get(selector)?.[0] ?? rule.definition;
    const unique=sourceKeys.get(normalized).length===1;
    const ui=unique ? (requests.get(normalized) ?? []).map(({at,owner})=>({at,caller:owner})) : [];
    const transfer=source.transfers?.get(row.at+'#'+transport);
    if (transfer && unique && !row.aliasOf) {
      used.add(selector);
      remainder.push({transport,nativeOwner:file,at:row.at,classification:'transfer',disposition:'source-pinned attended transfer',transfer,handler:row.handlerEvidence,guards:row.guards,ui});
      continue;
    }
    if (!definition) {
      const [classification,evidence]=classify(row);
      const portal=file.endsWith('/portal.routes.ts');
      let disposition='unresolved';
      if(row.refusal) disposition='fixed refusal';
      else if(file.endsWith('/localBridge.routes.ts') && row.guards.includes('bridgeAuth')) disposition='machine-authenticated local agent';
      else if(row.handlerEvidence.calls.some(fn=>['quickbooksService.exchangeCodeForTokens','completeUpsAuthorization','oauth2Client.getToken','emailMailboxSettingsService.connectGmailMailbox'].includes(fn)) && row.path.endsWith('/callback')) disposition='provider OAuth callback';
      else if(file.endsWith('/aiReports.routes.ts') && row.handlerEvidence.calls.includes('sharingService.resolvePublic')) disposition='public bearer report retrieval';
      else if(row.handlerEvidence.calls.includes('assertStage18PDevFixtureAccess')) disposition='developer fixture; conditional nonproduction';
      else if(file.endsWith('/operationalSummary.routes.ts') && row.handlerEvidence.calls.includes('operationalCountCoordinator.subscribe')) disposition='event transport subscription';
      else if(file.endsWith('/customerPortalAccess.routes.ts') && row.handlerEvidence.calls.some(f=>['previewCustomerPortalInvite','acceptCustomerPortalInvite','requestCustomerPortalAccess'].includes(f))) disposition='public portal onboarding';
      else if(file.endsWith('/guestInvoicePayment.routes.ts') && row.handlerEvidence.calls.some(f=>/^(getGuest|createGuest|validateGuest|confirmGuest)/.test(f))) disposition='guest-token invoice access or payment';
      else if(file.endsWith('/chatGptConnection.routes.ts') && row.handlerEvidence.calls.some(f=>f.startsWith('ory.') && f.includes('OAuth2'))) disposition='OAuth handoff or consent protocol';
      else if(classification==='platform-only') disposition='conditional platform operation requires semantic review: '+evidence;
      else if(file.endsWith('/platform.ts') && row.handlerEvidence.calls.includes('bootstrapPlatformAdmin') && row.handlerEvidence.calls.includes('timingSafeTokenMatch')) disposition='one-time token-bound platform bootstrap; not an organization role';
      else if(file.endsWith('/platform.ts') && row.handlerEvidence.calls.includes('bcrypt.compare') && row.handlerEvidence.literalCalls.includes('from:authIdentities')) disposition='password reauthentication; no platform role granted';
      else if(file.endsWith('/portalProof.routes.ts') && row.handlerEvidence.calls.includes('validateProofToken')) disposition='token-bound customer proof viewer or response';
      else if(file.endsWith('/invites.ts') && row.handlerEvidence.calls.includes('sha256Hex') && row.handlerEvidence.literalCalls.includes('from:orgInvites')) disposition='invitation token holder; not a staff invitation-management action';
      else if(file.endsWith('/mvpInvoicing.routes.ts') && row.handlerEvidence.calls.includes('stripe.webhooks.constructEvent')) disposition='provider-signed payment observation';
      else if(file.endsWith('/orders.routes.ts') && row.handlerEvidence.calls.includes('getPortalCustomer')) disposition='customer-identity scoped legacy portal handler';
      else if(file.endsWith('/index.ts') && row.method==='OPTIONS' && row.handlerEvidence.calls.includes('cors')) disposition='CORS transport negotiation';
      else if(file.endsWith('/epsCallback.routes.ts') && (row.handlerEvidence.calls.includes('randomUUID') || row.handlerEvidence.literalCalls.includes('res.setHeader:POST'))) disposition='EPS callback refusal; no payment posting';
      else if(file.endsWith('/replitAuth.ts') && row.handlerEvidence.calls.some(f=>['passport.authenticate','client.buildEndSessionUrl'].includes(f))) disposition='OIDC session lifecycle';
      else if(file.endsWith('/localAuth.ts') && (row.handlerEvidence.calls.some(f=>['getMustChangePassword','recordPortalLogin','getSessionCookieName','bcrypt.hash','storage.upsertUser'].includes(f)) || row.handlerEvidence.literalCalls.includes('insert:passwordResetTokens'))) disposition='local identity, invitation password or session lifecycle';
      else if(file.endsWith('/auth.routes.ts') && (row.handlerEvidence.calls.includes('bcrypt.compare') || row.handlerEvidence.calls.includes('storage.getUser'))) disposition='authenticated identity or password self-service';
      else if(file.endsWith('/mcpBugReports.routes.ts') && (row.handlerEvidence.calls.includes('scopeRequired') || row.handlerEvidence.literalCalls.includes('res.set:no-store'))) disposition='OAuth resource discovery or scoped MCP transport';
      else if(file.endsWith('/assistant.routes.ts') && row.handlerEvidence.calls.includes('resolveScope') && row.handlerEvidence.calls.some(f=>f.startsWith('service.') || /^(aiDiagnosticEnvelopeSchema.safeParse|readAssistantImage|uploadAssistantImage|removeAssistantImage)$/.test(f))) disposition='Assistant conversation transport, not underlying native action';
      else if(file.endsWith('/assistantExecution.routes.ts') && row.handlerEvidence.calls.some(f=>/^(service\.(confirmAndExecute|listConversationPlans|cancelPlan|createPlan)|restoredPlan)$/.test(f))) disposition='Assistant review lifecycle, not underlying native action';
      else if(portal && row.guards.includes('authorizeStaffPreviewPayment')) disposition='conditional staff preview payment';
      else if(portal && (row.guards.includes('...portalPricingPreviewMiddlewares') || (row.method==='GET' && row.guards.includes('denyStaffPreviewMutations')))) disposition='conditional staff preview read';
      else if(portal && row.guards.includes('denyStaffPreviewMutations') && ['POST','PUT','DELETE','PATCH'].includes(row.method)) disposition='customer mutation; staff preview denied';
      if(disposition==='unresolved')disposition=reviewedDisposition(file,row)??disposition;
      remainder.push({transport,nativeOwner:file,at:row.at,classification,evidence,disposition,handler:row.handlerEvidence,guards:row.guards,ui,ambiguous:rule.ambiguous});
      continue;
    }
    used.add(selector);
    if(row.refusal) {errors.push('mapped native intent only returns a refusal: '+selector);continue;}
    // Duplicates/shadowed routes cannot be uniquely tied to a UI request by method/path.
    const discriminator=row.handlerEvidence.discriminators?.[0];
    const ids=decision?.ids??(discriminator?.values??[null]).map(a=>`${definition.id}.${definition.variant}${a===null?'':'.'+a}`);
    for (const semanticId of ids) {
      const family=decision?semanticId.slice(0,semanticId.lastIndexOf('.')):definition.id,variant=semanticId.slice(family.length+1);
      const entry=operations.get(semanticId) ?? {semanticId, owner:semanticId.split('.')[0], family, variant, native:[]};
      const actorScope=file.endsWith('/platform.ts')?classify(row)[1]:file.endsWith('/portal.routes.ts')?(row.guards.includes('authorizeStaffPreviewPayment')?'customer context or authorized staff preview payment; requirePortalAction(payment)': 'customer context or active staff preview scoped to selected customer; not tenant-wide access'):undefined;
      entry.native.push({transport,at:row.at,handler:row.handlerEvidence,witness:definition.witness,reviewDecision:decision?.reason,guards:row.guards,actorScope:decision&&file.endsWith('/portal.routes.ts')?'nonproduction staff diagnostic':actorScope,aliasOf:row.aliasOf,ui,uiStatus:!unique?'ambiguous route':ui.length?(discriminator||ids.length>1?'request to transport; body selector not proven':'direct request'):'no statically resolved direct request'});
      operations.set(semanticId,entry);
    }
    mappedTransportKeys.add(transport);
  }
  for (const k of selectors.keys()) if (!used.has(k)) errors.push('stale reviewed selector: '+k);
  for (const entry of operations.values()) {
    const primary=entry.native.filter(r=>!r.aliasOf);
    if (primary.length<2) continue;
    if(primary.every(r=>r.reviewDecision))continue; // each adapter independently matched its reviewed target, authorization and effect
    const first=primary[0];
    const sameHandler=primary.every(r=>r.handler.reference===first.handler.reference && r.at.split(':')[0]===first.at.split(':')[0]);
    if (first.handler.reference==='inline' || !sameHandler) errors.push('semantic alias without same named native handler: '+entry.semanticId);
  }
  const ops=[...operations.values()].sort((a,b)=>a.semanticId.localeCompare(b.semanticId,'en'));
  const summary={sourceTransportKeys:distinctTransportKeys.size,reviewedTransportKeys:mappedTransportKeys.size,
    intentFamilies:new Set(ops.map(o=>o.family)).size,semanticIds:ops.length,
    semanticIdsWithDirectUi:ops.filter(o=>o.native.some(n=>n.uiStatus==='direct request')).length,
    unmappedOccurrences:remainder.length,dispositions:Object.fromEntries([...groupBy(remainder,r=>r.disposition)].map(([k,v])=>[k,v.length])),integrityFailures:errors.length,
    owners:Object.fromEntries([...groupBy(ops,o=>o.owner)].map(([owner,items])=>[owner,items.length]))};
  const ownerReview=[...groupBy(remainder,r=>r.nativeOwner)].map(([nativeOwner,rows])=>({nativeOwner,unmapped:rows.length,unresolved:rows.filter(r=>r.disposition==='unresolved').length,conditionalPreview:rows.filter(r=>r.disposition.startsWith('conditional staff')).length})).sort((a,b)=>b.unresolved-a.unresolved || a.nativeOwner.localeCompare(b.nativeOwner,'en'));
  return {summary,operations:ops,remainder,ownerReview,errors};
}

export function checkSemantic(result, prior, mode) {
  const body=[...result.ownerReview,...result.operations,...result.remainder.map(row=>({unmapped:row}))];
  const inventoryDigest=createHash('sha256').update(JSON.stringify([result.summary,...body])).digest('hex');
  const lines=[{...result.summary,inventoryDigest},...body];
  const evidence=lines.map(row=>JSON.stringify(row)).join('\n')+'\n';
  const errors=[...result.errors];
  if (mode!=='write' && prior?.replaceAll('\r\n','\n')!==evidence) errors.push('semantic evidence drift; review the diff after --write-evidence');
  if (mode==='strict' && result.remainder.some(r=>r.disposition==='unresolved' || /^(conditional |classified, semantic equivalence pending:)/.test(r.disposition))) errors.push('native actions still need semantic review');
  return {evidence,errors,inventoryDigest};
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const root=fileURLToPath(new URL('../../',import.meta.url)), dest=new URL('./native-intents.evidence.jsonl',import.meta.url);
  const source=census(root,new Map(),{semantic:true});
  const result=semanticInventory(source);
  const mode=process.argv.includes('--write-evidence')?'write':process.argv.includes('--check-drift')?'baseline':'strict';
  const {evidence,errors}=checkSemantic(result,fs.existsSync(dest)?fs.readFileSync(dest,'utf8'):null,mode);
  if (mode==='write') errors.push('Use node scripts/coverage/check-staff-surface.mjs --write-evidence --check-drift to regenerate the matched ledgers together');
  console.log(JSON.stringify(result.summary,null,2));
  if (errors.length) {console.error(errors.join('\n'));process.exitCode=1;}
}
