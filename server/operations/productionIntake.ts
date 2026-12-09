import { randomUUID, createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { orderLineItems, orders } from '@shared/schema';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';
import { canonicalProductionOperations } from '../services/canonicalProductionOperations';
import { applyProductionIntakePostCommit, readReviewedProductionIntake, reviewedProductionIntakeInputSchema, reviewedProductionIntakePreviewSchema, type ReviewedProductionIntakePreview } from '../services/productionScheduling';
import { syncParentOrderForOperationalChildren } from '../services/orderWorkflowSyncService';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { intakeBatchReceipt } from './staffBatchReceipt';

const selected=reviewedProductionIntakeInputSchema.pick({orderId:true,lineItemIds:true});
const reviewedArgs=selected.extend({lines:z.array(reviewedProductionIntakePreviewSchema.shape.lines.element.pick({lineItemId:true,fingerprint:true})).min(1).max(25)});
const scheduleArgs=selected.partial({lineItemIds:true});

// The HTTP scheduler accepts an implicit whole Order. Bind the actual population
// (never a truncated prefix) before offering that same choice for human GO.
async function reviewSchedule(actor:StaffOperationActor,input:z.infer<typeof scheduleArgs>,tx?:StaffOperationTransaction){
  const ids=input.lineItemIds ?? (await (tx ?? db).select({id:orderLineItems.id}).from(orderLineItems).innerJoin(orders,eq(orders.id,orderLineItems.orderId))
    .where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,input.orderId))).orderBy(orderLineItems.id).limit(26)).map(r=>r.id);
  if(!ids.length || ids.length>25) throw new StaffOperationError(400,'Select between one and 25 explicit lines for review');
  const scope={organizationId:actor.organizationId,actorUserId:actor.userId,orderId:input.orderId,lineItemIds:ids};
  return tx ? readReviewedProductionIntake(tx,scope,true) : canonicalProductionOperations.previewIntakeLineItems(scope);
}

export function writeReviewedIntake(actor:StaffOperationActor,reviewed:ReviewedProductionIntakePreview,orderId:string,tx?:StaffOperationTransaction){
  return canonicalProductionOperations.intakeReviewedLineItems({reviewed,input:{...reviewed.input,orderId,organizationId:actor.organizationId,actorUserId:actor.userId},traceId:randomUUID(),enclosingTransaction:tx});
}

export async function writeOrderSchedule(actor:StaffOperationActor,input:{orderId:string;lineItemIds?:string[]},traceId:string,tx?:StaffOperationTransaction){
  const scope={...input,organizationId:actor.organizationId,actorUserId:actor.userId};
  const result=await canonicalProductionOperations.intakeLineItems({...scope,traceId,...(tx && {transactionRunner:tx,proofGateExecutor:tx,syncParentOrderForOperationalChildrenFn:syncParentOrderForOperationalChildren})});
  const hook=()=>applyProductionIntakePostCommit({...scope,lineItemIds:result.data.affectedLineItemIds},result.data.scheduled,traceId);
  if(tx){afterOperationalCommit(async()=>{await hook();});return {...result,postcommit:{status:'deferred',reason:'after_enclosing_commit'}};}
  return {...result,postcommit:await hook()};
}

export function registerProductionIntakeWrites(registry:StaffOperationRegistry){
  const policy={version:'1',available:()=>true,authorize:()=>{},effects:['Create or reuse production owners per eligible line; report blocked or failed lines separately and apply the order status hook after commit.']};
  async function exact(actor:StaffOperationActor,i:z.infer<typeof reviewedArgs>,tx?:StaffOperationTransaction){const r=await reviewSchedule(actor,i,tx);
    if(r.lines.length!==i.lines.length || r.lines.some((line,n)=>line.lineItemId!==i.lines[n].lineItemId || line.fingerprint!==i.lines[n].fingerprint))throw new StaffOperationError(409,'Production intake review is stale');return r;}
  registry.register(defineStaffProtected({...policy,id:'production.intake.apply_review',transports:[{method:'POST',path:'/api/orders/:orderId/production/intake/execute'}],description:'Apply the exact reviewed intake to selected order lines.',input:reviewedArgs,
    preview:async(actor,i,tx)=>{const r=await exact(actor,i,tx);return {summary:'Apply the reviewed production intake',revision:r.fingerprint,details:{lines:r.lines}};},
    execute:async(actor,i,tx)=>intakeBatchReceipt(await writeReviewedIntake(actor,await exact(actor,i,tx),i.orderId,tx),i.lineItemIds)}));
  registry.register(defineStaffProtected({...policy,id:'production.intake.schedule',transports:[{method:'POST',path:'/api/orders/:orderId/production/schedule'}],description:'Schedule eligible lines of an order through their native production routing.',input:scheduleArgs,
    preview:async(actor,i,tx)=>{const r=await reviewSchedule(actor,i,tx);return {summary:`Schedule production for order ${i.orderId}`,revision:createHash('sha256').update(JSON.stringify([r.input.lineItemIds,r.fingerprint])).digest('hex'),details:{lines:r.lines}};},
    execute:async(actor,i,tx)=>{const reviewed=await reviewSchedule(actor,i,tx),ids=reviewed.input.lineItemIds;return intakeBatchReceipt(await writeOrderSchedule(actor,{...i,lineItemIds:ids},randomUUID(),tx),ids);}}));
}
