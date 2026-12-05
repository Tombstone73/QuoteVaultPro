import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { customers, customerContacts, products, pbv2TreeVersions,assistantOrderIntakeSessions } from '@shared/schema';
import type { OptionTreeV2 } from '@shared/optionTreeV2';
import { resolveProductMeasurement } from '@shared/productMeasurementMode';
import { getPbv2SelectionKey } from '@shared/inboundOrderPbv2Options';
import { dynamicChoiceEvidence, fingerprint,pureReadEvidence } from './readEvidence';
import { db } from '../db';
import { priceLineItem } from '../services/pricing/PricingService';
import { canonicalDefaultOrderSelections, orderIntakeOptionGroups } from '../services/assistant/orderIntakeSelections';
import { orderPreparationHeaderSchema } from '../services/assistant/orderPreparationContract';
import { boundedStaffDocument } from './boundedStaffDocument';
import { orderDeadlineStateSchema } from '@shared/orderDeadline';
import { defineStaffRead, StaffOperationError,type StaffOperationActor } from './index';

const id = z.string().min(1).max(128);
const selections = z.array(z.object({key:id,value:z.string().min(1).max(256)}).strict()).max(100);
const config = z.object({productId:id, selections:selections.optional()}).strict();
const upload = z.object({uploadId:z.string().uuid(),role:z.enum(['artwork','reference']),productionQuantity:z.number().int().positive().nullable(),productionGroupId:z.string().max(128).nullable()}).strict();
const entryDate=z.string().max(40).refine(v=>Number.isFinite(Date.parse(v)),'Invalid order date').nullable().optional();
const entryHeader=orderPreparationHeaderSchema.pick({customerId:true,contactId:true,label:true,poNumber:true,priority:true,notesInternal:true,shippingMethod:true,shippingMode:true,shippingInstructions:true}).extend({
  dueDate:entryDate,promisedDate:entryDate,requestedDueDate:entryDate,productionDueDate:entryDate,deadlineJson:boundedStaffDocument(orderDeadlineStateSchema).nullable().optional(),
  discount:z.number().min(0).max(1000000).optional(),trackingNumber:z.string().max(100).optional(),carrier:z.string().max(100).optional(),
});
export const orderEntryInput = z.object({ requestId:z.string().uuid(), header:entryHeader, routeAfterSave:z.enum(['route_eligible','save_only']).optional(),
  lines:z.array(config.extend({quantity:z.number().int().positive().max(1000000),width:z.number().positive().optional(),height:z.number().positive().optional(),description:z.string().max(2000).optional(),uploads:z.array(upload).max(20).optional()})).min(1).max(100),
}).strict();

const entryGrant=(actor:StaffOperationActor)=>actor.permissions.includes('assistant.orders.create');
const draftLine=orderEntryInput.shape.lines.element.partial();
const draftInput=z.object({header:entryHeader.optional(),lines:z.array(draftLine).max(100).optional()}).strict();
export const investigateOrderEntry=defineStaffRead({id:'orders.checkEntryFields',description:'Check incomplete order-entry fields. Returns missing or invalid field paths and visible configured choices; does not persist or price an order. Use orders.createConfigured for the final review.',input:draftInput,available:()=>true,authorize:()=>{},transports:[{method:'POST',path:'/api/orders/check-entry-fields'}],
  async read(actor,{header,lines}){
    const issues:{path:string;message:string}[]=[],choices:{index:number;groups:Awaited<ReturnType<typeof entryChoices>>['groups']}[]=[];
    if(!header?.customerId&&!header?.contactId)issues.push({path:'header.customerId',message:'Select a customer or contact.'});
    if(header?.customerId){const [row]=await db.select({id:customers.id}).from(customers).where(and(eq(customers.organizationId,actor.organizationId),eq(customers.id,header.customerId))).limit(1);if(!row)issues.push({path:'header.customerId',message:'Customer is unavailable.'});}
    if(header?.contactId){const [row]=await db.select({customerId:customerContacts.customerId}).from(customerContacts).where(and(eq(customerContacts.organizationId,actor.organizationId),eq(customerContacts.id,header.contactId))).limit(1);if(!row||(header.customerId&&row.customerId!==header.customerId))issues.push({path:'header.contactId',message:'Contact is unavailable for this customer.'});}
    if(!lines?.length)issues.push({path:'lines',message:'Add at least one line.'});
    for(let index=0;index<(lines?.length??0);index++){const line=lines![index],path=`lines.${index}`;
      if(!line.quantity)issues.push({path:`${path}.quantity`,message:'Specify a positive quantity.'});
      if(!line.productId){issues.push({path:`${path}.productId`,message:'Select an active product.'});continue;}
      try{const {groups,product,tree}=await configuration(actor.organizationId,{productId:line.productId,selections:line.selections});choices.push({index,groups});
        for(const group of groups)if(!line.selections?.some(s=>s.key===group.selectionKey))issues.push({path:`${path}.selections`,message:`Select ${group.label}.`});
        const size=resolveProductMeasurement(product,tree,line.width??null,line.height??null);if(size.requiresEnteredDimensions){if(!line.width)issues.push({path:`${path}.width`,message:'Supply finished width in inches.'});if(!line.height)issues.push({path:`${path}.height`,message:'Supply finished height in inches.'});}
      }catch(e){if(!(e instanceof StaffOperationError))throw e;issues.push({path:`${path}.${e.status===404?'productId':'selections'}`,message:e.message});}
    }
    return {issues,choices,next:issues.length?'Collect the missing fields.':'Request a fresh orders.createConfigured review; prices, artwork and policy are checked there.'};
  }});

