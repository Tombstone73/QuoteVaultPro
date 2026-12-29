import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { eq, and,inArray } from 'drizzle-orm';
import { z } from 'zod';
import { insertProductVariantSchema, taxCategories, orderLineItems, invoiceLineItems, quoteLineItems, inboundOrderLineItems,products,pbv2TreeVersions,materials,pricingFormulas,productTypes,auditLogs,organizations } from '@shared/schema';
import { exportProducts } from '../pbv2ExportMapper';
import { productImportV2ApiRequestSchema } from '@shared/importExportSchemas';
import { applyImport,buildImportPlan } from '../pbv2ImportMapper';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { db } from '../../db';
import { SharedRepository } from '../../storage/shared.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, staffOperationsFor, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { saveProductImages, validateProductImageAssignments } from './productImages';
import { enableAllActiveStorefrontProducts, reviewStorefrontEnablement } from './storefrontEnablement';

const digest = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const admin = (a:StaffOperationActor) => a.organizationRole === 'admin' || a.organizationRole === 'owner';
const policy = {available:admin,authorize:()=>{}};
const id = z.string().trim().min(1).max(160);
const target = z.object({productId:id}).strict();
const fields = insertProductVariantSchema.omit({productId:true}).strict();
const action = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('create'),fields:boundedStaffDocument(fields)}).strict(),
  z.object({kind:z.literal('update'),variantId:id,fields:boundedStaffDocument(fields.partial())}).strict(),
  z.object({kind:z.literal('delete'),variantId:id}).strict(),
]);
const imageRef = z.union([z.object({mediaId:id}).strict(),z.object({existingIndex:z.number().int().min(0).max(19)}).strict()]);
const images = target.extend({images:z.array(imageRef).max(20)});
const exportsForNative=new WeakMap<object,Awaited<ReturnType<typeof exportProducts>>>();
export function nativeCatalogExport(result:unknown){const document=exportsForNative.get(result as object);if(!document)throw new Error('Missing catalog delivery');return document;}

async function scoped(actor:StaffOperationActor,productId:string,tx?:StaffOperationTransaction) {
  const repo = new SharedRepository(tx ?? db);
  const product = await repo.getProductById(actor.organizationId,productId);
  if (!product) throw new StaffOperationError(404,'Product not found');
  return {repo,product};
}

// The native Image Manager posts URLs; normalize its existing DTO to stored
// references. Neither a signed URL nor the delivery payload becomes chat data.
export async function nativeImageInput(actor:StaffOperationActor,productId:string,raw:unknown,tx:StaffOperationTransaction) {
  const {repo,product}=await scoped(actor,productId,tx);
  const assets=await repo.getAllMediaAssets(actor.organizationId);
  const urls=validateProductImageAssignments(raw,product.thumbnailUrls,assets);
  return {productId,images:urls.map(url=>{const asset=assets.find(a=>a.url===url && a.mimeType.startsWith('image/'));return asset ? {mediaId:asset.id} : {existingIndex:product.thumbnailUrls.indexOf(url)};})};
}

