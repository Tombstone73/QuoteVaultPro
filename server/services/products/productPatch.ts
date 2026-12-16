import type {Express} from 'express';
import {and,eq} from 'drizzle-orm';
import {z} from 'zod';
import {products,productTypes,materials,pricingFormulas,pbv2TreeVersions,auditLogs,updateProductSchema} from '@shared/schema';
import {requiresPublishedPbv2BeforeActivation} from '@shared/pbv2/productionLifecycle';
import {normalizePbv2ChoiceConsumptionMaterialAuthority} from '@shared/pbv2/materialAuthority';
import {sanitizeLegacyPriceBreaksForPbv2} from '@shared/pbv2/legacyPriceBreaks';
import {db} from '../../db';
import {boundedStaffDocument} from '../../operations/boundedStaffDocument';
import {defineStaffProtected,staffOperationsFor,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from '../../operations';
import {applyProductTypeIdUpdateGuard} from '../../lib/productUpdateGuards';
import {normalizeProductRotationForWrite} from '../../lib/productPricingRotationWrite';
import {normalizeCanonicalProductConfigurationChanges,takeCanonicalProductConfigurationChanges} from './canonicalProductConfigurationOperations';
import {productPricingMetadataChangesSchema,takeCanonicalProductPricingMetadataChanges} from './canonicalProductPricingOperations';
import {canonicalProductMaterialProposalFromTrustedId,validateCanonicalProductMaterialSelection} from './canonicalProductMaterialOperations';
import {loadProductPublishReferences,validateCanonicalProductPublishTarget} from './canonicalProductPublishOperations';
import {applyProductWorkflowIntentDefaults} from './productCreateOperation';
import {fingerprint,productAdmin,scopedProduct} from './legacyProductOperations';

const input=z.object({
  productId:z.string().min(1),
  form:boundedStaffDocument(updateProductSchema.omit({pbv2ActiveTreeVersionId:true}).strict()),
  expectedUnversionedUpdatedAt:z.string().datetime().optional(),
}).strict();
const staleProduct=()=>new StaffOperationError(409, "The live Product changed. Reload to review the latest values and reapply your edits.");
async function prepare(a:StaffOperationActor,i:z.infer<typeof input>,tx?:StaffOperationTransaction){
  const database=tx??db,p=await scopedProduct(a,i.productId,tx);
  if(i.expectedUnversionedUpdatedAt && (!p.isActive || p.pbv2ActiveTreeVersionId !== null ||
      p.updatedAt.toISOString() !== i.expectedUnversionedUpdatedAt)) throw staleProduct();
  let fields:Record<string,any>=Object.fromEntries(Object.entries(i.form).filter(([k])=>k!=='id').map(([k,v])=>[k,v===''&&!['name','description'].includes(k)?null:v]));
  const types=await database.select({id:productTypes.id}).from(productTypes).where(eq(productTypes.organizationId,a.organizationId));
  const guard=applyProductTypeIdUpdateGuard({productData:fields,existingProductTypeId:p.productTypeId,knownProductTypeIds:types.map(t=>t.id)});
  if(!guard.ok)throw new StaffOperationError(guard.status,guard.message);fields=guard.productData;
  const config=takeCanonicalProductConfigurationChanges(fields),pricing=takeCanonicalProductPricingMetadataChanges(fields);
  if(config)Object.assign(fields,normalizeCanonicalProductConfigurationChanges(config));if(pricing)Object.assign(fields,productPricingMetadataChangesSchema.parse(pricing));
  if(fields.optionsJson!=null&&JSON.stringify(fields.optionsJson).length>250000)throw new StaffOperationError(400,'optionsJson is too large');
  if(fields.optionTreeJson!=null)fields.optionTreeJson=normalizePbv2ChoiceConsumptionMaterialAuthority(fields.optionTreeJson).tree;
  fields=sanitizeLegacyPriceBreaksForPbv2(applyProductWorkflowIntentDefaults(normalizeProductRotationForWrite(fields,p),p.workflowIntent),p);
  const after={...p,...fields};const tree=after.optionTreeJson??{};const refs=await loadProductPublishReferences(database,after,tree);
  if('primaryMaterialId' in fields&&fields.primaryMaterialId){const m=refs.materials.find(r=>r.id===fields.primaryMaterialId);validateCanonicalProductMaterialSelection(canonicalProductMaterialProposalFromTrustedId(fields.primaryMaterialId),m?{...m,organizationId:a.organizationId,isActive:m.isActive===true}:null);}
  if((after.pricingEngine==='formulaLibrary'||fields.pricingFormulaId)&&!refs.pricingFormula?.isActive)throw new StaffOperationError(400,'Select an active formula in this organization');
  const versions=await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,a.organizationId),eq(pbv2TreeVersions.productId,p.id)));
  if(i.expectedUnversionedUpdatedAt && versions.some(v=>v.status==="ACTIVE")) throw staleProduct();
  if(fields.isActive){if(requiresPublishedPbv2BeforeActivation({currentlyActive:p.isActive,requestedActive:true,activeTreeVersionId:p.pbv2ActiveTreeVersionId,draftTreeVersionId:versions.find(v=>v.status==='DRAFT')?.id??null}))throw new StaffOperationError(409,'Publish the PBV2 draft before activating this product');
    if(p.pbv2ActiveTreeVersionId){const active=versions.find(v=>v.id===p.pbv2ActiveTreeVersionId&&v.status==='ACTIVE');if(!active||validateCanonicalProductPublishTarget({product:after,tree:active,...await loadProductPublishReferences(database,after,active.treeJson)}).errors.length)throw new StaffOperationError(409,'Active configuration is not publish-valid');}}
  const changes=Object.entries(fields).filter(([k,v])=>JSON.stringify(v)!==JSON.stringify((p as any)[k]));
  return {revision:fingerprint([p.updatedAt,p.primaryMaterialId,refs,versions.map(v=>[v.id,v.updatedAt])]),p,changes};
}
export function registerProductPatch(app:Express){staffOperationsFor(app).register(defineStaffProtected({id:'products.patch',version:'1',description:'Update the native product form, workflow, pricing and material references atomically.',transports:[{method:'PATCH',path:'/api/products/:id'}],available:productAdmin,input,authorize:async(a,i,tx)=>{await scopedProduct(a,i.productId,tx);},choices:async a=>({materials:await db.select({id:materials.id,name:materials.name,sku:materials.sku}).from(materials).where(and(eq(materials.organizationId,a.organizationId),eq(materials.isActive,true))),types:await db.select({id:productTypes.id,name:productTypes.name}).from(productTypes).where(eq(productTypes.organizationId,a.organizationId)),formulas:await db.select({id:pricingFormulas.id,name:pricingFormulas.name}).from(pricingFormulas).where(and(eq(pricingFormulas.organizationId,a.organizationId),eq(pricingFormulas.isActive,true)))}),effects:['Update reviewed product fields and record the change; no partial configuration, lifecycle or material writes'],preview:async(a,i,tx)=>{const v=await prepare(a,i,tx);return {revision:v.revision,summary:`Update ${v.p.name}`,details:{productId:i.productId,fields:v.changes.map(([field,after])=>({field,beforeDigest:fingerprint((v.p as any)[field]??null),afterDigest:fingerprint(after??null)}))}};},execute:async(a,i,tx)=>{const {p,changes}=await prepare(a,i,tx);if(!changes.length)return p;const [saved]=await tx.update(products).set({...Object.fromEntries(changes),updatedAt:new Date()}).where(and(eq(products.organizationId,a.organizationId),eq(products.id,i.productId))).returning();await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityId:i.productId,entityType:'product',actionType:'product_configuration_updated',description:'Updated native product form',newValues:{fields:changes.map(([k])=>k)}});return saved;}}));}
