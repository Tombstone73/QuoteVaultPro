import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { products, pbv2TreeVersions, productVariants } from '@shared/schema';
import { dimensionsForProductPricing } from '@shared/productMeasurementMode';
import { resolvePbv2RuntimeDimensions } from '@shared/pbv2/fixedDimensions';
import { db } from '../db';
import { storage } from '../storage';
import { priceLineItem } from '../services/pricing/PricingService';
import { loadPbv2AccountPricingSettings } from '../services/pricing/pbv2AccountPricing';
import { readPbv2OverrideConfig } from '../lib/pbv2OverrideConfig';
import { boundedStaffDocument } from './boundedStaffDocument';
import { defineStaffRead, StaffOperationError } from './index';

import { summarizeCatalogCalculation } from '../services/pricing/catalogCalculation';

const target=z.object({productId:z.string().min(1)}).strict();
const policy={available:()=>true,authorize:()=>{},choices:async(a:{organizationId:string})=>({products:await db.select({id:products.id,name:products.name}).from(products).where(eq(products.organizationId,a.organizationId)).orderBy(asc(products.name),asc(products.id)).limit(250)})}; // Actual lookups always include organizationId, including known IDs outside this picker.
const selection=boundedStaffDocument(z.record(z.unknown()));
const form=target.extend({width:z.coerce.number().finite().optional(),height:z.coerce.number().finite().optional(),quantity:z.coerce.number().positive(),variantId:z.string().nullish(),customerId:z.string().nullish(),optionSelectionsJson:selection.optional(),pbv2TreeVersionIdOverride:z.string().nullish(),expectedTreeVersionId:z.string().optional(),overridePriceCents:z.coerce.number().finite().optional()});

export const productSummary=defineStaffRead({...policy,id:'products.get_summary', mcpRead: true,description:'Inspect the selected staff catalog product, its production requirements and available PBV2 choice keys.',transports:[{method:'GET',path:'/api/products/:id'}],input:target,
  read:async(a,{productId})=>{
    const p=await storage.getProductById(a.organizationId,productId);if(!p)throw new StaffOperationError(404,'Product not found');
    const cfg=readPbv2OverrideConfig(p.pricingProfileConfig);const id=cfg.enabled?cfg.treeVersionId:p.pbv2ActiveTreeVersionId;
    const [tree]=id?await db.select({id:pbv2TreeVersions.id,tree:pbv2TreeVersions.treeJson}).from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.id,id),eq(pbv2TreeVersions.productId,p.id),eq(pbv2TreeVersions.organizationId,a.organizationId))).limit(1):[];
    return {native:p,summary:{id:p.id,name:p.name,category:p.category,isActive:p.isActive,measurementMode:p.measurementMode,pricingProfileKey:p.pricingProfileKey,requiresProductionJob:p.requiresProductionJob,requiresProofApproval:p.requiresProofApproval,artworkPolicy:p.artworkPolicy,treeVersionId:tree?.id??null,options:Object.values(tree?.tree?.nodes??{}).flatMap((n:any)=>n?.input?.selectionKey&&n.status!=='DISABLED'?[{key:n.input.selectionKey,label:n.label,type:n.input.type,choices:(n.choices??[]).map((c:any)=>({value:c.value,label:c.label}))}]:[])}};
  },projectForDispatch:(_a,row)=>(row as {summary:unknown}).summary});

