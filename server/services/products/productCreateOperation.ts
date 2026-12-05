import type { Express } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { materials, productTypes, pricingFormulas, insertProductSchema, type InsertProduct } from '@shared/schema';
import { sanitizeLegacyPriceBreaksForPbv2 } from '@shared/pbv2/legacyPriceBreaks';
import { db } from '../../db';
import { defineStaffProtected, staffOperationsFor } from '../../operations';
import { StaffOperationError } from '../../operations';
import { SharedRepository } from '../../storage/shared.repo';
import { normalizeProductRotationForWrite } from '../../lib/productPricingRotationWrite';
import { withNewProductStorefrontDefault } from './storefrontEnablement';
import { validateCanonicalProductMaterialSelection, canonicalProductMaterialProposalFromTrustedId } from './canonicalProductMaterialOperations';

export function applyProductWorkflowIntentDefaults(productData: Record<string, any>, existingWorkflowIntent?: string | null) {
  if ((productData.workflowIntent ?? existingWorkflowIntent) !== 'service_fee') return productData;
  return {...productData, workflowIntent:'service_fee', measurementMode:'quantity_only', requiresProductionJob:false, requiresProofApproval:false};
}

export async function prepareNewProduct(database: Pick<typeof db,'select'>, organizationId:string, raw:unknown) {
  const parsed = insertProductSchema.parse(raw);
  const productData = Object.fromEntries(Object.entries(parsed).map(([k,v]) => [k, k === 'description' || k === 'name' ? v ?? '' : v === '' ? null : v]));
  if (typeof productData.productTypeId === 'string') {
    const [type] = await database.select({id:productTypes.id}).from(productTypes).where(and(eq(productTypes.organizationId,organizationId),eq(productTypes.id,productData.productTypeId))).limit(1);
    if (!type) throw new StaffOperationError(400,'Select a product type in the current organization');
  }
  if (typeof productData.pricingFormulaId === 'string') {
    const [formula] = await database.select({id:pricingFormulas.id}).from(pricingFormulas).where(and(eq(pricingFormulas.organizationId,organizationId),eq(pricingFormulas.id,productData.pricingFormulaId),eq(pricingFormulas.isActive,true))).limit(1);
    if (!formula) throw new StaffOperationError(400,'Select an active pricing formula in the current organization');
  }
  if (typeof productData.primaryMaterialId === 'string' && productData.primaryMaterialId.trim()) {
    const id = productData.primaryMaterialId.trim();
    const [material] = await database.select({id:materials.id, name:materials.name, organizationId:materials.organizationId,isActive:materials.isActive}).from(materials).where(and(eq(materials.organizationId,organizationId),eq(materials.id,id))).limit(1);
    validateCanonicalProductMaterialSelection(canonicalProductMaterialProposalFromTrustedId(id), material ?? null);
    productData.primaryMaterialId = id;
  }
  return withNewProductStorefrontDefault(sanitizeLegacyPriceBreaksForPbv2(applyProductWorkflowIntentDefaults(normalizeProductRotationForWrite(productData))), Object.hasOwn(parsed,'storefrontVisible')) as InsertProduct;
}

export function registerProductCreateOperation(app:Express) {
  const input = insertProductSchema.pick({description:true,shopName:true,category:true,productTypeId:true,primaryMaterialId:true,pricingMode:true,measurementMode:true,workflowIntent:true,artworkPolicy:true,requiresProductionJob:true,requiresProofApproval:true,allowZeroPrice:true,pricingProfileKey:true,pricingFormula:true,pricingFormulaId:true,pricingEngine:true,isService:true,sheetHeight:true,sheetWidth:true,useNestingCalculator:true,minPricePerItem:true,storefrontVisible:true,variantLabel:true}).extend({name:z.string().trim().min(1).max(255),isActive:z.boolean().default(false)}).strict();
  staffOperationsFor(app).register(defineStaffProtected({id:'products.create',version:'1',description:'Create a catalog product. For option trees and selling rates use the Product Intake Wizard.', transports:[{method:'POST',path:'/api/products'}],effects:['Create product with reviewed workflow and storefront visibility'],input,
    available:actor => ['admin','owner'].includes(actor.organizationRole ?? ''),authorize:() => {},
    choices:async actor => ({materials:await db.select({id:materials.id,name:materials.name,sku:materials.sku}).from(materials).where(and(eq(materials.organizationId,actor.organizationId),eq(materials.isActive,true))).orderBy(materials.name),productTypes:await db.select({id:productTypes.id,name:productTypes.name}).from(productTypes).where(eq(productTypes.organizationId,actor.organizationId)).orderBy(productTypes.name),formulas:await db.select({id:pricingFormulas.id,name:pricingFormulas.name}).from(pricingFormulas).where(and(eq(pricingFormulas.organizationId,actor.organizationId),eq(pricingFormulas.isActive,true))).orderBy(pricingFormulas.name)}),
    preview:async (actor,raw,tx) => { const values = await prepareNewProduct(tx ?? db,actor.organizationId,raw); return {revision:'new',summary:`Create ${values.isActive ? 'active' : 'inactive'} product ${values.name}`, details:{product:values}}; },
    execute:async (actor,raw,tx) => new SharedRepository().createProduct(actor.organizationId,await prepareNewProduct(tx,actor.organizationId,raw),tx),
  }));
}
