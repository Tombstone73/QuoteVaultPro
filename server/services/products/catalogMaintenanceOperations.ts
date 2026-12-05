import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { eq, and } from 'drizzle-orm';
import { z } from 'zod';
import { insertProductVariantSchema, taxCategories, orderLineItems, invoiceLineItems, quoteLineItems, inboundOrderLineItems } from '@shared/schema';
import { db } from '../../db';
import { SharedRepository } from '../../storage/shared.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, staffOperationsFor, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { saveProductImages, validateProductImageAssignments } from './productImages';
import { enableAllActiveStorefrontProducts, reviewStorefrontEnablement } from './storefrontEnablement';

const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const admin = (a:StaffOperationActor) => a.organizationRole === 'admin' || a.organizationRole === 'owner';
const policy = {available:admin,authorize:()=>{ /* Each handler resolves its target via the scoped product. */ }};
const id = z.string().trim().min(1).max(160);
const target = z.object({productId:id}).strict();
const fields = insertProductVariantSchema.omit({productId:true}).extend({volumePricing:z.object({enabled:z.boolean(),tiers:z.array(z.object({minSheets:z.number().int().positive(),maxSheets:z.number().int().positive().optional(),pricePerSheet:z.number().finite().nonnegative()}).strict()).max(200)}).strict().optional()}).strict();
const action = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('create'),fields}).strict(),
  z.object({kind:z.literal('update'),variantId:id,fields:fields.partial().refine(v=>Object.keys(v).length>0)}).strict(),
  z.object({kind:z.literal('delete'),variantId:id}).strict(),
]);
const imageRef = z.union([z.object({mediaId:id}).strict(),z.object({existingIndex:z.number().int().min(0).max(19)}).strict()]);
const images = target.extend({images:z.array(imageRef).max(20)});

async function scoped(actor:StaffOperationActor,productId:string,tx?:StaffOperationTransaction) {
  const repo = new SharedRepository(tx ?? db);
  const product = await repo.getProductById(actor.organizationId,productId);
  if (!product) throw new StaffOperationError(404,'Product not found');
  return {repo,product};
}

