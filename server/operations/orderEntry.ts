import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { customers, customerContacts, products, pbv2TreeVersions,assistantOrderIntakeSessions, aiMessages, aiExecutionPlans, userOrganizations } from '@shared/schema';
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

import { readNativeReview, nativeReviewAction } from '../services/assistant/execution/nativeOperationReview';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { summarizeCatalogCalculation } from '../services/pricing/catalogCalculation';
import { checkOrderIdentifiers } from '@shared/orderIntakePolicy';
import { loadOrderIdentifierPolicy } from '../services/orders/orderIntakePolicy';
import { readChatOrderArtwork, type ReviewedChatArtwork } from '../services/orders/chatOrderArtwork';

const money = z.number().int().min(0).max(100_000_000);
const poLine = z.object({
  number: z.number().int().positive(), description: z.string().min(1).max(2000),
  quantity: z.number().int().positive().max(1000000), width: z.number().positive().optional(), height: z.number().positive().optional(),
  price: z.object({basis:z.enum(['unit','extended']), amountCents:money}).strict().nullable().describe('Null only when no price was supplied.'),
}).strict();
const decision = z.object({ basis:z.enum(['customer','catalog']), comparison:z.string().regex(/^[a-f0-9]{64}$/).optional().describe('Optional. In this conversation omit to use the latest disclosed revision for this PO line. Otherwise copy the exact returned revision.'),
  reason:z.string().trim().min(1).max(500).describe('Explicit staff decision after seeing this variance.') }).strict();
const id = z.string().min(1).max(128);
const selections = z.array(z.object({key:id,value:z.string().min(1).max(256)}).strict()).max(100);
const config = z.object({productId:id, selections:selections.optional()}).strict();
const artworkAssignment = z.object({
  role: z.enum(['artwork', 'reference']),
  productionQuantity: z.number().int().positive().nullable(),
  productionGroupId: z.string().max(128).nullable(),
}).strict();
const upload = z.union([
  artworkAssignment.extend({ uploadId: z.string().uuid() }),
  artworkAssignment.partial().extend({ attachmentId: z.string().uuid().describe('ID of an active New Chat attachment assigned to this line.') }),
]);
type EntryArtwork = {
  uploadId: string; role: 'artwork' | 'reference'; productionQuantity: number | null; productionGroupId: string | null;
  name: string; size: number; checksum: string; chatSource?: ReviewedChatArtwork;
};
const entryDate=z.string().max(40).refine(v=>Number.isFinite(Date.parse(v)),'Invalid order date').nullable().optional();
const entryHeader=orderPreparationHeaderSchema.pick({customerId:true,contactId:true,label:true,poNumber:true,priority:true,notesInternal:true,shippingMethod:true,shippingMode:true,shippingInstructions:true}).extend({
  taxOverrideMode:z.enum(["auto","exempt"]).optional(), dueDate:entryDate,promisedDate:entryDate,requestedDueDate:entryDate,productionDueDate:entryDate,deadlineJson:boundedStaffDocument(orderDeadlineStateSchema).nullable().optional(),
  discount:z.number().min(0).max(1000000).optional(),trackingNumber:z.string().max(100).optional(),carrier:z.string().max(100).optional(),
});
export const orderEntryInput = z.object({ requestId:z.string().uuid(), header:entryHeader, routeAfterSave:z.enum(['route_eligible','save_only']).optional(),
  printedTotalCents:money.optional(), acceptHeaderDifference:z.boolean().optional().describe('True when staff chose the line amounts after the printed header discrepancy was disclosed. Preserve printedTotalCents; do not adjust a line.'),
  lines:z.array(config.extend({poLine:poLine.optional(),resolution:decision.optional(),quantity:z.number().int().positive().max(1000000),width:z.number().positive().optional(),height:z.number().positive().optional(),description:z.string().max(2000).optional(),uploads:z.array(upload).max(20).optional()})).min(1).max(100),
}).strict();

