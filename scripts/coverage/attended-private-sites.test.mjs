import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {attendedPrivateSites} from './attended-private-sites.mjs';
import {transferReviews} from './transfer-review.mjs';
const read=f=>readFileSync(new URL('../../'+f,import.meta.url),'utf8');
const mutations=[
  [['server/operations/organizationSelector.ts','await requireMembership(tx,userId,orgId);','await skipMembership();'],['server/operations/organizationSelector.ts','handoff.issue(actor,tx)','setBrowserActiveOrg(tx,actor.userId,actor.organizationId)']],
  [['server/operations/nativeBrowserDelivery.ts',"eq(records.status,'locked')","eq(records.status,'completed')"],['server/operations/localBridgeAdmin.ts','await currentAdmin(a,tx);','await activateAnotherAgent();'],['server/routes/localBridge.routes.ts','receive-credential\', deps.isAuthenticated, existingTenantContext','receive-credential\', deps.isAuthenticated, deps.tenantContext']],
  [['server/routes/localBridge.routes.ts','async req=>capture(req)','async req=>execute(req,bridge.saveDestination,capture(req))'],['server/operations/settingsCapture.ts','return { handle };','return { handle, value };']],
  [['server/operations/aiAdministration.ts','return inputs.capture(a, patch.data);','await persistSettings(patch.data); return inputs.capture(a, patch.data);'],['server/routes/aiFoundation.routes.ts',"settings/input', isAuthenticated, existingTenantContext","settings/input', isAuthenticated, tenantContext"]],
];
for(const [i,site] of attendedPrivateSites.entries())test(site[0]+': native boundary holds only on reviewed source',()=>{
  const [method,path]=site[0].split(' '),row={method,path,at:Object.keys(site[2])[0]+':1'};
  assert.equal(transferReviews([row],read).size,1);
  for(const [file,from,to] of mutations[i]){
    const original=read(file),changed=original.replace(from,to);assert.notEqual(changed,original);
    assert.equal(transferReviews([row],f=>f===file?changed:read(f)).size,0,from);
  }
});