export function registerCatalogMaintenanceOperations(app:Express) {
  const registry = staffOperationsFor(app);
  async function exportSource(actor:StaffOperationActor,ids:string[]|undefined,tx?:StaffOperationTransaction){
    const database=tx ?? db;
    const rows=await database.select().from(products).where(and(eq(products.organizationId,actor.organizationId),ids?inArray(products.id,ids):undefined)).orderBy(products.name,products.id);
    if(ids && !rows.length)throw new StaffOperationError(404,'No selected products were found for this organization');
    const versions=rows.length ? await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),inArray(pbv2TreeVersions.productId,rows.map(r=>r.id)))).orderBy(pbv2TreeVersions.updatedAt,pbv2TreeVersions.id):[];
    const trees=new Map<string,{active?:typeof versions[number];draft?:typeof versions[number]}>();for(const v of versions){const pair=trees.get(v.productId)??{};if(v.status==='DRAFT')pair.draft=v;if(v.status==='ACTIVE')pair.active=v;trees.set(v.productId,pair);}
    const [types,mats,formulas,[org]]=await Promise.all([database.select().from(productTypes).where(eq(productTypes.organizationId,actor.organizationId)).orderBy(productTypes.id),database.select().from(materials).where(eq(materials.organizationId,actor.organizationId)).orderBy(materials.id),database.select().from(pricingFormulas).where(eq(pricingFormulas.organizationId,actor.organizationId)).orderBy(pricingFormulas.id),database.select({name:organizations.name}).from(organizations).where(eq(organizations.id,actor.organizationId))]);
    return {rows,trees,types,mats,formulas,org,revision:digest([rows,versions,types,mats,formulas,org])};
  }
  registry.register(defineStaffProtected({...policy,id:'products.export_catalog',version:'1',description:'Generate a portable PH catalog for native delivery and log the export.',transports:[{method:'GET',path:'/api/admin/products/export'}],input:z.object({productIds:z.array(id).min(1).optional()}).strict(),effects:['Write an export audit for the listed products; deliver the catalog document only through native HTTP'],preview:async(actor,{productIds},tx)=>{const s=await exportSource(actor,productIds,tx);return {revision:s.revision,summary:`Export ${s.rows.length} products`,details:{products:s.rows.map(r=>({id:r.id,name:r.name}))}};},execute:async(actor,{productIds},tx)=>{
    const s=await exportSource(actor,productIds,tx);const document=await exportProducts({db:tx,organizationId:actor.organizationId,orgName:s.org?.name},s.rows,s.trees,s.types,s.mats,s.formulas);
    await tx.insert(auditLogs).values({organizationId:actor.organizationId,userId:actor.userId,actionType:'EXPORT',entityType:'product',description:`Exported ${s.rows.length} products`,newValues:{count:s.rows.length}});const receipt={count:s.rows.length};exportsForNative.set(receipt,document);return receipt;
  }}));
  // The export's orgId is informational, never a destination selector. Remove
  // it at the transport boundary and restore it only for the portable schema.
  const importInput=z.object({document:boundedStaffDocument(productImportV2ApiRequestSchema.omit({orgId:true}).strict()),sourceOrganization:z.string(),dryRun:z.boolean().default(false)}).strict();
  registry.register(defineStaffProtected({...policy,id:'products.import_catalog',version:'1',description:'Validate or apply a portable PH catalog with the native conflict and reference resolver.',transports:[{method:'POST',path:'/api/admin/products/import'}],input:importInput,effects:['Validate or import exactly the planned catalog entries and write the native audit'],preview:async(actor,{document,sourceOrganization,dryRun},tx)=>{
    const database=tx ?? db;
    const plan=await buildImportPlan({db:database,...actor,mode:document.mode ?? 'upsertBySlug'},{...document,orgId:sourceOrganization});
    if(!dryRun && plan.errors.length) throw new StaffOperationError(400,plan.errors.map(e=>e.message).join('; '));
    const ids=plan.preview.flatMap(p=>p.existingId?[p.existingId]:[]);
    const before=ids.length ? await database.select().from(products).where(and(eq(products.organizationId,actor.organizationId),inArray(products.id,ids))).orderBy(products.id):[];
    const versions=ids.length ? await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),inArray(pbv2TreeVersions.productId,ids))).orderBy(pbv2TreeVersions.id):[];
    const refs=await Promise.all([database.select().from(materials).where(eq(materials.organizationId,actor.organizationId)).orderBy(materials.id),database.select().from(productTypes).where(eq(productTypes.organizationId,actor.organizationId)).orderBy(productTypes.id),database.select().from(pricingFormulas).where(eq(pricingFormulas.organizationId,actor.organizationId)).orderBy(pricingFormulas.id)]);
    return {summary:dryRun?'Validate product import':`Import ${plan.counts.create} new and ${plan.counts.update} updated products`,revision:digest([document,plan,before,versions,refs]),details:{dryRun,plan,documentFingerprint:digest(document)}};
  },execute:async(actor,{document,sourceOrganization,dryRun},tx)=>{
    const ctx={db:tx,...actor,mode:document.mode ?? 'upsertBySlug' as const};
    const request={...document,orgId:sourceOrganization};
    const result=dryRun ? await buildImportPlan(ctx,request) : await applyImport(ctx,request);
    await tx.insert(auditLogs).values({organizationId:actor.organizationId,userId:actor.userId,actionType:dryRun?'VALIDATE':'IMPORT',entityType:'product',description:`${dryRun?'Validated':'Imported'} catalog of ${result.counts.total} products`,newValues:result.counts});return result;
  }}));
  registry.register(defineStaffRead({...policy,available:()=>true,id:'products.variants', mcpRead: true,description:'List current product variants and configured rates.',transports:[{method:'GET',path:'/api/products/:id/variants'}],input:target,read:async (actor,{productId})=>(await scoped(actor,productId)).repo.getProductVariants(productId)}));

  async function variant(actor:StaffOperationActor, productId:string, change:z.infer<typeof action>,tx?:StaffOperationTransaction) {
    const {repo,product} = await scoped(actor,productId,tx);
    const database=tx ?? db;
    const rows = await repo.getProductVariants(productId);
    const before = change.kind === 'create' ? null : rows.find(v=>v.id===change.variantId);
    if (before === undefined) throw new StaffOperationError(404,'Variant not found on this product');
    let detached:Record<string,string[]> = {};
    if (change.kind === 'delete') {
      const [orders,invoices,quotes,inbound] = await Promise.all([
        database.select({id:orderLineItems.id}).from(orderLineItems).where(eq(orderLineItems.productVariantId,change.variantId)).orderBy(orderLineItems.id),
        database.select({id:invoiceLineItems.id}).from(invoiceLineItems).where(eq(invoiceLineItems.productVariantId,change.variantId)).orderBy(invoiceLineItems.id),
        database.select({id:quoteLineItems.id}).from(quoteLineItems).where(eq(quoteLineItems.variantId,change.variantId)).orderBy(quoteLineItems.id),
        database.select({id:inboundOrderLineItems.id}).from(inboundOrderLineItems).where(eq(inboundOrderLineItems.variantId,change.variantId)).orderBy(inboundOrderLineItems.id),
      ]);
      detached=Object.fromEntries(Object.entries({orders,invoices,quotes,inbound}).map(([kind,rows])=>[kind,rows.map(r=>r.id)]));
    } else if (change.fields.taxCategoryId) {
      const [category] = await database.select({id:taxCategories.id}).from(taxCategories).where(and(eq(taxCategories.organizationId,actor.organizationId),eq(taxCategories.id,change.fields.taxCategoryId))).limit(1);
      if (!category) throw new StaffOperationError(404,'Tax category unavailable');
    }
    const after = change.kind==='delete' ? null : change.kind==='create' ? {volumePricing:{enabled:false,tiers:[]},isTaxable:true,isDefault:false,isActive:true,...change.fields,productId} : {...before,...change.fields};
    return {repo,details:{productId,name:product.name,before,after,detached},revision:digest([product.updatedAt,rows.slice().sort((a,b)=>a.id.localeCompare(b.id)),detached])};
  }
  registry.register(defineStaffProtected({...policy,id:'products.edit_variant',version:'2',description:'Create, edit, deactivate or delete a product variant.',transports:[{method:'POST',path:'/api/products/:id/variants'},{method:'PATCH',path:'/api/products/:productId/variants/:id'},{method:'DELETE',path:'/api/products/:productId/variants/:id'}],input:target.extend({change:action}),effects:['Apply the variant change; deletion clears the enumerated line-item variant references'],authorize:async(actor,{productId},tx)=>{await scoped(actor,productId,tx);},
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
