import {expect,jest,test} from '@jest/globals';
import {randomUUID} from 'node:crypto';
import {PgDialect} from 'drizzle-orm/pg-core';
import type {AssistantOperatorTrustedContext} from '../services/assistant/operatorRuntime';

// Only the AI admin membership SELECT is permitted. Capture must not need a
// transaction, provider, files, or a write-capable database.
const dialect=new PgDialect();
const db={execute:jest.fn(async(q:Parameters<PgDialect['sqlToQuery']>[0])=>{
  if(!dialect.sqlToQuery(q).sql.trim().startsWith('select 1 from'))throw Error('Unexpected effect');
  return {rows:[{}]};
})};
jest.unstable_mockModule('../db',()=>({db,pool:{},hasQuoteAttachmentPagesTable:()=>false,hasPageCountStatusColumn:()=>false}));
jest.unstable_mockModule('../operations/currentStaffMembership',()=>({hasCurrentStaffMembership:async(a:{userId:string})=>a.userId==='operator'}));
const actor={organizationId:'org',userId:'operator',organizationRole:'admin',permissions:['assistant.internal_staff']};
const input={payer:{mode:'company'},mapping:{operatorConfirmed:true,assignments:[1,2].map(()=>({labelId:randomUUID(),packageId:randomUUID()}))},retire:{reason:'fixture reason only'},cancellation:{reason:'fixture cancellation only'},adjustment:{kind:'CONFIRMED_CREDIT',amountCents:1,currency:'USD',providerReference:'fixture only'}};

test.each(Object.keys(input) as (keyof typeof input)[])('UPS %s is a private input slot, not its protected business effect',async key=>{
  const {forms}=await import('../operations/upsEvidence');const form=forms[key];
  const result=await form.capture(actor,'shipment','purchase',input[key]);
  expect(result).toEqual({handle:expect.any(String)});
  expect(form.op.input.safeParse(result).success).toBe(true);
  expect(form.op.input.safeParse(input[key]).success).toBe(false);
  await expect(form.capture({...actor,userId:'not-current'},'shipment','purchase',input[key])).rejects.toThrow();
  if(form.adminOnly)await expect(form.capture({...actor,organizationRole:'employee'},'shipment','purchase',input[key])).rejects.toThrow();
  await expect(form.op.preview({...actor,organizationId:'other'},result)).rejects.toThrow();
  const other=key==='payer'?forms.mapping:forms.payer;
  await expect(other.op.preview(actor,result)).rejects.toThrow();
  expect(db.execute).not.toHaveBeenCalled();
});

test('private AI settings and folder capture never return raw input; model operations only accept a handle',async()=>{
  const {captureAiSettings,editAiSettings}=await import('../operations/aiAdministration');
  const patch={apiKey:'fixture-not-a-credential'},result=await captureAiSettings(actor,patch);
  expect(result).toEqual({handle:expect.any(String)});
  expect(editAiSettings.input.safeParse(patch).success).toBe(false);
  await expect(captureAiSettings({...actor,organizationRole:'employee'},patch)).rejects.toThrow();
  const {folderCapture,saveDestination}=await import('../operations/localBridgeAdmin');
  const folder={customerId:'fixture',localPath:'fixture-private-folder',enabled:true},draft=folderCapture.capture(actor,folder);
  expect(draft).toEqual({handle:expect.any(String)});
  expect(saveDestination.input.safeParse(folder).success).toBe(false);
  expect(()=>folderCapture.resolve({...actor,userId:'other'},draft.handle)).toThrow();
  expect(()=>folderCapture.resolve(actor,result.handle)).toThrow();
  folderCapture.discard(draft.handle);
  expect(()=>folderCapture.resolve(actor,draft.handle)).toThrow();
});

test('bridge claim is not a credential download or a model action',async()=>{
  const {registerAgent,pairing,activateAgent}=await import('../operations/localBridgeAdmin');
  const {StaffOperationRegistry}=await import('../operations');
  const {createCleanCapabilityGateway}=await import('../services/assistant/cleanCapabilityGateway');
  const registry=new StaffOperationRegistry();registry.register(registerAgent);registry.register(pairing);registry.register(activateAgent);
  const gateway=createCleanCapabilityGateway({staffOperations:registry,vision:false});
  const context={scope:{userId:actor.userId,organizationId:actor.organizationId},actor,permissions:actor.permissions} as AssistantOperatorTrustedContext;
  for(const operation of ['bridge.issueBrowserCredential','/api/local-bridge/admin/agents/example/issue-credential']){
    expect((await gateway.execute({toolName:'application.dispatch',arguments:{operation,arguments:{agentId:'example'}},context})).status).toBe('rejected');
  }
  const handoff=await registry.read(pairing.id,actor,{});
  expect(handoff).toEqual({href:'/settings/local-bridge'});
  // Even with a valid admin the credential cannot be recovered if the
  // conditional activation update returns no row. No real credential is issued.
  const set=jest.fn(()=>({where:()=>({returning:async()=>[]})}));
  const update=jest.fn(()=>({set}));
  const id=randomUUID();await expect(registry.execute(activateAgent.id,{...actor,organizationRole:'employee'},{agentId:id},{update} as never)).rejects.toThrow();
  expect(update).not.toHaveBeenCalled();
  await expect(registry.execute(activateAgent.id,actor,{agentId:id},{update} as never)).rejects.toMatchObject({status:409});
  expect(set).toHaveBeenCalledWith({tokenHash:expect.stringMatching(/^[a-f0-9]{64}$/),status:'active',updatedAt:expect.any(Date)});
});

test('EPS review cannot fabricate merchant verification or a hosted payment attestation',async()=>{
  const {StaffOperationRegistry}=await import('../operations');
  const {registerMerchantEvidence,currencyEvidenceApply}=await import('../operations/epsMerchantEvidence');
  const {registerEpsOperations}=await import('../operations/epsHostedCheckout');
  const registry=new StaffOperationRegistry(),registration=jest.spyOn(registry,'register');registerMerchantEvidence(registry);registerEpsOperations(registry);
  const paths=registry.coverage().flatMap(o=>o.transports.map(t=>t.path));
  expect(paths).not.toContain('/api/payment-settings/eps-merchant-currency/stage');
  expect(paths).not.toContain('/api/payments/eps/stage-attestation');
  for(const [operation,args] of [[currencyEvidenceApply,{mode:'live',currency:'USD',source:'fixture'}],['payments.applyHostedAttestation',{paymentId:'fixture',result:'approved',approvedAmountCents:1}]] as const){
    const op=registration.mock.calls.map(([op])=>op).find(op=>op.id===operation)!;
    expect(op.input.safeParse(args).success).toBe(false);
    expect(op.input.safeParse({attestationId:randomUUID()}).success).toBe(true);
    expect(op.input.safeParse({attestationId:randomUUID(),...args}).success).toBe(false);
  }
});