// Persisted conversations may predate the native review format. Do not execute, mutate,
// or expose their raw intake JSON; in particular, do not turn an old ready card into a second order.
async function pendingEntry(actor:StaffOperationActor){
  const conversationId=actor.sourceContext?.conversationId;
  if(!conversationId||!entryGrant(actor))throw new StaffOperationError(403,'Order preparation unavailable.');
  const [row]=await db.select({id:assistantOrderIntakeSessions.id,intake:assistantOrderIntakeSessions.intakeJson,status:assistantOrderIntakeSessions.status}).from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.organizationId,actor.organizationId),eq(assistantOrderIntakeSessions.userId,actor.userId),eq(assistantOrderIntakeSessions.conversationId,conversationId),inArray(assistantOrderIntakeSessions.status,['collecting','preview_ready']))).orderBy(desc(assistantOrderIntakeSessions.updatedAt)).limit(1);
  if(!row)return {status:'none'};
  if(row.status==='preview_ready')return {status:'existing_review',next:'Use the existing review card in this conversation. Do not submit a new order.'};
  const prior=row.intake as Record<string,any>;
  if(prior?.kind!=='direct'||prior.purchaseOrder||prior.customerPoTotalCents!=null)return {status:'existing_workflow',next:'Resume the original proposal in its native review; do not discard document evidence or pricing decisions.'};
  const header={...prior.header,customerId:prior.customerId,contactId:prior.contactId,dueDate:prior.dueDate};
  const parsed=entryHeader.safeParse(header),rows=prior.preparationLines??prior.lines;
  if(!parsed.success||!Array.isArray(rows)||rows.length>100)return {status:'existing_workflow',next:'The saved fields require the original order review.'};
  const lines=[];
  for(const row of rows){if(!row||row.overridePriceCents!=null||row.productionNotes||row.optionsText||row.entry?.overridePriceCents!=null||row.entry?.productionNotes||row.entry?.optionsText)return {status:'existing_workflow',next:'Preserve the saved pricing, notes or option instructions in the original order review.'};
    const values=row.optionSelections??Object.fromEntries(Object.entries(row.pbv2Selections?.selected??{}).filter(([k])=>['explicit','default_accepted'].includes(row.pbv2SelectionSources?.[k])).map(([k,v])=>[k,(v as {value:unknown}).value]));
    const line=draftLine.safeParse({productId:row.productId??undefined,quantity:row.quantity??undefined,width:row.width??undefined,height:row.height??undefined,description:row.description??row.entry?.description,selections:Object.entries(values).map(([key,value])=>({key,value}))});if(!line.success)return {status:'existing_workflow',next:'The saved configuration requires the original order review.'};lines.push(line.data);
  }
  return {status:'collecting',draft:{requestId:row.id,header:parsed.data,lines,routeAfterSave:'save_only'},next:'Keep the request ID. Verify fields and live choices with orders.checkEntryFields, fill only the missing information, then request a new native review.'};
}
export const previousOrderEntry=defineStaffRead({id:'orders.pendingEntry',description:'Read an earlier pending order in this same staff conversation without changing its historical command or approval.',available:entryGrant,authorize:()=>{},input:z.object({}).strict(),transports:[{method:'GET',path:'/api/assistant/conversations/:conversationId/order-entry'}],evidence:pureReadEvidence({},pendingEntry),read:pendingEntry});

async function configuration(organizationId:string, input:z.infer<typeof config>, selectorHashes?:string[]) {
  const [row] = await db.select({product:products, tree:pbv2TreeVersions.treeJson}).from(products).innerJoin(pbv2TreeVersions,and(eq(pbv2TreeVersions.organizationId,products.organizationId),eq(pbv2TreeVersions.productId,products.id),eq(pbv2TreeVersions.id,products.pbv2ActiveTreeVersionId),eq(pbv2TreeVersions.status,'ACTIVE')))
    .where(and(eq(products.organizationId,organizationId),eq(products.id,input.productId),eq(products.isActive,true))).limit(1);
  if (!row) throw new StaffOperationError(404,'Active configured product not found.');
  const tree = row.tree as OptionTreeV2, selected = canonicalDefaultOrderSelections(tree);
  let selections=input.selections ?? [];
  if (selectorHashes?.length) {
    const candidates=new Map<string,{key:string,value:string}>();
    for (const node of Object.values(tree.nodes)) for (const choice of node.choices ?? []) {
      const candidate={key:getPbv2SelectionKey(node),value:String(choice.value)};
      candidates.set(fingerprint(candidate),candidate);
    }
    selections=selectorHashes.map(hash=>{
      const candidate=candidates.get(hash);
      if (!candidate) throw new StaffOperationError(403,'Read receipt unavailable');
      return candidate;
    });
  }
  const keys = new Set<string>();
  for (const {key,value} of selections) {
    if(keys.has(key)||['constructor','prototype','__proto__'].includes(key)) throw new StaffOperationError(400,'Invalid or duplicate selection key.');
    keys.add(key);selected.selected[key]={value};
  }
  const groups = orderIntakeOptionGroups(tree,selected);
  for (const {key,value} of selections) if (!groups.some(g=>g.selectionKey===key && g.choices.some(c=>c.value===value))) throw new StaffOperationError(400,'Selection is not a visible choice for this product.');
  return {product:row.product,tree,selected,groups};
}

