import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { materials, purchaseOrders, vendorDocumentDraftSchema, vendors } from '@shared/schema';
import { reviewedPurchaseMaterialSchema } from '@shared/vendorDocumentReview';
import { normalizeMaterialUnit } from '@shared/materialUnits';
import { purchasePaymentMethods } from '@shared/purchaseOrderWorkflow';
import { AccountingRepository } from '../../storage/accounting.repo';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from '../../operations';
import { readVendorDocumentIdentity, applyVendorDocument, type VendorDocumentInput } from './vendorDocumentService';
import { purchaseDraftWire } from './purchaseOrderOperations';

const id = z.string().min(1).max(200);
const input = z.object({sourceId:id, vendorId:id,invoiceRef:z.string().trim().min(1).max(200).nullable(),
  documentType:z.enum(['estimate','order_confirmation','final']).optional(), documentDate:z.string().date().nullish(),
  separateDraftConfirmed:z.boolean().optional(),reviewedMaterials:z.array(reviewedPurchaseMaterialSchema).max(500).optional(),
  target:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('existing'),purchaseOrderId:id,expectedVersion:z.number().int().nonnegative()}).strict(),
    z.object({kind:z.literal('draft'),data:purchaseDraftWire.extend({expectedTaxProvisional:z.literal(true).optional()}).superRefine((v,ctx)=>{
      const parsed=vendorDocumentDraftSchema.safeParse(v);
      if(!parsed.success) for(const issue of parsed.error.issues) ctx.addIssue(issue);
    })}).strict(),
  ])}).strict();