async function calculate(organizationId:string,i:z.infer<typeof form>){
  const [p]=await db.select({id:products.id,name:products.name,pbv2ActiveTreeVersionId:products.pbv2ActiveTreeVersionId,pricingProfileConfig:products.pricingProfileConfig,measurementMode:products.measurementMode,pricingProfileKey:products.pricingProfileKey}).from(products).where(and(eq(products.organizationId,organizationId),eq(products.id,i.productId))).limit(1);
  if(!p)throw new StaffOperationError(404,'Product not found');
  if(i.variantId){const [v]=await db.select({id:productVariants.id}).from(productVariants).where(and(eq(productVariants.id,i.variantId),eq(productVariants.productId,p.id))).limit(1);if(!v)throw new StaffOperationError(404,'Product variant unavailable');}
  const override=readPbv2OverrideConfig(p.pricingProfileConfig);
  const current=override.enabled?override.treeVersionId:p.pbv2ActiveTreeVersionId;
  if(i.expectedTreeVersionId&&i.expectedTreeVersionId!==current)throw new StaffOperationError(409,'The selected configuration changed. Inspect the product again.');
  const selected=i.pbv2TreeVersionIdOverride??current;
  if(!selected)throw new StaffOperationError(400,'Product does not have PBV2 pricing configured');
  const [tree]=await db.select({json:pbv2TreeVersions.treeJson,status:pbv2TreeVersions.status}).from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.id,selected),eq(pbv2TreeVersions.organizationId,organizationId),eq(pbv2TreeVersions.productId,p.id))).limit(1);
  if(!tree||selected!==current&&tree.status!=='DRAFT')throw new StaffOperationError(409,'Selected product configuration unavailable');
  let dimensions=dimensionsForProductPricing(p,i.width,i.height);
  if(p.measurementMode!=='quantity_only'&&p.pricingProfileKey!=='fee')dimensions=resolvePbv2RuntimeDimensions({treeJson:tree.json,widthIn:i.width,heightIn:i.height});
  if(!(dimensions.widthIn>0&&dimensions.heightIn>0))throw new StaffOperationError(400,'width and height must be positive');
  const raw=i.optionSelectionsJson??{};
  const selections=raw.schemaVersion===2&&typeof raw.selected==='object'&&raw.selected!==null&&!Array.isArray(raw.selected)?raw.selected as Record<string,unknown>:raw;
  const accountPricing = await loadPbv2AccountPricingSettings(organizationId, i.customerId);
  if (i.customerId && !accountPricing) throw new StaffOperationError(404, 'Customer not found');
  const result=await priceLineItem({organizationId,productId:p.id,quantity:i.quantity,...dimensions,pbv2ExplicitSelections:selections,pbv2TreeVersionIdOverride:selected,accountPricing,overridePriceCents:i.overridePriceCents===undefined?undefined:Math.max(0,Math.round(i.overridePriceCents))});
  const {baseCents,optionsCents,pricingMethod}=result.breakdown,total=result.lineTotalCents;
  return {success:true,linePrice:total/100,priceBreakdown:{basePriceCents:baseCents,optionsPriceCents:optionsCents,lineTotalCents:total,basePrice:baseCents/100,optionsPrice:optionsCents/100,total:total/100,pricingMethod},pbv2TreeVersionId:result.pbv2TreeVersionId,pbv2SnapshotJson:result.pbv2SnapshotJson,product:{id:p.id,name:p.name,pbv2ActiveTreeVersionId:p.pbv2ActiveTreeVersionId,measurementMode:p.measurementMode,pricingProfileKey:p.pricingProfileKey},variant:null};
}
export const calculatedProductPrice=defineStaffRead({...policy,id:'products.get_pricing', mcpRead: true,description:'Calculate the native quote-line selling price and sheet layout. Use product summary choice keys and expectedTreeVersionId to pin the selected configuration.',transports:[{method:'POST',path:'/api/quotes/calculate'}],input:form,read:(a,i)=>calculate(a.organizationId,i),projectForDispatch:(_a,row)=>{
  const r=row as Awaited<ReturnType<typeof calculate>>,s=r.pbv2SnapshotJson,p=s.pbv2PricingSnapshot,layout=p?.sheetYield;
  const physical = r.product.measurementMode==='quantity_only' || r.product.pricingProfileKey==='fee'
    ? {widthIn:0,heightIn:0} : {widthIn:s.dimensions?.widthIn??0,heightIn:s.dimensions?.heightIn??0};
  return {product:r.product,treeVersionId:r.pbv2TreeVersionId,quantity:s.quantity,dimensions:s.dimensions,calculation:summarizeCatalogCalculation(s,physical),priceBreakdown:r.priceBreakdown,linePrice:r.linePrice,sheetLayout:layout?{piecesPerSheet:layout.piecesPerSheet??null,computedSheets:layout.computedSheets??null,billedSheets:layout.billedSheets??null,totalSheetCount:layout.totalSheetCount??null,orientationUsed:layout.orientationUsed??null,sheetUsageMethod:layout.sheetUsageMethod??null}:null};
}});
