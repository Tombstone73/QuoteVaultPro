import type { Express } from 'express';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { pbv2TreeVersions, products } from '@shared/schema';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { applyPbv2OptionConfigurationMutations, pbv2OptionConfigurationMutationSchema } from './canonicalPbv2OptionConfigurationOperations';
import { previewActiveProductEditorConfiguration, saveActiveProductEditorConfiguration } from './canonicalProductEditorSaveOperations';
import { canonicalProductPublishOperations, CanonicalProductPublishOperations } from './canonicalProductPublishOperations';

const target = z.object({productId:z.string().min(1).max(160)}).strict();
// Use the editor's mutation definitions, excluding rule/condition payloads not representable by the strict transport.
const [addGroup, , addInput, , setDefault, addChoice, pricedChoice, sellingRate, , reorderGroups, reorderChoices] = pbv2OptionConfigurationMutationSchema.options;
const choice = addChoice.shape.choice.omit({visibilityRules:true});
const optionMutation = z.discriminatedUnion('kind', [
  addGroup.extend({group:addGroup.shape.group.omit({visibilityRules:true})}),
  addInput.extend({input:addInput.shape.input.omit({visibilityRules:true}).extend({choices:z.array(choice).max(100).optional()})}),
  addChoice.extend({choice}), setDefault, pricedChoice, sellingRate, reorderGroups, reorderChoices,
]);
const edit = target.extend({
  product:z.object({name:z.string().trim().min(1).max(255).optional(), description:z.string().max(10000).optional()}).strict().optional(),
  mutations:z.array(optionMutation).min(1).max(24).optional(),
  confirmWarnings:z.boolean().optional(),
}).strict().refine(v => !!v.mutations || Object.keys(v.product ?? {}).length > 0, 'Provide product or option changes');

async function current(actor: StaffOperationActor, productId: string, tx?: StaffOperationTransaction) {
  const database = tx ?? (await import('../../db')).db;
  const [product] = await database.select().from(products).where(and(eq(products.organizationId,actor.organizationId), eq(products.id,productId))).limit(1);
  if (!product?.isActive || !product.pbv2ActiveTreeVersionId) throw new StaffOperationError(404,'Live configurable product not found');
  const [active] = await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,productId),eq(pbv2TreeVersions.status,'ACTIVE'),eq(pbv2TreeVersions.id,product.pbv2ActiveTreeVersionId))).limit(1);
  if (!active) throw new StaffOperationError(409,'Active PBV2 version is unavailable');
  return {product, active};
}

export function registerProductEditorStaffOperations(app: Express) {
  const registry = staffOperationsFor(app);
  const policy = {available:(actor: StaffOperationActor) => ['admin','owner'].includes(actor.organizationRole ?? ''), authorize:() => { /* current() scopes product and tree to this actor. */ }};
  registry.register(defineStaffProtected({...policy,id:'products.publish_configuration',version:'1',description:'Validate and publish a specific PBV2 draft; optionally activate its product.',transports:[{method:'POST',path:'/api/pbv2/tree-versions/:id/publish'}], input:z.object({treeVersionId:z.string().min(1),confirmWarnings:z.boolean().optional(),activateProduct:z.boolean().default(false)}).strict(), effects:['Publish PBV2 draft as ACTIVE and replace product pointer','Apply explicitly requested product activation and record audit'],
    preview:async (actor,input,tx) => {
      const op = tx ? CanonicalProductPublishOperations.inTransaction(tx) : canonicalProductPublishOperations;
      const proposal = await op.propose({organizationId:actor.organizationId, treeVersionId:input.treeVersionId});
      if (proposal.alreadyPublished) throw new StaffOperationError(409,'This configuration is already published');
      if (proposal.warnings.length && !input.confirmWarnings) throw new StaffOperationError(409,`Confirm publish warnings: ${proposal.warnings.map(w=>w.message).join('; ')}`);
      return {revision:proposal.fingerprint,summary:`Publish ${proposal.productName}${input.activateProduct ? ' and activate product' : ''}`, details:{...proposal,activateProduct:input.activateProduct}};
    },execute:async (actor,input,tx) => {
      const op = CanonicalProductPublishOperations.inTransaction(tx);
      const proposal = await op.propose({organizationId:actor.organizationId,treeVersionId:input.treeVersionId});
      return op.execute({...proposal,...input,organizationId:actor.organizationId,actorUserId:actor.userId});
    },
  }));
  registry.register(defineStaffRead({...policy,available:() => true,id:'products.live_configuration',description:'Inspect live product metadata and the configured PBV2 groups, choices, rates and defaults.',transports:[{method:'GET',path:'/api/products/:productId/pbv2/tree'}], input:target,read:async (actor,{productId}) => {
    const {product,active} = await current(actor,productId);
    return {productId,name:product.name,description:product.description,activeTreeVersionId:active.id,configuration:active.treeJson};
  }}));
  async function prepare(actor: StaffOperationActor, input:z.infer<typeof edit>, tx?: StaffOperationTransaction) {
    const {product,active} = await current(actor,input.productId,tx);
    const mutated = input.mutations ? applyPbv2OptionConfigurationMutations(active.treeJson,input.mutations) : {tree:active.treeJson,changes:[]};
    const request = {expectedProductUpdatedAt:product.updatedAt.toISOString(), expectedActiveTreeVersionId:active.id, product:input.product ?? {}, treeJson:mutated.tree, confirmWarnings:input.confirmWarnings};
    const save = {organizationId:actor.organizationId, actorUserId:actor.userId, productId:input.productId, request};
    return {save, product, changes:mutated.changes};
  }
  registry.register(defineStaffProtected({...policy,id:'products.edit_live_configuration',version:'1',description:'Save live product name, description, option groups, inputs, defaults, ordering and priced choices through Product Editor.',transports:[{method:'POST',path:'/api/products/:id/save-live-configuration'}], input:edit,effects:['Save metadata and publish replacement ACTIVE PBV2 version atomically','Preserve unpublished drafts and record audit'],
    preview:async (actor,input,tx) => {
      const {save,product,changes} = await prepare(actor,input,tx);
      const checked = await previewActiveProductEditorConfiguration(tx ?? (await import('../../db')).db,save);
      return {revision:`${checked.updatedAt}/${checked.activeTreeVersionId}`,summary:`Save live configuration for ${product.name}`,details:{productId:product.id,before:{name:product.name,description:product.description}, product:save.request.product,changes,warnings:checked.warnings}};
    }, execute:async (actor,input,tx) => saveActiveProductEditorConfiguration({...((await prepare(actor,input,tx)).save), transaction:tx}),
  }));
}