export function registerCatalogMaintenanceOperations(app:Express) {
  const registry = staffOperationsFor(app);
  registry.register(defineStaffRead({...policy,available:()=>true,id:'products.variants',description:'List current product variants and configured rates.',transports:[{method:'GET',path:'/api/products/:id/variants'}],input:target,read:async (actor,{productId})=>(await scoped(actor,productId)).repo.getProductVariants(productId)}));

  async function variant(actor:StaffOperationActor, productId:string, change:z.infer<typeof action>,tx?:StaffOperationTransaction) {
    const {repo,product} = await scoped(actor,productId,tx);
    const database=tx ?? db;
    const rows = await repo.getProductVariants(productId);
    const before = change.kind === 'create' ? null : rows.find(v=>v.id===change.variantId);
    if (before === undefined) throw new StaffOperationError(404,'Variant not found on this product');
    if (change.kind === 'delete') {
      const used = await Promise.all([
        database.select({id:orderLineItems.id}).from(orderLineItems).where(eq(orderLineItems.productVariantId,change.variantId)).limit(1),
        database.select({id:invoiceLineItems.id}).from(invoiceLineItems).where(eq(invoiceLineItems.productVariantId,change.variantId)).limit(1),
        database.select({id:quoteLineItems.id}).from(quoteLineItems).where(eq(quoteLineItems.variantId,change.variantId)).limit(1),
        database.select({id:inboundOrderLineItems.id}).from(inboundOrderLineItems).where(eq(inboundOrderLineItems.variantId,change.variantId)).limit(1),
      ]);
      if (used.some(r=>r.length)) throw new StaffOperationError(409,'Referenced variant: deactivate it rather than detach historical records');
    } else if (change.fields.taxCategoryId) {
      const [category] = await database.select({id:taxCategories.id}).from(taxCategories).where(and(eq(taxCategories.organizationId,actor.organizationId),eq(taxCategories.id,change.fields.taxCategoryId))).limit(1);
      if (!category) throw new StaffOperationError(404,'Tax category unavailable');
    }
    const after = change.kind==='delete' ? null : change.kind==='create' ? {volumePricing:{enabled:false,tiers:[]},isTaxable:true,isDefault:false,isActive:true,...change.fields,productId} : {...before,...change.fields};
    return {repo,details:{productId,name:product.name,before,after},revision:digest([product.updatedAt,rows.slice().sort((a,b)=>a.id.localeCompare(b.id))])};
  }
  registry.register(defineStaffProtected({...policy,id:'products.edit_variant',version:'1',description:'Create, edit, deactivate, or remove an unused variant.',transports:[{method:'POST',path:'/api/products/:id/variants'},{method:'PATCH',path:'/api/products/:productId/variants/:id'},{method:'DELETE',path:'/api/products/:productId/variants/:id'}],input:target.extend({change:action}),effects:['Apply exactly the reviewed variant change; leave existing line-item references intact'],
    preview:async(actor,{productId,change},tx)=>{const {details,revision}=await variant(actor,productId,change,tx);return {details,revision,summary:`${change.kind} variant on ${details.name}`};},
    execute:async(actor,{productId,change},tx)=>{const {repo}=await variant(actor,productId,change,tx);if(change.kind==='create')return repo.createProductVariant({...change.fields,productId});if(change.kind==='update')return repo.updateProductVariant(change.variantId,change.fields);return repo.deleteProductVariant(change.variantId);},
  }));

  async function imagePlan(actor:StaffOperationActor,input:z.infer<typeof images>,tx?:StaffOperationTransaction) {
    const {repo,product} = await scoped(actor,input.productId,tx);
    const assets = await repo.getAllMediaAssets(actor.organizationId);
    const urls = validateProductImageAssignments(input.images.map(ref=>'mediaId' in ref ? assets.find(a=>a.id===ref.mediaId && a.mimeType.startsWith('image/'))?.url : product.thumbnailUrls[ref.existingIndex]),product.thumbnailUrls,assets);
    // Durable object IDs and filenames identify assets in review; never return object URLs, signed URLs or bytes.
    const describe = (url:string) => { const asset=assets.find(a=>a.url===url);return {fingerprint:digest(url),mediaId:asset?.id ?? null,filename:asset?.filename ?? null}; };
    const details={productId:product.id,name:product.name,before:product.thumbnailUrls.map(describe),after:urls.map(describe)};
    return {repo,urls,details,revision:digest([product.updatedAt,details])};
  }
  registry.register(defineStaffProtected({...policy,id:'products.assign_images',description:'Assign and order stored product media. Upload and delivery remain native.',version:'1',transports:[{method:'PUT',path:'/api/products/:id/thumbnails'}],input:images,effects:['Replace ordered product thumbnails; do not upload or delete assets'],choices:async actor=>({images:(await new SharedRepository().getAllMediaAssets(actor.organizationId)).filter(a=>a.mimeType.startsWith('image/')).map(({id,filename})=>({id,filename}))}),
    preview:async(actor,input,tx)=>{const {details,revision}=await imagePlan(actor,input,tx);return {details,revision,summary:`Assign ${details.after.length} images to ${details.name}`};},execute:async(actor,input,tx)=>{const {repo,urls}=await imagePlan(actor,input,tx);return saveProductImages(repo,actor.organizationId,input.productId,urls);},
  }));
  registry.register(defineStaffProtected({...policy,id:'products.enable_storefront',description:'Enable storefront visibility for all active products, reviewing each changed product.',version:'1',transports:[{method:'POST',path:'/api/admin/products/storefront-enable-all'}],input:z.object({confirm:z.literal(true)}).strict(),effects:['Set storefrontVisible on each listed product and write the native batch audit'],preview:async(actor,_,tx)=>{const details=await reviewStorefrontEnablement(actor.organizationId,tx);return {details,revision:digest(details),summary:`Enable ${details.changes.length} active products in storefront`};}, execute:(actor,_,tx)=>enableAllActiveStorefrontProducts(actor.organizationId,actor.userId,tx)}));
}
