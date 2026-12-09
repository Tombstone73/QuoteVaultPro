import assert from 'node:assert/strict';
import test from 'node:test';
import {invokedIntent,factoryIntent} from './native-handler-inventory.mjs';

const staff=['isAuthenticated','tenantContext'];
const row=(method,guards,calls,literalCalls)=>({method,guards,handlerEvidence:{reference:'inline',calls,literalCalls}});
test('bridge registration alone is not activation, and private delivery is not activation',()=>{
  const file='server/routes/localBridge.routes.ts',native=['deps.isAuthenticated','deps.tenantContext','deps.requireOrgOwnerAdmin'];
  const privateGuard=['deps.isAuthenticated','existingTenantContext','deps.requireOrgOwnerAdmin'];
  const register='ops.execute(bridge.registerAgent.id)',activate='ops.execute(bridge.activateAgent.id)';
  const variant=(guards,calls,literals)=>invokedIntent(file,row('POST',guards,calls,literals))?.variant;
  assert.equal(variant(native,[],[register]),undefined);
  assert.equal(variant(native,[],[register,activate]),'register_and_pair');
  assert.equal(variant(native,[],[activate]),'issue_credential');
  assert.equal(variant(privateGuard,['bridge.receiveBrowserCredential'],[]),'receive_credential');
  assert.equal(variant(privateGuard,[],['capture(req)']),'capture');
  assert.equal(variant(native,[],['capture(req)']),undefined);
});
test('private AI settings and connection captures require nonprovisioning guards and distinct capture handlers',()=>{
  const ai='server/routes/aiFoundation.routes.ts',chat='server/routes/chatGptConnection.routes.ts';
  const settings=row('POST',['isAuthenticated','existingTenantContext','requireOrgOwnerAdmin'],['captureAiSettings','staffActorFromRequest'],['captureAiSettings(req.body)']);
  assert.equal(invokedIntent(ai,settings)?.variant,'capture_settings');
  assert.equal(invokedIntent(ai,{...settings,guards:[...staff,'requireOrgOwnerAdmin']}),undefined);
  const handler=(capture,tenant)=>row('POST',['member',tenant,'ownerAdmin'],['revokeHandler'],[`revokeHandler(${capture})`]);
  assert.equal(invokedIntent(chat,handler(true,'existingTenantContext'))?.variant,'stage_revocation');
  assert.equal(invokedIntent(chat,handler(false,'tenantContext'))?.variant,'revoke');
  assert.equal(invokedIntent(chat,handler(true,'tenantContext')),undefined);
  assert.equal(invokedIntent(chat,handler(false,'existingTenantContext')),undefined);
});
test('print intent requires an actual action, staff guard, verb, and idempotency-key extraction',()=>{
  const file='server/routes/printerProfiles.routes.ts',r=row('POST',staff,['printRequestKey','assertDirectPrintStaff'],['operations.execute:printing.ticket.queue']);
  assert.equal(invokedIntent(file,r).variant,'queue');
  for(const changed of [{...r,method:'GET'},{...r,guards:['bridgeAuth']},{...r,guards:['isAuthenticated']},{...r,handlerEvidence:{...r.handlerEvidence,calls:['assertDirectPrintStaff']}},{...r,handlerEvidence:{...r.handlerEvidence,literalCalls:['registry.register:printing.ticket.queue']}}])assert.equal(invokedIntent(file,changed),undefined);
  const history=row('GET',[...staff,'isAdminOrOwner'],[],['operations.read:printing.jobs.history']);assert.ok(invokedIntent(file,history));assert.equal(invokedIntent(file,{...history,guards:staff}),undefined);
});
test('payload capture is separate from apply; wrong role or wrong validator does not match',()=>{
  const r={...row('POST',[...staff,'requireOrgOwnerAdmin'],['form.capture','staffActorFromRequest'],[]),path:'/api/fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/carrier-adjustments/capture'};
  const file='server/routes/fulfillment.routes.ts',handler="form.capture(staffActorFromRequest(req),req.params.shipmentId,req.params.purchaseId??'',req.body)",src="adjustment:captured('ups.recordCarrierAdjustment','POST',`${base}/carrier-adjustments`,'reason',true,i=>adjustment.parse(i));drafts.capture(a,{shipmentId,purchaseId,body:parse(body)})";
  const classify=(rr,s=src,h=handler)=>factoryIntent(file,rr,k=>k===file?h:s);
  assert.equal(classify(r).variant,'carrier_adjustment');assert.equal(classify({...r,guards:staff}),undefined);assert.equal(classify(r,src.replace('adjustment.parse','other.parse')),undefined);assert.equal(classify(r,src,handler.replace('form.capture','form.apply')),undefined);
});