async function entryChoices(organizationId:string,input:z.infer<typeof config>,selectorHashes?:string[]) {
  const {product,groups}=await configuration(organizationId,input,selectorHashes);
  return {productId:product.id,name:product.name,treeVersionId:product.pbv2ActiveTreeVersionId,groups};
}

export const orderEntryChoices = defineStaffRead({id:'orders.entryChoices',description:'Inspect current order entry choices for an active configured product.',input:config,
  evidence:dynamicChoiceEvidence<Awaited<ReturnType<typeof entryChoices>>>({target:result=>result.productId,selectors:input=>config.parse(input).selections ?? [],
    reload:(actor,productId,selectors)=>entryChoices(actor.organizationId,{productId},selectors)}),
  transports:[{method:'GET',path:'/api/orders/entry-choices/:productId'}],available:()=>true,authorize:()=>{},async read({organizationId},input){
    return entryChoices(organizationId,input);
  }});

export async function pricedOrderEntry(organizationId:string,userId:string,input:z.infer<typeof orderEntryInput>) {
  const {customerId,contactId}=input.header;
  if (!customerId && !contactId) throw new StaffOperationError(400,'Select a customer or contact.');
  const [customer]=customerId ? await db.select({id:customers.id,name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,organizationId),eq(customers.id,customerId))) : [];
  const [contact]=contactId ? await db.select({id:customerContacts.id,customerId:customerContacts.customerId,first:customerContacts.firstName,last:customerContacts.lastName}).from(customerContacts).where(and(eq(customerContacts.organizationId,organizationId),eq(customerContacts.id,contactId))) : [];
  if ((customerId&&!customer)||(contactId&&!contact)||(customer&&contact&&contact.customerId!==customer.id)) throw new StaffOperationError(404,'Customer or contact not available for this order.');
  const seen=new Set<string>();
  const lines=await Promise.all(input.lines.map(async line=>{
    const {product,tree,selected,groups}=await configuration(organizationId,line);
    if(groups.some(g=>!line.selections?.some(s=>s.key===g.selectionKey))) throw new StaffOperationError(400,'Select each visible product option before review.');
    const size=resolveProductMeasurement(product,tree,line.width??null,line.height??null);
    const priced=await priceLineItem({organizationId,productId:product.id,quantity:line.quantity,...size.pricingDimensions,pbv2ExplicitSelections:Object.fromEntries(Object.entries(selected.selected).map(([k,v])=>[k,v.value])),pbv2TreeVersionIdOverride:product.pbv2ActiveTreeVersionId!});
    const files=[];
    for (const upload of line.uploads??[]) {
      if(seen.has(upload.uploadId)) throw new StaffOperationError(400,'An upload can be linked only once.');seen.add(upload.uploadId);
      const {loadUploadSessionMeta}=await import('../services/chunkedUploads');
      const meta=await loadUploadSessionMeta(upload.uploadId).catch(()=>null);
      if (!meta || meta.organizationId!==organizationId || meta.createdByUserId!==userId || meta.purpose!=='order-attachment' || meta.orderId || meta.linkedAt || meta.status!=='finalized' || !meta.checksum || new Date(meta.expiresAt).getTime()<=Date.now()) throw new StaffOperationError(404,'Finalized artwork for this actor was not found.');
      files.push({...upload,name:meta.originalFilename,size:meta.sizeBytes,checksum:meta.checksum});
    }
    const cents=priced.lineTotalCents;
    return {detail:{productId:product.id,name:product.name,version:priced.pbv2TreeVersionId,description:line.description??product.name,quantity:line.quantity,dimensions:size.physicalDimensions,selections:line.selections??{},totalCents:cents,files},
      native:{productId:product.id,description:line.description??product.name,quantity:line.quantity,width:size.physicalDimensions.widthIn,height:size.physicalDimensions.heightIn,unitPrice:cents/100/line.quantity,totalPrice:cents/100,selectedOptions:priced.pbv2SnapshotJson.selectedOptions,optionSelectionsJson:selected,pbv2SnapshotJson:priced.pbv2SnapshotJson,pbv2TreeVersionId:priced.pbv2TreeVersionId,pendingOrderAttachmentUploadIds:files.map(f=>f.uploadId),pendingOrderArtworkAllocations:files.map(f=>({...f,allocationSource:'manual'}))}};
  }));
  return {customer,contact,lines};
}
