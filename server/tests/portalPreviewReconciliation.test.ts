import { expect, jest, test } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const invoiceId='00000000-0000-4000-a000-000000000001',recordId='00000000-0000-4000-a000-000000000002',customerId='00000000-0000-4000-a000-000000000003';
const input={requestId:'00000000-0000-4000-a000-000000000004',customerId,recordId,currency:'USD',allocations:[{invoiceId,amountCents:100}]};
const row={id:recordId,invoiceId,currency:'USD',amountCents:100,stripeAccountId:'private-account',stripePaymentIntentId:'private-intent',metadata:{customerId}};
let grouped=false,verified=false;
let requestMode='verify_settlement';
let binding='instance-one', send:(()=>Promise<void>)|undefined;
const req={staffPortalPreview:{},portalCustomerId:customerId};
const actor={organizationId:'org',userId:'user',organizationRole:'owner',permissions:['assistant.internal_staff'],previewReads:{available:()=>true,resolve:async()=>req,reviewBinding:()=>binding}} as any;
const query={from:()=>query,innerJoin:()=>query,where:()=>query,limit:()=>[grouped?{...row,providerEvidence:{portal:true,allocations:input.allocations}}:row],for:()=>[{role:'owner',accountType:'INTERNAL_USER'}]};
const tx={select:()=>query,execute:jest.fn(async (sql:SQL)=>{
  const text=new PgDialect().sqlToQuery(sql).sql;
  if(text.includes('returning id,state')) return {rows:[{id:'submission',state:'queued'}]};
  if(text.includes('returning provider_request')) return {rows:[{provider_request:{provider:'stripe',mode:requestMode,model:null,promptVersion:'1',enabled:true}}]};
  return {rows:[]};
})};
const confirm=jest.fn(async (..._args:unknown[])=>({paymentStatus:'succeeded'}));
jest.unstable_mockModule('../db',()=>({db:{...tx,transaction:(fn:Function)=>fn(tx)},pool:{}}));
const validateActivity=jest.fn(async(..._args:unknown[])=>({eligible:true}));
jest.unstable_mockModule('../services/portal.service',()=>({getPortalStripeDiagnosticScope:async()=>({invoiceId}),confirmPortalStripePayment:confirm,preparePortalPreviewBatchRelease:release,preparePortalStripeValidation:async()=>validateActivity,validatePortalGroupedStripePayment:validateActivity}));
jest.unstable_mockModule('../services/staffPortalPreviewService',()=>({canExecuteStaffPortalPreviewPayment:async()=>true}));
jest.unstable_mockModule('../services/operationalDependencyEvents',()=>({recordOperationalDependency:jest.fn(),withOperationalEventScope:(run:()=>Promise<unknown>)=>run(),hasOperationalEventScope:()=>true,afterOperationalCommit:(cb:typeof send)=>{send=cb;}}));
const verify=jest.fn(async()=>{if(!verified)throw new Error('requires_action'); return {amountCents:100,currency:'usd'};});
const settle=jest.fn(async()=>({reconciliationRequired:false}));
const release=jest.fn(async(..._args:unknown[])=>async()=>({recovered:1}));
jest.unstable_mockModule('../services/billing/groupedStripePaymentOperations',()=>({GroupedStripeNotSettled:class extends Error{},authorizedBatch:jest.fn(),verifyGroupedStripeSuccess:verify,applyGroupedStripeSuccess:settle}));
jest.unstable_mockModule('../services/stripeCustomerPaymentBatchFinalization.service',()=>({finalizeStripeCustomerPaymentBatch:settle}));

test('exact preview and generic GO enqueue only; changed session cannot release a receipt or deliver a reviewed request',async()=>{
  const {registerPortalPreviewReconciliation}=await import('../operations/portalPreviewReconciliation');
  const ops=new StaffOperationRegistry();registerPortalPreviewReconciliation(ops);
  const id='portal.preview.payment_confirm', review=await ops.preview(id,actor,input);
  expect(JSON.stringify(review)).not.toMatch(/private-account|private-intent/);
  await expect(ops.execute(id,actor,input,tx as never)).rejects.toMatchObject({status:403});
  expect(tx.execute).not.toHaveBeenCalled();
  const approved={...actor,confirmedReview:{operation:id,revision:review.revision}};
  await ops.execute(id,approved,input,tx as never);
  expect(confirm).not.toHaveBeenCalled();
  binding='instance-two';
  await expect(ops.authorizeReceipt(id,actor,review)).rejects.toMatchObject({status:403});
  await expect(ops.execute(id,approved,input,tx as never)).rejects.toMatchObject({status:403});
  await send!(); expect(confirm).not.toHaveBeenCalled();
  binding='instance-one'; await ops.execute(id,approved,input,tx as never); await send!();
  expect(confirm).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({body:{paymentIntentId:'private-intent'}}),invoiceId,{attemptId:recordId,amountCents:100,currency:'USD'});
});

test('grouped review neither submits a card nor settles an unverified step-up; fresh review verifies the provider again',async()=>{
  grouped=true;
  const {registerPortalPreviewReconciliation}=await import('../operations/portalPreviewReconciliation');
  const ops=new StaffOperationRegistry();registerPortalPreviewReconciliation(ops);
  const id='portal.preview.grouped_confirm';
  const submit=async(requestId:string)=>{
    const args={...input,requestId}, review=await ops.preview(id,actor,args);
    await ops.execute(id,{...actor,confirmedReview:{operation:id,revision:review.revision}},args,tx as never);
    await send!();
  };
  await submit(input.requestId);expect(settle).not.toHaveBeenCalled();
  verified=true;
  await submit('00000000-0000-4000-a000-000000000005');
  expect(verify).toHaveBeenCalledTimes(2);expect(settle).toHaveBeenCalledTimes(1);
});

test('release reviews cancellation separately and never asks recovery to sweep other claims',async()=>{
  grouped=true;requestMode='release_unpaid_batch';
  const {registerPortalPreviewReconciliation}=await import('../operations/portalPreviewReconciliation');
  const ops=new StaffOperationRegistry();registerPortalPreviewReconciliation(ops);
  const id='portal.preview.grouped_recover', review=await ops.preview(id,actor,input);
  expect(review.effects.join(' ')).toContain('cancel'); expect(release).not.toHaveBeenCalled();
  await ops.execute(id,{...actor,confirmedReview:{operation:id,revision:review.revision}},input,tx as never);await send!();
  expect(release).toHaveBeenCalledWith(req,expect.objectContaining({id:recordId,stripePaymentIntentId:'private-intent',stripeAccountId:'private-account',amountCents:100,currency:'USD'}),[invoiceId]);
});
