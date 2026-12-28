import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { buildPbv2PricingReference } from '../../scripts/pbv2-pricing-reference.mjs';
import { getRuntimeBuildFingerprint } from '../lib/runtimeEnvironment';
import type { Express } from 'express';
import { z } from 'zod';
import { insertProductDesignConfigSchema } from '@shared/schema';
import { PBV2_PRICING_FUNCTIONS } from '@shared/pbv2/pricingFunctionCatalog';
import { getPbv2PricingVariableDefinitions } from '../services/pricing/PricingService';
import { previewStorefrontEnablement } from '../services/products/storefrontEnablement';
import { SharedRepository } from '../storage/shared.repo';
import { productDesignConfigRepository as configs } from '../storage/productDesignConfig.repo';
import { inspectDeleteEffects } from './customerCascade';
import { defineStaffProtected, defineStaffRead, StaffOperationError, staffOperationsFor, type StaffOperationActor, type StaffOperationTransaction } from './index';

const staff = { available: () => true, authorize: () => {} };
const admin = { ...staff, available: (a: StaffOperationActor) => a.organizationRole === 'admin' || a.organizationRole === 'owner' };
const empty = z.object({}).strict();
const target = z.object({ productId: z.string().min(1).max(160) }).strict();
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

async function product(org: string, id: string, tx?: StaffOperationTransaction) {
  const repo = new SharedRepository(tx);
  const row = await repo.getProductById(org, id);
  if (!row) throw new StaffOperationError(404, 'Product not found');
  return { repo, row };
}

export function registerProductAdministration(app: Express, list: (org: string, activeOnly: boolean) => Promise<Array<{id:string;name:string;isActive:boolean;requiresDesign:boolean;requiresPrepress:boolean;category?:string|null;productTypeId?:string|null}>>) {
  const registry = staffOperationsFor(app);
  registry.register(defineStaffRead({ ...staff, id:'products.list_catalog', description:'List catalog products, current category labels, product type IDs, and design and prepress requirements.', transports:[{method:'GET',path:'/api/products'}], input:z.object({activeOnly:z.boolean().default(false)}).strict(),
    read:(actor,{activeOnly})=>list(actor.organizationId,activeOnly), projectForDispatch:(_,rows)=>(rows as Awaited<ReturnType<typeof list>>).map(({id,name,isActive,requiresDesign,requiresPrepress,category,productTypeId})=>({id,name,isActive,requiresDesign,requiresPrepress,category,productTypeId})) }));
  registry.register(defineStaffRead({ ...admin, id:'products.preview_storefront_enablement', description:'Count active products that storefront enablement would affect without changing them.', transports:[{method:'GET',path:'/api/admin/products/storefront-enable-preview'}],input:empty,read:actor=>previewStorefrontEnablement(actor.organizationId) }));
  registry.register(defineStaffRead({ ...staff,id:'pricing.preview_variables',description:'List variables available in PBV2 pricing preview.',transports:[{method:'GET',path:'/api/pbv2/pricing-preview/variables'}],input:empty,read:async()=>getPbv2PricingVariableDefinitions() }));
  registry.register(defineStaffRead({ ...staff,id:'pricing.preview_reference',description:'Inspect the supported PBV2 pricing formula variables and functions.',transports:[{method:'GET',path:'/api/pbv2/pricing-preview/reference'}],input:empty,read:async()=>({supportedVariables:getPbv2PricingVariableDefinitions(),supportedFunctions:PBV2_PRICING_FUNCTIONS}) }));

  registry.register(defineStaffRead({ ...admin, id:'pricing.implementation_reference',
    description:'Read short approved implementation and test excerpts for PBV2 matrix rates or pricing preview. Includes revision and excerpt provenance.',
    transports:[{method:'GET',path:'/api/pbv2/pricing-preview/implementation-reference'}], input:z.object({topic:z.enum(['matrix','preview'])}).strict(),
    read:(_actor,{topic})=>{
      const {gitSha}=getRuntimeBuildFingerprint();
      const reference=process.env.NODE_ENV==='production'
        ? JSON.parse(readFileSync('dist/pbv2-pricing-reference.json','utf8'))
        : buildPbv2PricingReference();
      return {topic,revision:gitSha,source:gitSha?'running_build':'local_source_snapshot',excerpts:reference[topic]};
    },
  }));

  registry.register(defineStaffRead({ ...staff,id:'products.design_config',description:'Inspect design workflow configuration for a catalog product.',transports:[{method:'GET',path:'/api/products/:id/design-config'}],input:target,read:async(actor,{productId})=>{
    await product(actor.organizationId,productId);return configs.getByProductId(actor.organizationId,productId);
  } }));
  const form = target.extend({config:insertProductDesignConfigSchema.strict()});
  const normalized=(config:z.infer<typeof insertProductDesignConfigSchema>)=>Object.fromEntries(Object.entries(config).map(([k,v])=>[k,typeof v==='string' && v.length===0?null:v]));
  registry.register(defineStaffProtected({ ...admin,id:'products.save_design_config',version:'1',description:'Save design workflow and pricing configuration for one product.',transports:[{method:'PUT',path:'/api/products/:id/design-config'}],input:form,effects:['Insert or update the product design configuration'],
    preview:async(a,{productId,config},tx)=>{const {row}=await product(a.organizationId,productId,tx);const before=await configs.getByProductId(a.organizationId,productId,tx);const changes=normalized(config);return {revision:revision([row.updatedAt,before,changes]),summary:`Save design configuration for ${row.name}`,details:{productId,before,changes}};},
    execute:async(a,{productId,config},tx)=>{await product(a.organizationId,productId,tx);return configs.upsertForProduct(a.organizationId,productId,normalized(config),tx);} }));

  registry.register(defineStaffProtected({ ...admin,id:'products.delete',version:'1',description:'Permanently delete a product and review the records deleted or detached with it.',transports:[{method:'DELETE',path:'/api/products/:id'}],input:target,effects:['Delete the selected product and apply the enumerated foreign-key effects'],
    preview:async(a,{productId},tx)=>{const {row}=await product(a.organizationId,productId,tx);const {effects,stamps}=await inspectDeleteEffects('products',a.organizationId,productId,tx);return {revision:revision([row,effects,stamps]),summary:`Delete ${row.name} and apply ${effects.length} dependent changes`,details:{productId,name:row.name,effects}};},
    execute:async(a,{productId},tx)=>{const {repo}=await product(a.organizationId,productId,tx);await repo.deleteProduct(a.organizationId,productId);return {message:'Product deleted successfully'};} }));
}