const entryGrant=(actor:StaffOperationActor)=>actor.permissions.includes('assistant.orders.create');
async function authorizeOrderPricing(actor:StaffOperationActor) {
  const [member]=await db.select({id:userOrganizations.userId}).from(userOrganizations)
    .where(and(eq(userOrganizations.organizationId,actor.organizationId),eq(userOrganizations.userId,actor.userId))).limit(1);
  if(!member || !entryGrant(actor)) throw new StaffOperationError(403,'Order entry permission required.');
}
const draftLine=orderEntryInput.shape.lines.element.partial();
const draftInput=z.object({header:entryHeader.optional(),lines:z.array(draftLine).max(100).optional()}).strict();
export const investigateOrderEntry=defineStaffRead({id:'orders.checkEntryFields',description:'Check incomplete order-entry fields. Returns missing or invalid field paths and visible configured choices; does not persist or price an order. Use orders.createConfigured for the final review.',input:draftInput,available:()=>true,authorize:()=>{},transports:[{method:'POST',path:'/api/orders/check-entry-fields'}],
  async read(actor,{header,lines}){
    const issues:{path:string;message:string}[]=[],choices:{index:number;groups:Awaited<ReturnType<typeof entryChoices>>['groups']}[]=[];
    const identifierPolicy = await loadOrderIdentifierPolicy(actor.organizationId);
    const { issue } = checkOrderIdentifiers(identifierPolicy, header);
    if (issue) issues.push({ path: 'header.' + issue.field, message: issue.message });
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
    return {identifierPolicy,issues,choices,next:issues.length?'Collect the missing fields.':'Request a fresh orders.createConfigured review; prices, artwork and policy are checked there.'};
  }});

