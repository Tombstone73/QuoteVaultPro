import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {census} from './staff-surface.mjs';
import {nativeSiteSourceDigest} from './native-site-source.mjs';
import {normalRegistration,compare,linkUi} from './check-staff-surface.mjs';
import {ownerGaps,reviewedExclusions} from './strict-owner-gap.mjs';
import {semanticInventory} from './semantic-inventory.mjs';
const root=fileURLToPath(new URL('../../',import.meta.url));
const input=fs.readFileSync(process.argv[2],'utf8').replaceAll('\r\n','\n').trim();
if(createHash('sha256').update(input).digest('hex')!=='a70c7ac1695b04ac2b32a02feab1821abe325d25a2407fd16fd1b34274d05515')throw Error('not the 62edf07a6 missing-bindings.tsv');
const sourceDigest=nativeSiteSourceDigest(),c=census(root,new Map(),{semantic:true}),mounted=normalRegistration(),inventory=semanticInventory(c),cmp=compare(c,mounted,reviewedExclusions(inventory)),rows=ownerGaps(inventory,cmp.rows,linkUi(c.ui,cmp.rows),mounted).rows,normalize=k=>k.replace(/:[\w]+/g,':id');
if(sourceDigest!==nativeSiteSourceDigest())throw Error('source changed during cohort review');
function policy(key){
  if(key.includes('impersonation'))return 'Developer diagnostic only: current authenticated developer, active tenant membership and selected active access. Owner-bound expiring browser marker; no mutation or payment while impersonating.';
  if(key.includes('/portal/preview/'))return 'Internal noncustomer actor, active tenant and selected customer. Session cookie, ownership, expiry, audit on start/end/expiration. A GET handoff describes the action; it does not change the session.';
  if(key.includes('/portal/cart'))return 'Active access ID, matching logged-in user, org, customer and contact; staff preview has null access.';
  if(key.includes('/api/portal/'))return 'Customer role with payment grant or a specifically permitted preview branch. Preview reconciliation requires fresh stored session/login, same actor/org/customer/instance, DB platform developer and active org membership. No impersonation. Runtime config and new intent separately reject preview. Card entry and provider challenges remain human-only.';
  if(key.includes('stripe/connect')||key.includes('/ups/connect')||key.includes('/gmail/start')||key.includes('/google/start'))return 'Attended external account authorization. Enforce native tenant/role check, state/redirect binding and provider consent; do not simulate provider login. Initiation or connection persistence is not proof of completed authorization.';
  if(key.includes('/stripe/'))return 'Staff invoice checkout: active tenant, native owner/admin or grouped bulk-payment permission, released/payable invoice(s), same payer/currency/balances, idempotency and current processor account. Configuration/diagnostics are not initiation. Explicit Pay, card details and 3DS remain attended; settlement requires verified provider success.';
  if(key.includes('/eps/'))return 'Tenant-scoped hosted checkout; human supplies payment details at provider. Result recording additionally needs native payment-record permission, matching invoice/amount/provider evidence and replay protection.';
  if(key.includes('active-org')||key.includes('set-default'))return 'Personal session switch or persisted default (not interchangeable); active user+tenant membership, consistent authenticated identity, no privilege escalation or implicit session switch.';
  if(key.includes('/objects/acl'))return 'Platform-admin ACL mutation; do not infer authority from tenant admin. Require exact object and permitted policy change, not possession of URL.';
  if(key.includes('/objects/upload'))return 'Tenant/admin upload capability; original native authority, owned target, size/type and expiry; return signed upload details only in attended browser.';
  if(key.includes('artwork/file-records'))return 'Staff and tenant plus currently accessible attached record/variant. Content is binary; missing derivative can request recovery, so entire route must not be excluded as delivery-only.';
  if(key.startsWith('GET /objects/'))return 'Byte delivery, with portal storefront authorization or tenant/object scope; legacy keys and ACL checks remain branch-specific. No general file access or ACL grant.';
  throw Error('unclassified '+key);
}
const review=input.split('\n').slice(1).map(line=>{const [old,transport,owner,intent]=line.split('\t'),registrar=old.split(':')[0];const matches=rows.filter(r=>r.transport===transport&&r.at.split(':')[0]===registrar);if(matches.length!==1)throw Error('unmatched or shadowed '+transport);const r=matches[0],ui=c.uiRequests.filter(x=>normalize(x.transport)===normalize(transport)).map(x=>({at:x.at,caller:x.owner}));
  if(!ui.length){const needles=[['portal-impersonation/access','features/customers/EnhancedCustomerView.tsx','/portal-impersonation/access'],['/portal/cart','hooks/usePortal.ts',"portalFetch<PortalCartDto>('/api/portal/cart')"],['active-org','lib/api/me.ts','/api/me/active-org'],['GET /objects/','lib/apiConfig.ts','objectsUrl(`/objects/'],['file-records/','lib/artworkAccess.ts','/api/artwork/file-records/'],['mailboxes/gmail/start','hooks/useInboundEmailIntakeSettings.ts','/api/inbound-orders/email/mailboxes/gmail/start'],['/ups/connect','pages/settings/shipping.tsx','/api/integrations/ups/connect']];for(const [key,f,s] of needles)if(transport.includes(key)){const p='client/src/'+f,lines=fs.readFileSync(new URL('../../'+p,import.meta.url),'utf8').split('\n'),i=lines.findIndex(l=>l.includes(s));if(i>=0)ui.push({at:p+':'+(i+1),caller:'UI source reference; not dispatch proof'});}}
  return {transport,checkpoint:old,current:r.at,owner,intent,classification:r.category,disposition:r.disposition,declared:r.declared,verified:r.verified,guards:r.guards,ui:ui.length?ui:'no direct UI caller demonstrated',prerequisites:policy(transport)};});
console.log([JSON.stringify({checkpoint:'62edf07a6',sourceDigest,cohort:review.length,integrityErrors:[...cmp.integrityErrors,...inventory.errors],categories:Object.fromEntries(Object.entries(Object.groupBy(review,r=>r.classification)).map(([k,v])=>[k,v.length]))}),...review.map(r=>JSON.stringify(r))].join('\n'));
