import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers, customerContacts, invoices, orders, orderAuditLog, orderLineItems, users } from '@shared/schema';
import { scopedOrderLine } from '../lib/financialRepairTenantScope';
import { classifyTerminalOrderPatch } from '@shared/terminalOrderEditPolicy';
import { isCanceledOrder } from '@shared/operationalState';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { projectStaffOrder } from './orders';
import { canonicalOrderOperations, reviewEditableInvoiceOwner } from '../services/orders/canonicalOrderOperations';
import { calculateEditableOrderFinancialSnapshot } from '../services/orders/orderTaxCalculationService';
import { resolveOrderCustomerContactIds } from '../services/orderCustomerResolutionService';
import { recomputeOrderBillingStatus } from '../services/orderBillingService';
import { mergeOrderHeaderWithCustomerSnapshot } from '../services/orders/orderHeaderUpdatePolicy';

export const commercialFields=z.object({customerId:z.string().min(1).max(128).nullable().optional(),contactId:z.string().min(1).max(128).nullable().optional(),discount:z.number().min(0).optional(),taxOverrideMode:z.enum(['auto','exempt','rate']).optional(),taxRateOverride:z.number().min(0).max(1).nullable().optional(),taxOverrideReason:z.string().max(2000).nullable().optional(),billingReadyPolicy:z.enum(['all_line_items_done','manual','none']).nullable().optional(),poNumber:z.string().max(64).nullable().optional(),label:z.string().max(2000).nullable().optional(),priority:z.enum(['rush','normal','low']).optional(),trackingNumber:z.string().max(100).nullable().optional(),shippingInstructions:z.string().max(4000).nullable().optional()}).strict();
const inputSchema=z.object({orderId:z.string().min(1),changes:commercialFields}).strict();
const restrictedInput=inputSchema.extend({changes:commercialFields.omit({discount:true,billingReadyPolicy:true})});
type Input=z.infer<typeof inputSchema>;
type Snapshot=(org:string,customer:string|null,contact:string|null,method?:string|null,mode?:string|null,tx?:StaffOperationTransaction)=>Promise<Record<string,unknown>>;

async function checkTarget(actor:StaffOperationActor,{orderId,changes}:Input,tx?:StaffOperationTransaction){
  const q=(tx??db).select().from(orders).where(and(eq(orders.id,orderId),eq(orders.organizationId,actor.organizationId))).limit(1);
  const [row]=await(tx?q.for('update'):q);if(!row)throw new StaffOperationError(404,'Order not found');
  const admin=hasAdminOrOwnerOperationalRole(actor.organizationRole);
  if(classifyTerminalOrderPatch(changes)==='high_risk'&&(isCanceledOrder(row)||(!admin&&(row.state==='closed'||row.state==='production_complete'||row.status==='completed'))))throw new StaffOperationError(403,'This terminal order cannot be edited by this action.');
  return row;
}