type Original=VendorDocumentInput['original'];
type Actor=StaffOperationActor;
type Tx=StaffOperationTransaction;
type ResolveOriginal=(a:Actor,sourceId:string,tx?:Tx)=>Promise<Original>;
const unavailable=(message:string)=>new StaffOperationError(409,message);
export function registerVendorDocumentOperation(registry:StaffOperationRegistry, resolve:ResolveOriginal) {
  // Reuse the exact resolved bytes in the confirming transaction. A storage
  // provider must not be consulted again after comparison with the saved review.
  const checked=new WeakMap<Tx,{key:string;save:VendorDocumentInput}>();
  const cacheKey=(a:Actor,i:z.output<typeof input>)=>JSON.stringify([a.organizationId,a.userId,i]);
  async function prepare(a:Actor,i:z.output<typeof input>,separate:boolean,tx?:Tx,legacy=false) {
    const q=tx??db, org=a.organizationId;
    const original=await resolve(a,i.sourceId,tx);
    if (original.attachmentId!==i.sourceId || !original.bytes.length || original.bytes.length>10*1024*1024 || createHash('sha256').update(original.bytes).digest('hex')!==original.sha256) throw unavailable('The original document has changed.');
    const [vendor]=await q.select({id:vendors.id,name:vendors.name,isActive:vendors.isActive,paymentTerms:vendors.paymentTerms}).from(vendors).where(and(eq(vendors.organizationId,org),eq(vendors.id,i.vendorId)));
    if (!vendor?.isActive) throw unavailable('Select an active vendor in this organization.');
    if (!i.invoiceRef && i.documentType!=='estimate') throw unavailable('A final vendor document requires a vendor reference.');
    const prior=await readVendorDocumentIdentity({organizationId:org,vendorId:i.vendorId,attachmentId:i.sourceId,sha256:original.sha256,invoiceRef:i.invoiceRef},q);
    if (prior.status==='conflict') throw unavailable('Vendor invoice and original document identities conflict.');
    const target=i.target.kind==='draft'?{kind:'draft' as const,data:vendorDocumentDraftSchema.parse(i.target.data)}:i.target;
    if (target.kind==='draft' && (target.data.vendorId!==vendor.id || target.data.expectedTaxProvisional && i.documentType!=='order_confirmation')) throw unavailable('Draft terms and source document do not match.');
    const existing=target.kind==='existing' ? (await q.select({id:purchaseOrders.id,number:purchaseOrders.poNumber,version:purchaseOrders.version}).from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,org),eq(purchaseOrders.vendorId,vendor.id),eq(purchaseOrders.id,target.purchaseOrderId))))[0] : null;
    if (target.kind==='existing' && (!existing || (prior.status==='duplicate' ? prior.purchaseOrderId!==existing.id : existing.version!==target.expectedVersion))) throw unavailable('The target purchase order is unavailable or has changed.');
    // A same-vendor PO is a possible target, not a document identity match.
    // Resolve exact duplicates above; never give them a create override.
    const candidateQuery=q.select({id:purchaseOrders.id,number:purchaseOrders.poNumber}).from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,org),eq(purchaseOrders.vendorId,vendor.id))).orderBy(purchaseOrders.id);
    const candidates=target.kind==='draft' && prior.status==='new' ? await (separate?candidateQuery:candidateQuery.limit(1)) : [];
    if (candidates.length && !separate && !(legacy && i.separateDraftConfirmed && !tx)) throw unavailable('This vendor already has purchase orders. Use purchase_orders.search to select one, or review purchase_orders.separate_vendor_draft with human confirmation.');
    if (separate && (!candidates.length || target.kind!=='draft')) throw unavailable('A separate draft requires an existing vendor purchase order and a new document.');
    const materialIds=Array.from(new Set([...(target.kind==='draft'?target.data.lineItems.flatMap(l=>l.materialId?[l.materialId]:[]):[]),...(i.reviewedMaterials??[]).map(m=>m.id)]));
    const terms=materialIds.length?await q.select({id:materials.id,name:materials.name,sku:materials.sku,vendorSku:materials.vendorSku,conversion:materials.inventoryUnitsPerPurchaseUnit,minimum:materials.minimumPurchaseQuantity,purchaseUnit:materials.vendorCostUnit,inventoryUnit:materials.inventoryUnit,preferredVendorId:materials.preferredVendorId}).from(materials).where(and(eq(materials.organizationId,org),eq(materials.isActive,true),inArray(materials.id,materialIds))).orderBy(materials.id):[];
    if (terms.length!==materialIds.length || i.reviewedMaterials?.some(m=>{const current=terms.find(t=>t.id===m.id);return !current||Object.entries(m).some(([k,v])=>current[k as keyof typeof current]!==v);})) throw unavailable('Material purchasing terms have changed.');
    const {bytes,...source}=original;
    const draft=!legacy && prior.status==='new' && target.kind==='draft' ? target.data : null;
    const values=draft?await new AccountingRepository(q).prepareDraftValues(q,org,{...draft,createdByUserId:a.userId},vendor):null;
    const lines=values?.lineValues.map(line=>{
      const material=terms.find(m=>m.id===line.materialId);
      if (material && !normalizeMaterialUnit(material.inventoryUnit)) throw unavailable('Selected material requires a configured inventory unit.');
      return {...line,materialName:material?.name??null,materialSku:material?.sku??null,materialKind:material?'Catalog material':'Free text'};
    });
    // A generated charge ID is not an input and must not invalidate the next preview.
    // Capture the deterministic writer fields, including defaults, separately from what was supplied.
    const accounting=draft && values ? {...values.header,issueDate:values.header.issueDate.toISOString(),expectedDate:values.header.expectedDate?.toISOString()??null,savedShippingTotal:values.header.shippingTotal,savedTaxTotal:values.header.taxTotal,shippingTotal:draft.shippingTotal??null,taxTotal:draft.taxTotal??null,otherCharges:values.header.otherCharges.map(({id,...charge},index)=>({...charge,label:charge.description,id:draft.otherCharges?.[index].id??null})),lines} : null;
    const reviewedMaterials=terms.map(({name,sku,vendorSku,...term})=>term);
    const details={source:{...source,sizeBytes:bytes.length},vendor,existing,identity:prior,materials:legacy?reviewedMaterials:terms,review:i,...(!legacy && {accounting,separateDraft:{required:!!candidates.length,candidates:candidates.slice(0,20),candidateCount:candidates.length,...(candidates.length>20 && {candidateSetDigest:createHash('sha256').update(JSON.stringify(candidates)).digest('hex')})}})};
    return {details,save:{...i,target,organizationId:org,userId:a.userId,original,separateDraftConfirmed:separate,reviewedMaterials}};
  }
  // The v1 operation's exact details are already fingerprinted in saved proposals.
  // New formats must not silently upgrade those historical inputs or approvals.
  for (const separate of [false,true]) {
    const mode=separate?'separate':'review';
    const preview=async(a:Actor,i:z.output<typeof input>,tx?:Tx,legacy=false)=>{const {details,save}=await prepare(a,i,separate,tx,legacy);if(tx&&!legacy)checked.set(tx,{key:mode+cacheKey(a,i),save});return {summary:(details.identity.status==='duplicate'?'Return the existing document link':i.target.kind==='draft'?'Create a tracking draft with this original':'Attach this original to the selected purchase order')+'. No issue, receipt or payment.',details,revision:details.source.sha256};};
    registry.register(defineStaffProtected({id:separate?'purchase_orders.separate_vendor_draft':'purchase_orders.apply_vendor_document',version:separate?'1':'2',description:separate?'Create a separate tracking draft despite existing POs for the vendor. Requires human confirmation.':'Prepare GO review of a vendor original for draft or existing PO. Unknown tax: omit taxTotal. Payment/job link optional. Include materialId when an authorized catalog lookup verifies the selected material; omitting it creates a free-text line whose receipt does not update material stock.',
     inputGuidance:{
       'target.data.lineItems[].quantityOrdered':'Positive decimal quantity with up to two fractional digits.',
       'target.data.lineItems[].materialId':'Use the ID from a verified purchase_orders.material_options result when linking a catalog material. A vendor SKU or description alone is not a catalog link. Omit only for an intentional free-text line.',
       'target.data.taxTotal':'Omit when the document does not supply tax; do not use zero for an unknown amount. Set expectedTaxProvisional only when intentionally estimating a zero-tax tracking total.',
       'target.data.paymentMethod':`Optional. Omit unless the document or user establishes one of: ${purchasePaymentMethods.map(method=>method.id).join(', ')}. Card details are evidence, not a recorded payment.`,
       'target.data.relatedOrderId':'Optional. Omit unless an authorized order match is established.',
       'target.data.issueDate':'Required tracking draft issue date. Use a verified source date when available; otherwise use the current date for the draft and leave documentDate null. A filename date is not verified.',
       documentDate:'The date printed on the source document, or null when unverified. A date inferred only from its filename is not a verified document date.',
     },
    ...(!separate && {historicalPreviews:{'1':(a:Actor,i:z.output<typeof input>)=>preview(a,i,undefined,true)}}),
    ...(separate && {humanChallenge:{kind:'type_phrase' as const,phrase:'CREATE SEPARATE DRAFT'}}),input:separate?input.omit({separateDraftConfirmed:true}):input,transports:[{method:'POST',path:'/api/purchase-orders/vendor-documents'+(separate?'/separate':'')}],effects:['vendor_document.attach_original','purchase_order.create_only_if_draft_target'],
     choices:async(a:Actor)=>{
       const [materialPage,vendorPage]=await Promise.all([registry.read('purchase_orders.material_options',a,{limit:10}) as Promise<{materials:unknown[];nextPage:number|null}>,registry.read('vendors.search',a,{isActive:true,limit:10}) as Promise<{vendors:{id:string;name:string}[];nextPage:number|null}>]);
       return {vendorId:{lookup:'vendors.search',filters:{isActive:true},options:vendorPage.vendors.map(({id,name})=>({id,name})),nextPage:vendorPage.nextPage},'target.data.lineItems[].materialId':{lookup:'purchase_orders.material_options',optional:true,whenOmitted:'Free text',options:materialPage.materials,nextPage:materialPage.nextPage},'target.purchaseOrderId':{lookup:'purchase_orders.search',filterBy:'vendorId'}};
     },
     available:a=>hasAdminOrOwnerOperationalRole(a.organizationRole),authorize:()=>{},
    preview,
    execute:async(a,i,tx)=>{const prepared=checked.get(tx);checked.delete(tx);return applyVendorDocument(prepared?.key===mode+cacheKey(a,i)?prepared.save:(await prepare(a,i,separate,tx)).save,undefined,tx);},
  }));
  }
}