// Persisted conversations may predate the native review format. Do not execute, mutate,
// or expose their raw intake JSON; in particular, do not turn an old ready card into a second order.
async function pendingEntry(actor:StaffOperationActor){
  const conversationId=actor.sourceContext?.conversationId;
  if(!conversationId||!entryGrant(actor))throw new StaffOperationError(403,'Order preparation unavailable.');
  const [row]=await db.select({id:assistantOrderIntakeSessions.id,intake:assistantOrderIntakeSessions.intakeJson,status:assistantOrderIntakeSessions.status}).from(assistantOrderIntakeSessions).where(and(eq(assistantOrderIntakeSessions.organizationId,actor.organizationId),eq(assistantOrderIntakeSessions.userId,actor.userId),eq(assistantOrderIntakeSessions.conversationId,conversationId),inArray(assistantOrderIntakeSessions.status,['collecting','preview_ready']))).orderBy(desc(assistantOrderIntakeSessions.updatedAt)).limit(1);
  if(!row)return await latestComparedEntry(actor,conversationId) ?? {status:'none'};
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
// A comparison is conversation evidence, not an intake session or an executable plan.
async function latestComparedEntry(actor:StaffOperationActor,conversationId:string) {
  const owned=and(eq(aiMessages.orgId,actor.organizationId),eq(aiMessages.actorUserId,actor.userId),
    eq(aiMessages.conversationId,conversationId),eq(aiMessages.role,'assistant'));
  const [recent]=await db.select({key:sql<string>`${aiMessages.operatorEvidence} #>> '{orderPriceComparisons,0,orderKey}'`}).from(aiMessages)
    .where(and(owned,sql`${aiMessages.operatorEvidence} #>> '{orderPriceComparisons,0,orderKey}' is not null`)).orderBy(desc(aiMessages.sequence)).limit(1);
  if(!recent) return null;
  const history=await db.select({id:aiMessages.id,evidence:aiMessages.operatorEvidence}).from(aiMessages)
    .where(and(owned,sql`${aiMessages.operatorEvidence}->'orderPriceComparisons' @> ${JSON.stringify([{orderKey:recent.key}])}::jsonb`)).orderBy(desc(aiMessages.sequence));
  const entries=new Map<number,{line:Entry['lines'][number];revision:string;catalogTotalCents?:number;customerTotalCents?:number|null}>();
  const changedSince=new Set<number>();
  const header:Entry['header']={};
  let printedTotalCents:number|undefined, requestId:string|undefined;
  for(const {evidence} of history) {
    if(evidence?.version!==3) continue;
    for(const observation of evidence.observations) {
      if(observation.toolName!=='orders.compareCustomerPrices') continue;
      const report=observation.data as {orderKey?:string;customerId?:string;poNumber?:string;header?:unknown;requestId?:string;
        lines?:{poLine?:{number:number};configuration?:object;revision?:string;catalogTotalCents?:number;customerTotalCents?:number|null;resolution?:unknown}[]};
      if((report.orderKey ?? fingerprint([report.customerId,report.poNumber]))!==recent.key) continue;
      const savedHeader=entryHeader.safeParse(report.header ?? {customerId:report.customerId,poNumber:report.poNumber});
      if(!savedHeader.success) continue;
      Object.assign(header,{...savedHeader.data,...header});
      requestId ??= report.requestId;
      for(const source of report.lines ?? []) {
        const prior=evidence.orderPriceComparisons?.find(c=>c.orderKey===recent.key && c.line===source.poLine?.number);
        if(!prior || (source.revision && source.revision!==prior.revision)) continue;
        printedTotalCents ??= prior.printedTotalCents;
        const line=orderEntryInput.shape.lines.element.safeParse({...source.configuration,poLine:source.poLine,resolution:source.resolution});
        if(!line.success) continue;
        const newer=entries.get(prior.line);
        if(!newer) entries.set(prior.line,{line:line.data,revision:prior.revision,catalogTotalCents:source.catalogTotalCents,customerTotalCents:source.customerTotalCents});
        else if(newer.revision!==prior.revision) changedSince.add(prior.line);
        else if(!changedSince.has(prior.line) && !newer.line.resolution && line.data.resolution) newer.line.resolution=line.data.resolution;
      }
    }
  }
  if(!entries.size) return null;
  const saved=Array.from(entries.values()).sort((a,b)=>a.line.poLine!.number-b.line.poLine!.number);
  if(!header.poNumber && !requestId) return {status:'recompare',next:'Supply the original PO identity for a fresh comparison.'};
  const identity=header.poNumber ? {header:{customerId:header.customerId,contactId:header.customerId?undefined:header.contactId,poNumber:header.poNumber}} : {requestId};
  const plans=aiExecutionPlans;
  const [lastPlan]=await db.select({status:plans.status,args:plans.sanitizedArguments,turnId:plans.turnId}).from(plans)
    .where(and(eq(plans.orgId,actor.organizationId),eq(plans.userId,actor.userId),eq(plans.conversationId,conversationId),eq(plans.action,nativeReviewAction),
      sql`${plans.sanitizedArguments} @> ${JSON.stringify({operation:'orders.createConfigured',snapshot:{input:identity}})}::jsonb`))
    .orderBy(desc(sql`${plans.status} = 'succeeded'`),desc(plans.createdAt)).limit(1);
  if(lastPlan?.status==='succeeded') return {status:'completed',header,next:'This order was already created. Find the saved order instead of preparing it again.'};
  if(lastPlan?.turnId && lastPlan.status==='awaiting_confirmation') {
    const review=readNativeReview(lastPlan.args,{organizationId:actor.organizationId,userId:actor.userId,conversationId,turnId:lastPlan.turnId});
    const reviewed=orderEntryInput.parse(review.snapshot.input);
    requestId ??= reviewed.requestId;
    const details=z.array(z.object({comparison:z.object({revision:z.string(),source:z.object({number:z.number()})}).nullable()})).safeParse(review.snapshot.preview.details.lines);
    if(details.success) for(let index=0;index<details.data.length;index++) {
      const item=details.data[index];
      const entry=item.comparison && entries.get(item.comparison.source.number);
      if(entry && item.comparison?.revision===entry.revision && !entry.line.resolution) entry.line.resolution=reviewed.lines[index]?.resolution;
    }
  }
  // An already persisted comparison message supplies a stable new request ID for a numbered PO.
  requestId ??= history.at(-1)?.id;
  const lines=saved.map(item=>item.line);
  const comparisons=[];
  for(const {line,revision,catalogTotalCents,customerTotalCents} of saved) {
    try {
      const priced=await pricedOrderEntry(actor.organizationId,actor.userId,{requestId:requestId ?? 'comparison',header,lines:[line]});
      const current=priced.lines[0],comparison=current.comparison!;
      const unchanged=revision===comparison.revision || revision===current.legacyRevision;
      if(!unchanged) delete line.resolution;
      comparisons.push({line:line.poLine!.number,status:unchanged?'unchanged':'recompare',reviewedRevision:revision,previousCatalogCents:catalogTotalCents,previousCustomerCents:customerTotalCents,
        customerTotalCents:comparison.customerTotalCents,catalogTotalCents:comparison.catalogTotalCents,product:comparison.product});
    } catch(error) {
      if(!(error instanceof StaffOperationError)) throw error;
      delete line.resolution;
      comparisons.push({line:line.poLine!.number,status:'recompare',reason:error.message});
    }
  }
  return {status:'compared',header,lines,requestId,printedTotalCents,comparisons,
    next:'Use these exact header and lines as entry inputs. Set resolution only on variances per staff choice. In this conversation omit resolution.comparison. Recompare only changed lines and disclose changed terms before GO.'};
}

export const previousOrderEntry=defineStaffRead({id:'orders.pendingEntry',description:'Recover this conversation’s last compared PO with exact entry inputs, per-line revisions and current prices, or an earlier pending intake. Reading does not prepare GO.',available:entryGrant,authorize:authorizeOrderPricing,input:z.object({}).strict(),transports:[{method:'GET',path:'/api/assistant/conversations/:conversationId/order-entry'}],evidence:pureReadEvidence({},pendingEntry),read:pendingEntry});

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

export async function pricedOrderEntry(organizationId:string,userId:string,input:z.infer<typeof orderEntryInput>, sourceContext?: StaffOperationActor['sourceContext']) {
  const {customerId,contactId}=input.header;
  if (!customerId && !contactId) throw new StaffOperationError(400,'Select a customer or contact.');
  const [customer]=customerId ? await db.select({id:customers.id,name:customers.companyName}).from(customers).where(and(eq(customers.organizationId,organizationId),eq(customers.id,customerId))) : [];
  const [contact]=contactId ? await db.select({id:customerContacts.id,customerId:customerContacts.customerId,first:customerContacts.firstName,last:customerContacts.lastName}).from(customerContacts).where(and(eq(customerContacts.organizationId,organizationId),eq(customerContacts.id,contactId))) : [];
  if ((customerId&&!customer)||(contactId&&!contact)||(customer&&contact&&contact.customerId!==customer.id)) throw new StaffOperationError(404,'Customer or contact not available for this order.');
  const seen=new Set<string>();
  const lines=await Promise.all(input.lines.map(async (line, index)=>{
    const {product,tree,selected,groups}=await configuration(organizationId,line);
    if(groups.some(g=>!line.selections?.some(s=>s.key===g.selectionKey))) throw new StaffOperationError(400,'Select each visible product option before review.');
    const size=resolveProductMeasurement(product,tree,line.width??null,line.height??null);
    const priced=await priceLineItem({organizationId,productId:product.id,quantity:line.quantity,...size.pricingDimensions,pbv2ExplicitSelections:Object.fromEntries(Object.entries(selected.selected).map(([k,v])=>[k,v.value])),pbv2TreeVersionIdOverride:product.pbv2ActiveTreeVersionId!});
    const files: EntryArtwork[] = [];
    for (const upload of line.uploads ?? []) {
      const sourceId = 'attachmentId' in upload ? upload.attachmentId : upload.uploadId;
      if (seen.has(sourceId)) throw new StaffOperationError(400, 'An upload can be linked only once. Check line ' + (index + 1) + '.');
      seen.add(sourceId);
      if ('attachmentId' in upload) {
        if (!sourceContext?.activeAttachmentIds.includes(sourceId)) {
          throw new StaffOperationError(404, 'Line ' + (index + 1) + ': attachment ' + sourceId + ' is unavailable in this chat.');
        }
        const role = upload.role ?? 'artwork';
        const file = await readChatOrderArtwork({ organizationId, userId, conversationId: sourceContext.conversationId }, sourceId, index + 1, role);
        files.push({ uploadId: sourceId, role, productionQuantity: upload.productionQuantity ?? null,
          productionGroupId: upload.productionGroupId ?? null, name: file.filename, size: file.buffer.length,
          checksum: fingerprint([file.source.fileRecordId, file.source.sha256]), chatSource: file.source });
      } else {
        const { loadUploadSessionMeta } = await import('../services/chunkedUploads');
        const meta = await loadUploadSessionMeta(upload.uploadId).catch(() => null);
        if (!meta || meta.organizationId !== organizationId || meta.createdByUserId !== userId ||
            meta.purpose !== 'order-attachment' || meta.orderId || meta.linkedAt || meta.status !== 'finalized' ||
            !meta.checksum || new Date(meta.expiresAt).getTime() <= Date.now()) {
          throw new StaffOperationError(404, 'Finalized artwork for this actor was not found.');
        }
        files.push({ ...upload, name: meta.originalFilename, size: meta.sizeBytes, checksum: meta.checksum });
      }
    }
    const cents=priced.lineTotalCents;
    const source=line.poLine;
    const customerTotalCents = source?.price ? source.price.amountCents * (source.price.basis === 'unit' ? source.quantity : 1) : null;
    if(customerTotalCents !== null && !Number.isSafeInteger(customerTotalCents)) throw new StaffOperationError(400,'Customer extended price is outside the supported range.');
    const calculation = summarizeCatalogCalculation(priced.pbv2SnapshotJson, size.physicalDimensions);
    const options = groups.map(group=>({option:group.label,choice:group.choices.find(choice=>choice.value===selected.selected[group.selectionKey]?.value)?.label ?? null}));
    const comparison = source ? {
      configuration:{productId:product.id,selections:line.selections ?? [],description:line.description,quantity:line.quantity,width:line.width,height:line.height},
      source, product:product.name, quantity:line.quantity, dimensions:size.physicalDimensions, options, calculation,
      catalogTotalCents:cents, customerTotalCents, differenceCents:customerTotalCents===null?null:cents-customerTotalCents,
      revision:fingerprint([organizationId,customer?.id ?? contact?.customerId ?? contact?.id,input.header.poNumber?.trim() || input.requestId,
        source,product.id,priced.pbv2TreeVersionId,selected.selected,line.quantity,size.physicalDimensions,options,calculation,cents]),
    } : null;
    // Only an exact match to an already saved v1 revision can reuse that review.
    const legacyRevision = source ? fingerprint([input.header.customerId,input.header.contactId,input.header.poNumber,source,product.id,
      priced.pbv2TreeVersionId,line.quantity,size.physicalDimensions,options,calculation,cents]) : null;
    const reviewedFiles = files.map(({ chatSource, uploadId, ...file }) => chatSource ? { ...file, attachmentId: uploadId } : { uploadId, ...file });
    const chatArtwork = files.flatMap(file => file.chatSource ? [{ id: file.uploadId, source: file.chatSource }] : []);
    return {legacyRevision,comparison,chatArtwork,detail:{productId:product.id,name:product.name,version:priced.pbv2TreeVersionId,description:line.description??product.name,quantity:line.quantity,dimensions:size.physicalDimensions,selections:line.selections??{},totalCents:cents,files:reviewedFiles,...(comparison && {comparison})},
      native:{productId:product.id,description:line.description??product.name,quantity:line.quantity,width:size.physicalDimensions.widthIn,height:size.physicalDimensions.heightIn,unitPrice:cents/100/line.quantity,totalPrice:cents/100,selectedOptions:priced.pbv2SnapshotJson.selectedOptions,optionSelectionsJson:selected,pbv2SnapshotJson:priced.pbv2SnapshotJson,pbv2TreeVersionId:priced.pbv2TreeVersionId,
        pendingOrderAttachmentUploadIds:files.map(f=>f.uploadId),
        pendingOrderArtworkAllocations:files.map(({ uploadId, role, productionQuantity, productionGroupId, chatSource }) => ({
          uploadId, role, productionQuantity, productionGroupId,
          allocationSource: chatSource && productionQuantity == null && productionGroupId == null ? 'automatic' : 'manual',
        }))}};
  }));
  return {customer,contact,lines};
}

type Entry = z.infer<typeof orderEntryInput>;
type Priced = Awaited<ReturnType<typeof pricedOrderEntry>>;
function poIdentity(input:Entry) {
  return fingerprint([input.header.customerId ?? input.header.contactId,input.header.poNumber?.trim() || input.requestId]);
}
function poArithmetic(input:Entry, priced:Priced) {
  const values=priced.lines.map(line=>line.comparison?.customerTotalCents);
  const sumCents=values.every((v):v is number=>v!=null)?values.reduce((a,b)=>a+b,0):null;
  return {printedTotalCents:input.printedTotalCents ?? null,sumCents,
    differenceCents:sumCents!=null && input.printedTotalCents!=null ? sumCents-input.printedTotalCents : null};
}
function comparisonNotice(line:NonNullable<Priced['lines'][number]['comparison']>) {
  const money=(cents:number)=>'$'+(cents/100).toFixed(2);
  const {source,calculation:c,dimensions,customerTotalCents:po,differenceCents:d}=line;
  const parts=[
    'PO '+(po==null?'price not supplied':money(po))+' · PH '+money(line.catalogTotalCents)+(d ? ' · PH is '+money(Math.abs(d))+(d>0?' higher.':' lower.') : '.'),
    'PO: '+source.quantity+' × '+source.description.slice(0,200)+(source.width && source.height?' at '+source.width+' × '+source.height+' in':'')+
      (source.price?.basis==='unit'?' ('+money(source.price.amountCents)+' each).':'.'),
    'Priced: '+line.quantity+' × '+line.product+(dimensions.widthIn && dimensions.heightIn?' at '+dimensions.widthIn+' × '+dimensions.heightIn+' in':'')+'.',
  ];
  if(c.finishedSqFtTotal!==null) parts.push('Finished area '+Number(c.finishedSqFtEach!.toFixed(4))+' sq ft each, '+Number(c.finishedSqFtTotal.toFixed(4))+' sq ft total.');
  if(c.formula) parts.push('PH formula: '+c.formula+' '+Object.entries(c.inputs).map(([k,v])=>k+'='+v).join(', ')+'.');
  if(c.rounding) parts.push('Rounded up from '+c.rounding.input+' to '+c.rounding.result+'.');
  if(c.billableSqFt!=null) parts.push('Billed area '+c.billableSqFt+' sq ft.');
  else if(c.rounding && c.finishedSqFtTotal!=null) parts.push('PH reports the rounding step above without a separate billed-area field.');
  if(c.billedSheets!=null) parts.push('Billed sheets: '+c.billedSheets+'.');
  if(c.configuredRates?.perSqftCents) parts.push('Configured area rate '+money(c.configuredRates.perSqftCents)+'/sq ft.');
  if(c.configuredRates?.perPieceCents) parts.push('Configured piece rate '+money(c.configuredRates.perPieceCents)+'/piece.');
  if(c.minimumApplied) parts.push(c.configuredRates?.minimumChargeCents ? 'Minimum charge '+money(c.configuredRates.minimumChargeCents)+' applied.' : 'Minimum charge applied.');
  if(c.tier) parts.push('Tier: '+c.tier+'.');
  if(!c.formula && !c.configuredRates) parts.push('The catalog did not return a rate breakdown.');
  parts.push('Base '+money(c.baseCents)+'; options '+money(c.optionsCents)+'.');
  if(line.options.length) parts.push(line.options.map(o=>o.option+': '+o.choice).join(', ')+'.');
  return parts.join(' ').slice(0,2000);
}

export const compareCustomerPrices=defineStaffRead({
  id:'orders.compareCustomerPrices',description:'Compare customer PO prices with configured sales-order lines, or reprice only a corrected line. Include original PO facts in poLine and actual finished dimensions on the configured line. Returns the selling-price calculation without preparing GO. Supply printedTotalCents only for the complete PO.',
  input:orderEntryInput.omit({routeAfterSave:true,acceptHeaderDifference:true}).extend({requestId:orderEntryInput.shape.requestId.optional(), alternativesForLine:z.number().int().positive().optional().describe('For both totals at ONE finished size, supply all order lines, this PO line number and the settled resolution basis on other variances.')}),
  available:entryGrant,authorize:authorizeOrderPricing,transports:[{method:'POST',path:'/api/orders/compare-customer-prices'}],
  async read(actor,request){
    if(!request.header.poNumber && !request.requestId) throw new StaffOperationError(400,'For a PO without a number, retain the same requestId across comparison and review.');
    const input={...request,requestId:request.requestId ?? 'comparison'};
    if(!input.lines.every(line=>line.poLine)) throw new StaffOperationError(400,'Supply each PO line number, description, quantity and stated price basis.');
    // This read prices finished specifications. Staged artwork is verified when preparing the order.
    const linesToPrice = request.lines.map(({uploads: _uploads, resolution: _resolution, ...line})=>line);
    const priced=await pricedOrderEntry(actor.organizationId,actor.userId,{...input,lines:linesToPrice});
    const lines=priced.lines.map(line=>line.comparison!);
    if(new Set(lines.map(l=>l.source.number)).size!==lines.length) throw new StaffOperationError(400,'Use distinct PO line numbers.');
    let alternatives;
    if(request.alternativesForLine!=null) {
      const target=lines.find(line=>line.source.number===request.alternativesForLine);
      if(!target || target.customerTotalCents==null) throw new StaffOperationError(400,'Select a stated customer price on a compared PO line.');
      const {latest}=await disclosedComparisons(actor,input);
      if(Array.from(latest.keys()).some(number=>!lines.some(line=>line.source.number===number))) {
        throw new StaffOperationError(400,'Include all previously compared PO lines to calculate both order totals.');
      }
      let settledCents=0;
      for(let index=0;index<lines.length;index++) {
        const line=lines[index];
        if(line===target) continue;
        const basis=request.lines[index].resolution?.basis;
        if(line.differenceCents && !basis) throw new StaffOperationError(400,'Indicate the chosen price for PO line '+line.source.number+' before totaling alternatives.');
        if(basis==='customer' && line.customerTotalCents==null) throw new StaffOperationError(400,'No customer price supplied for PO line '+line.source.number+'.');
        settledCents+=basis==='customer' ? line.customerTotalCents! : line.catalogTotalCents;
      }
      alternatives={line:target.source.number,dimensions:target.dimensions,quantity:target.quantity,settledCents,
        withCatalogCents:settledCents+target.catalogTotalCents,withCustomerCents:settledCents+target.customerTotalCents};
    }
    return {orderKey:poIdentity(input),customerId:input.header.customerId,poNumber:input.header.poNumber,entryHeader:input.header,requestId:request.requestId,
      lines:lines.map((line,index)=>({...line,...(line.differenceCents && request.lines[index].resolution ? {resolution:request.lines[index].resolution} : {}),notice:comparisonNotice(line)})),header:poArithmetic(input,priced),alternatives};
  },
});

async function disclosedComparisons(actor:StaffOperationActor,input:Entry) {
  const chat=actor.sourceContext;
  const key=poIdentity(input);
  const saved=chat ? await db.select({comparisons:sql<NonNullable<import('@shared/assistantOperatorEvidence').AssistantOperatorEvidence['orderPriceComparisons']>>`${aiMessages.operatorEvidence}->'orderPriceComparisons'`}).from(aiMessages).where(and(
    eq(aiMessages.orgId,actor.organizationId),eq(aiMessages.conversationId,chat.conversationId),eq(aiMessages.actorUserId,actor.userId),
    eq(aiMessages.role,'assistant'),sql`${aiMessages.operatorEvidence}->'orderPriceComparisons' @> ${JSON.stringify([{orderKey:key}])}::jsonb`,
  )).orderBy(desc(aiMessages.sequence)) : [];
  let lastPrinted:number|undefined;
  const latest=new Map<number,string>();
  for(const row of saved) for(const c of row.comparisons ?? []) {
    if(c.orderKey!==key) continue;
    lastPrinted ??= c.printedTotalCents;
    if(!latest.has(c.line)) latest.set(c.line,c.revision);
  }
  return {latest,lastPrinted};
}

export async function reconcileCustomerPrices(actor:StaffOperationActor,input:Entry,priced:Priced) {
  const chat=actor.sourceContext;
  const hasPriceEvidence = input.printedTotalCents != null || input.lines.some(line => line.poLine || line.resolution);
  if (!input.header.poNumber?.trim() && !hasPriceEvidence) return;

  const {latest,lastPrinted}=await disclosedComparisons(actor,input);
  // A customer PO can be an identifier supplied by staff. Preserve review of
  // actual PO documents and previously compared lines in the same conversation.
  const artworkIds = new Set(input.lines.flatMap(line => (line.uploads ?? []).flatMap(file => 'attachmentId' in file ? [file.attachmentId] : [])));
  const hasUnassignedDocument = Boolean(input.header.poNumber?.trim() && chat?.activeAttachmentIds.some(id => !artworkIds.has(id)));
  if (!hasPriceEvidence && !latest.size && lastPrinted == null && !hasUnassignedDocument) return;
  if (!input.lines.every(line => line.poLine))
    throw new StaffOperationError(400,'Use orders.compareCustomerPrices with each original PO line and its stated price. Record null only for an unpriced line.');
  if(lastPrinted!=null && input.printedTotalCents!==lastPrinted) throw new StaffOperationError(409,'Keep the printed PO header total in the review.');
  const seen=new Set<number>();
  for(let index=0;index<priced.lines.length;index++) {
    const line=priced.lines[index];
    const comparison=line.comparison;
    if(!comparison) continue;
    const {source,differenceCents,customerTotalCents}=comparison;
    if(seen.has(source.number)) throw new StaffOperationError(400,'Duplicate customer PO line number.');
    seen.add(source.number);
    const reviewed=latest.get(source.number);
    if(reviewed && reviewed===line.legacyRevision) comparison.revision=reviewed;
    const revision=comparison.revision;
    if(reviewed && reviewed!==revision) throw new StaffOperationError(409,
      'PO line '+source.number+' ('+comparison.product+') does not match its last disclosed comparison. Read orders.pendingEntry for its saved input. Recompare this line with its current finished configuration and show any changed terms before preparing again.');
    const resolution=input.lines[index].resolution;
    if(differenceCents==null || differenceCents===0) {
      if(resolution) throw new StaffOperationError(400,'This line has no selling-price variance to resolve.');
      continue;
    }
    if(!resolution || (resolution.comparison ?? reviewed)!==revision || (chat && reviewed!==revision))
      throw new StaffOperationError(409,'Unresolved customer line price on PO line '+source.number+' ('+comparison.product+'). Use its exact disclosed revision or omit comparison in this conversation. If newly priced, show the variance to staff first.');
    if(resolution.basis==='customer'){
      const [membership]=await db.select({role:userOrganizations.role}).from(userOrganizations).where(and(eq(userOrganizations.organizationId,actor.organizationId),eq(userOrganizations.userId,actor.userId))).limit(1);
      if(!hasAdminOrOwnerOperationalRole(membership?.role)) throw new StaffOperationError(403,'Using a negotiated price requires the existing order pricing override permission.');
      const cents=customerTotalCents!;
      Object.assign(line.native,{priceOverride:{mode:"override_total_after_margin",valueCents:cents},overrideReason:resolution.reason,overridePriceCents:cents,unitPrice:cents/100/line.native.quantity,totalPrice:cents/100,
        specsJson:{assistantOverrideReason:resolution.reason,customerPoLine:source.number,canonicalTotalCents:comparison.catalogTotalCents}});
      line.detail.totalCents=cents;
    }
    Object.assign(line.detail,{resolution});
  }
  if(Array.from(latest.keys()).some(number=>!seen.has(number))) throw new StaffOperationError(409,'Include all previously compared PO lines.');
  if(poArithmetic(input,priced).differenceCents && !input.acceptHeaderDifference) throw new StaffOperationError(409,'The printed PO total differs from the sum of its lines. Confirm the separate header difference.');
}