export function orderCommercialHeaderOperation(snapshotCustomer:Snapshot){
  async function prepare(actor:StaffOperationActor,input:Input,tx?:StaffOperationTransaction,review=true){
    const row=await checkTarget(actor,input,tx), runner=tx??db, {organizationId}=actor, {orderId,changes}=input,patch={...changes};
    if(!Object.keys(patch).length)throw new StaffOperationError(400,'Specify changed fields');
    let snapshot:Record<string,unknown>={},ownerEffects:Awaited<ReturnType<typeof reviewEditableInvoiceOwner>>=[];
    if(changes.customerId!==undefined||changes.contactId!==undefined){
      if(changes.customerId){const [customer]=await runner.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,organizationId),eq(customers.id,changes.customerId))).limit(1);if(!customer)throw new StaffOperationError(400,'Invalid customer ID');
        if(customer.id!==row.customerId&&changes.contactId===undefined){const [primary]=await runner.select({id:customerContacts.id}).from(customerContacts).where(and(eq(customerContacts.organizationId,organizationId),eq(customerContacts.customerId,customer.id))).orderBy(sql`CASE WHEN ${customerContacts.isPrimary} THEN 0 ELSE 1 END`,sql`${customerContacts.createdAt} DESC`).limit(1);patch.contactId=primary?.id??null;}}
      const resolved=await resolveOrderCustomerContactIds({organizationId,customerId:patch.customerId===undefined?row.customerId:patch.customerId,contactId:patch.contactId===undefined?row.contactId:patch.contactId,preserveExplicitCustomerClear:patch.customerId===null||(row.customerId===null&&patch.customerId===undefined)},tx);
      if(!resolved.customerId&&!resolved.contactId)throw new StaffOperationError(400,'Select a customer or contact for this order');Object.assign(patch,resolved);
      // On a direct staff save, allow the canonical writer to return its full override context.
      if(review)ownerEffects=await reviewEditableInvoiceOwner(runner,organizationId,orderId,row,resolved);
      if(resolved.customerId!==row.customerId||resolved.contactId!==row.contactId){try{snapshot=await snapshotCustomer(organizationId,resolved.customerId,resolved.contactId,row.shippingMethod,row.shippingMode,tx);}catch{/* Native editor keeps existing snapshots on refresh failure. */}}
    }
    const write=mergeOrderHeaderWithCustomerSnapshot(patch,snapshot);
    const bills=await runner.select({id:invoices.id,number:invoices.invoiceNumber,version:invoices.invoiceVersion,status:invoices.status,total:invoices.total}).from(invoices).where(and(eq(invoices.organizationId,organizationId),eq(invoices.orderId,orderId))).orderBy(invoices.id);
    const financial=patch.customerId!==undefined||patch.discount!==undefined||patch.taxOverrideMode!==undefined||patch.taxRateOverride!==undefined||patch.taxOverrideReason!==undefined;
    const query=runner.select().from(orderLineItems).where(scopedOrderLine(orderId,organizationId)).orderBy(orderLineItems.sortOrder,orderLineItems.id);
    const lines=financial?await(tx?query.for('update'):query):[];
    const totals=financial?await calculateEditableOrderFinancialSnapshot(runner,{organizationId,orderId,projectedLines:lines,proposedHeader:{customerId:patch.customerId===undefined?row.customerId:patch.customerId,discount:String(patch.discount??row.discount),taxOverrideMode:patch.taxOverrideMode??row.taxOverrideMode,taxRateOverride:patch.taxRateOverride===undefined?row.taxRateOverride:patch.taxRateOverride===null?null:String(patch.taxRateOverride)}}):null;
    const previousById=new Map(lines.map(line=>[line.id,line]));
    const lineTaxes=totals?.billableLines.map((line,index)=>{
      const previous=previousById.get(line.id!)!,next=totals.totals.lineItemsWithTax[index]!;
      return {lineId:previous.id,previousTax:previous.taxAmount,previousTaxable:previous.isTaxableSnapshot,nextTax:next.taxAmount.toFixed(2),nextTaxable:next.isTaxableSnapshot};
    });
    const details={orderId,number:row.displayNumber||row.orderNumber,previous:Object.fromEntries(Object.keys(patch).map(k=>[k,row[k as keyof typeof row]])),next:patch,previousTotal:row.total,projectedTotal:totals?.total??Number(row.total),projectedTax:totals?.totals.taxAmount??Number(row.taxAmount),ownerEffects,invoices:bills,snapshotFields:Object.keys(snapshot).sort()};
    const reviewed=lineTaxes?{...details,lineTaxes}:details;
    return {row,write,details:reviewed,revision:createHash('sha256').update(JSON.stringify([reviewed,row.updatedAt,snapshot])).digest('hex')};
  }
  const pinned=new WeakMap<StaffOperationTransaction,{key:string;plan:Awaited<ReturnType<typeof prepare>>}>();
  return defineStaffProtected({id:'orders.editCommercialHeader',version:'1',description:'Change normal billing ownership, tax or discount together with order metadata. Accounting ownership exceptions use their separate review.',input:inputSchema,transports:[{method:'PATCH',path:'/api/orders/:id'}],available:()=>true,authorize:()=>{},authorizeReceipt:async(actor,input,tx)=>{await checkTarget(actor,input,tx);},effects:['Update header and refresh snapshots for a changed customer or contact','Recalculate affected order and eligible invoice amounts; retire obsolete payment sessions on invoice owner change','Audit changes and recompute readiness when a billing policy is submitted'],
    inputForActor:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole)?inputSchema:restrictedInput,
    async preview(actor,input,tx){const plan=await prepare(actor,input,tx);if(tx)pinned.set(tx,{key:JSON.stringify(input),plan});return {summary:`Edit commercial header of order ${plan.details.number}`,details:plan.details,revision:plan.revision};},
    async execute(actor,input,tx){const cached=pinned.get(tx);pinned.delete(tx);const {row,write}=cached?.key===JSON.stringify(input)?cached.plan:await prepare(actor,input,tx,false);
      const order=await canonicalOrderOperations.updateEditableHeader({organizationId:actor.organizationId,actorUserId:actor.userId,actorOrgRole:actor.organizationRole,orderId:input.orderId,allowNonNew:true,changes:write},tx);
      if(input.changes.billingReadyPolicy!==undefined){await recomputeOrderBillingStatus({organizationId:actor.organizationId,orderId:order.id,executor:tx});const [fresh]=await tx.select().from(orders).where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,order.id))).limit(1);return projectStaffOrder(fresh??order);}
      const [u]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,actor.userId)).limit(1);
      for(const [key,fieldKey] of [['label','jobLabel'],['poNumber','poNumber'],['priority','priority'],['contactId','contact'],['shippingInstructions','customerNotes']] as const){const fromValue=row[key]?.trim()||'',toValue=order[key]?.trim()||'';if(fromValue!==toValue)await tx.insert(orderAuditLog).values({orderId:order.id,userId:actor.userId,userName:[u?.first,u?.last].filter(Boolean).join(' ')||actor.email,actionType:'order.field_changed',metadata:{structuredEvent:{eventType:'order.field_changed',entityType:'order',entityId:order.id,displayLabel:`Order ${row.orderNumber}`,fieldKey,fromValue,toValue,actorUserId:actor.userId,createdAt:new Date().toISOString()}}});}
      return projectStaffOrder(order);
    }});
}
