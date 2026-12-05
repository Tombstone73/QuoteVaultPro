import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { customers, customerContacts, products, pbv2TreeVersions } from '@shared/schema';
import type { OptionTreeV2 } from '@shared/optionTreeV2';
import { resolveProductMeasurement } from '@shared/productMeasurementMode';
import { db } from '../db';
import { priceLineItem } from '../services/pricing/PricingService';
import { canonicalDefaultOrderSelections, orderIntakeOptionGroups } from '../services/assistant/orderIntakeSelections';
import { orderPreparationHeaderSchema } from '../services/assistant/orderPreparationContract';
import { defineStaffRead, StaffOperationError } from './index';

const id = z.string().min(1).max(128);
const selections = z.array(z.object({key:id,value:z.string().min(1).max(256)}).strict()).max(100);
const config = z.object({productId:id, selections:selections.optional()}).strict();
const upload = z.object({uploadId:z.string().uuid(),role:z.enum(['artwork','reference']),productionQuantity:z.number().int().positive().nullable(),productionGroupId:z.string().max(128).nullable()}).strict();
export const orderEntryInput = z.object({ requestId:z.string().uuid(), header:orderPreparationHeaderSchema.pick({customerId:true,contactId:true,label:true,poNumber:true,priority:true,notesInternal:true,shippingMethod:true,shippingInstructions:true}), routeAfterSave:z.enum(['route_eligible','save_only']).optional(),
  lines:z.array(config.extend({quantity:z.number().int().positive().max(1000000),width:z.number().positive().optional(),height:z.number().positive().optional(),description:z.string().max(2000).optional(),uploads:z.array(upload).max(20).optional()})).min(1).max(100),
}).strict();

async function configuration(organizationId:string, input:z.infer<typeof config>) {
  const [row] = await db.select({product:products, tree:pbv2TreeVersions.treeJson}).from(products).innerJoin(pbv2TreeVersions,and(eq(pbv2TreeVersions.organizationId,products.organizationId),eq(pbv2TreeVersions.productId,products.id),eq(pbv2TreeVersions.id,products.pbv2ActiveTreeVersionId),eq(pbv2TreeVersions.status,'ACTIVE')))
    .where(and(eq(products.organizationId,organizationId),eq(products.id,input.productId),eq(products.isActive,true))).limit(1);
  if (!row) throw new StaffOperationError(404,'Active configured product not found.');
  const tree = row.tree as OptionTreeV2, selected = canonicalDefaultOrderSelections(tree);
  const keys = new Set<string>();
  for (const {key,value} of input.selections ?? []) {
    if(keys.has(key)||['constructor','prototype','__proto__'].includes(key)) throw new StaffOperationError(400,'Invalid or duplicate selection key.');
    keys.add(key);selected.selected[key]={value};
  }
  const groups = orderIntakeOptionGroups(tree,selected);
  for (const {key,value} of input.selections ?? []) if (!groups.some(g=>g.selectionKey===key && g.choices.some(c=>c.value===value))) throw new StaffOperationError(400,'Selection is not a visible choice for this product.');
  return {product:row.product,tree,selected,groups};
}

export const orderEntryChoices = defineStaffRead({id:'orders.entryChoices',description:'Inspect current order entry choices for an active configured product.',input:config,
  transports:[{method:'GET',path:'/api/orders/entry-choices/:productId'}],available:()=>true,authorize:()=>{},async read({organizationId},input){
    const {product,groups}=await configuration(organizationId,input);return {productId:product.id,name:product.name,treeVersionId:product.pbv2ActiveTreeVersionId,groups};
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
