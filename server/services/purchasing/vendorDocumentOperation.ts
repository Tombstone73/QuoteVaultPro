import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { materials, purchaseOrders, vendorDocumentDraftSchema, vendors } from '@shared/schema';
import { reviewedPurchaseMaterialSchema } from '@shared/vendorDocumentReview';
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
    z.object({kind:z.literal('draft'),data:purchaseDraftWire.extend({expectedTaxProvisional:z.literal(true).optional()}).refine(v=>vendorDocumentDraftSchema.safeParse(v).success)}).strict(),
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
  async function prepare(a:Actor,i:z.output<typeof input>,tx?:Tx) {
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
    if (target.kind==='draft' && prior.status==='new' && !i.separateDraftConfirmed && (await q.select({id:purchaseOrders.id}).from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,org),eq(purchaseOrders.vendorId,vendor.id))).limit(1)).length) throw unavailable('Choose an existing purchase order or confirm a separate draft.');
    const materialIds=Array.from(new Set([...(target.kind==='draft'?target.data.lineItems.flatMap(l=>l.materialId?[l.materialId]:[]):[]),...(i.reviewedMaterials??[]).map(m=>m.id)]));
    const terms=materialIds.length?await q.select({id:materials.id,conversion:materials.inventoryUnitsPerPurchaseUnit,minimum:materials.minimumPurchaseQuantity,purchaseUnit:materials.vendorCostUnit,inventoryUnit:materials.inventoryUnit,preferredVendorId:materials.preferredVendorId}).from(materials).where(and(eq(materials.organizationId,org),eq(materials.isActive,true),inArray(materials.id,materialIds))).orderBy(materials.id):[];
    if (terms.length!==materialIds.length || i.reviewedMaterials?.some(m=>{const current=terms.find(t=>t.id===m.id);return !current||Object.entries(m).some(([k,v])=>current[k as keyof typeof current]!==v);})) throw unavailable('Material purchasing terms have changed.');
    const {bytes,...source}=original;
    const details={source:{...source,sizeBytes:bytes.length},vendor,existing,identity:prior,materials:terms,review:i};
    return {details,save:{...i,target,organizationId:org,userId:a.userId,original,reviewedMaterials:terms}};
  }
  registry.register(defineStaffProtected({id:'purchase_orders.apply_vendor_document',version:'1',description:'Attach an original vendor document to an existing PO or create a tracking draft with that original.',
    input,transports:[{method:'POST',path:'/api/purchase-orders/vendor-documents'}],effects:['vendor_document.attach_original','purchase_order.create_only_if_draft_target'],
    available:a=>hasAdminOrOwnerOperationalRole(a.organizationRole),authorize:()=>{},
    preview:async(a,i,tx)=>{const {details,save}=await prepare(a,i,tx);if(tx)checked.set(tx,{key:cacheKey(a,i),save});return {summary:(details.identity.status==='duplicate'?'Return the existing document link':i.target.kind==='draft'?'Create a tracking draft with this original':'Attach this original to the selected purchase order')+'. No issue, receipt or payment.',details,revision:details.source.sha256};},
    execute:async(a,i,tx)=>{const prepared=checked.get(tx);checked.delete(tx);return applyVendorDocument(prepared?.key===cacheKey(a,i)?prepared.save:(await prepare(a,i,tx)).save,undefined,tx);},
  }));
}
