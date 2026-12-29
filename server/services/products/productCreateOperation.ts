import type { Express } from 'express';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { OptionNodeV2 } from '@shared/optionTreeV2';
import { auditLogs, materials, productTypes, pricingFormulas, insertProductSchema, type InsertProduct } from '@shared/schema';
import { sanitizeLegacyPriceBreaksForPbv2 } from '@shared/pbv2/legacyPriceBreaks';
import { defaultPbv2EditorOptionGroup, ensurePbv2RuntimeRoots, normalizePbv2EditorGroupOrder } from '@shared/pbv2/editorOptionGrouping';
import { mergeRollPricingFormulaVariables } from '@shared/rollPricingConfiguration';
import { db } from '../../db';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, StaffInputValidationError, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { fingerprint } from '../../operations/readEvidence';
import { productPricingCases, runSavedProductPricingCases } from '../../operations/productSandboxPreview';
import { SharedRepository } from '../../storage/shared.repo';
import { normalizeProductRotationForWrite } from '../../lib/productPricingRotationWrite';
import { withNewProductStorefrontDefault } from './storefrontEnablement';
import { validateCanonicalProductMaterialSelection, canonicalProductMaterialProposalFromTrustedId } from './canonicalProductMaterialOperations';
import { CanonicalPbv2OptionConfigurationError, canonicalPbv2OptionConfigurationOperations } from './canonicalPbv2OptionConfigurationOperations';
import { CanonicalProductPricingError } from './canonicalProductPricingOperations';
import { loadProductPublishReferences, validateCanonicalProductPublishTarget } from './canonicalProductPublishOperations';
import { collectPbv2MaterialValidationIds } from '../pbv2MaterialValidation';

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

const productForm = boundedStaffDocument(insertProductSchema.omit({pbv2ActiveTreeVersionId:true}).strict());
const initialDraft = boundedStaffDocument(z.object({
  treeJson: z.record(z.unknown()),
  pricingChecks: productPricingCases.optional(),
}).strict());
const pricingEngine = z.enum(['pricingProfile','pricingFormula','formulaLibrary']);
const configuredInput = z.object({form:productForm,initialDraft}).strict();
const createInput = configuredInput.extend({initialDraft:initialDraft.optional()}).strict();
type ConfiguredInput = z.output<typeof configuredInput>;

const guidance = {
  form:'Native Product fields. Manual formula pricing uses pricingEngine=pricingFormula and pricingFormula. Include pricingProfileConfig.formulaVariables for product-specific numeric inputs. Configured products start inactive.',
  'initialDraft.treeJson':'PBV2 schemaVersion 2, rootNodeIds, nodes keyed by id, edges and meta. PBV2 rates are in meta.pricingV2.base (integer cents). Select nodes use kind=question, type=INPUT, input.type=select, input.selectionKey and top-level choices with value and label. Group membership uses disabled structural edges. Matrix axes use selection keys and rows use when with stored values. A priced tree with no options can use empty rootNodeIds, nodes and edges.',
  'initialDraft.pricingChecks':'Optional native calculator cases with a label, finished dimensions in inches, quantity and selections keyed by selectionKey. expectedTotalCents compares the result to an intended price.',
};

function invalid(field:string, code:string, reason:string) {
  return new StaffInputValidationError([{path:field,code,reason}],reason);
}

async function prepareConfiguredProduct(actor:StaffOperationActor, input:ConfiguredInput, tx?:StaffOperationTransaction) {
  const database = tx ?? db;
  const {form,initialDraft:{treeJson,pricingChecks}} = input;
  if (form.isActive === true || form.optionTreeJson != null) {
    throw invalid('form','initial_draft_conflict','A configured Product starts inactive. Supply the initial PBV2 tree only in initialDraft.treeJson.');
  }
  if (!form.name.trim()) throw invalid('form.name','product_name_required','Enter a Product name.');
  const values = await prepareNewProduct(database,actor.organizationId,{...form,name:form.name.trim(),isActive:false});
  const engine = pricingEngine.safeParse(values.pricingEngine ?? 'pricingProfile');
  if (!engine.success) throw invalid('form.pricingEngine','unknown_pricing_engine','Select pricingProfile, pricingFormula, or formulaLibrary.');
  values.pricingEngine = engine.data;
  if (values.pricingProfileConfig?.pbv2Override?.enabled === true) {
    throw invalid('form.pricingProfileConfig.pbv2Override','initial_draft_conflict','Place the pricing configuration in the initial draft instead of using a separate override.');
  }
  const rawMeta = treeJson.meta;
  if (rawMeta != null && (typeof rawMeta !== 'object' || Array.isArray(rawMeta))) {
    throw invalid('initialDraft.treeJson.meta','invalid_tree_metadata','PBV2 metadata must be an object.');
  }
  // A copied tree can supply commercial configuration without copying its
  // author stamps or association with an existing intake session.
  const { productIntake, updatedAt, updatedByUserId, applyManualFormulaOnPublish, ...meta } = (rawMeta ?? {}) as Record<string,unknown>;
  if (values.pricingEngine === 'pricingFormula') {
    const formula = values.pricingFormula ?? meta.pricingFormula;
    if (typeof formula !== 'string' || !formula.trim()) {
      throw invalid('form.pricingFormula','manual_formula_missing','Manual Formula pricing requires an expression.');
    }
    values.pricingFormula = formula.trim();
    meta.pricingFormula = values.pricingFormula;
  }
  const formulaVariables = mergeRollPricingFormulaVariables({treeFormulaVariables:meta.formulaVariables,
    treePricingFormulaVariables:meta.pricingFormulaVariables,pricingProfileConfig:values.pricingProfileConfig});
  const pricingMeta = {...meta,pricingProfileKey:values.pricingProfileKey,requiresDimensions:values.measurementMode !== 'quantity_only',
    ...(Object.keys(formulaVariables).length && {formulaVariables,pricingFormulaVariables:formulaVariables})};
  let checked;
  try {
    checked = canonicalPbv2OptionConfigurationOperations.prepareEditorDraft({...treeJson,meta:pricingMeta});
  } catch (error) {
    if (!(error instanceof CanonicalPbv2OptionConfigurationError || error instanceof CanonicalProductPricingError)) throw error;
    const findings = error.findings as {path?:string;code?:string;message?:string}[];
    throw new StaffInputValidationError(findings.length ? findings.map(f => ({
      path:`initialDraft.treeJson.${f.path ?? 'nodes'}`,code:f.code ?? error.code,reason:f.message,
    })) : [{path:'initialDraft.treeJson',code:error.code,reason:error.message}],error.message);
  }
  const editorGrouping = defaultPbv2EditorOptionGroup(Object.values(checked.tree.nodes), checked.tree.edges);
  const validatedTree = editorGrouping ? {...checked.tree,nodes:{...checked.tree.nodes,[editorGrouping.group.id]:editorGrouping.group},
    edges:[...checked.tree.edges,...editorGrouping.containment]} : checked.tree;

  const materialIds = collectPbv2MaterialValidationIds({treeJson:validatedTree,productPrimaryMaterialId:values.primaryMaterialId});
  const materialQuery = materialIds.length ? database.select({id:materials.id,revision:sql<string>`${materials.updatedAt}::text`})
    .from(materials).where(and(eq(materials.organizationId,actor.organizationId),inArray(materials.id,materialIds))).orderBy(materials.id) : null;
  const formulaQuery = values.pricingFormulaId ? database.select({id:pricingFormulas.id,revision:sql<string>`${pricingFormulas.updatedAt}::text`})
    .from(pricingFormulas).where(and(eq(pricingFormulas.organizationId,actor.organizationId),eq(pricingFormulas.id,values.pricingFormulaId))) : null;
  const typeQuery = values.productTypeId ? database.select({id:productTypes.id,revision:sql<string>`${productTypes.updatedAt}::text`})
    .from(productTypes).where(and(eq(productTypes.organizationId,actor.organizationId),eq(productTypes.id,values.productTypeId))) : null;
  const materialRevisions = materialQuery ? await (tx ? materialQuery.for('share') : materialQuery) : [];
  const formulaRevision = formulaQuery ? (await (tx ? formulaQuery.for('share') : formulaQuery))[0] : null;
  const typeRevision = typeQuery ? (await (tx ? typeQuery.for('share') : typeQuery))[0] : null;
  if (materialRevisions.length !== materialIds.length || (formulaQuery && !formulaRevision) || (typeQuery && !typeRevision)) {
    throw invalid('initialDraft.treeJson','reference_unavailable','Select Product Types, materials, and pricing formulas from the current organization.');
  }
  const product = {...values,id:'new',organizationId:actor.organizationId,isActive:false,pbv2ActiveTreeVersionId:null,
    pricingEngine:engine.data,primaryMaterialId:values.primaryMaterialId ?? null,
    pricingFormulaId:values.pricingFormulaId ?? null,updatedAt:new Date(0)};
  const references = await loadProductPublishReferences(database,product,validatedTree);
  if (product.primaryMaterialId && !references.materials.find(material => material.id === product.primaryMaterialId)?.isActive) {
    throw invalid('form.primaryMaterialId','reference_unavailable','Select an active Primary Material in the current organization.');
  }
  if (product.pricingFormulaId && !references.pricingFormula?.isActive) {
    throw invalid('form.pricingFormulaId','reference_unavailable','Select an active pricing formula in the current organization.');
  }
  const validation = validateCanonicalProductPublishTarget({
    product,tree:{id:'new',productId:product.id,organizationId:actor.organizationId,status:'DRAFT',
      schemaVersion:validatedTree.schemaVersion,treeJson:validatedTree,updatedAt:product.updatedAt,publishedAt:null},
    ...references,
  });
  if (validation.errors.length) {
    throw new StaffInputValidationError(validation.errors.map(f => ({path:f.path ?? 'initialDraft.treeJson',code:f.code,reason:f.message})),
      'The initial PBV2 draft has invalid configuration.');
  }
  const orderedNodes = normalizePbv2EditorGroupOrder(Object.values<OptionNodeV2>(validatedTree.nodes));
  const tree = ensurePbv2RuntimeRoots({...validatedTree,nodes:Object.fromEntries(orderedNodes.map(node => [node.id,node]))});
  const prices = pricingChecks ? await runSavedProductPricingCases(product,tree,pricingChecks,database,'initialDraft.pricingChecks') : [];
  if (prices.some(price=>!Number.isSafeInteger(price.totalCents) || price.totalCents<0)) {
    throw invalid('initialDraft.pricingChecks','invalid_price','The calculator did not return a valid selling price.');
  }
  const revision = fingerprint([values,tree,materialRevisions,formulaRevision,typeRevision,prices],Number.POSITIVE_INFINITY);
  return {values,tree,prices,revision,warnings:validation.warnings};
}

export function registerProductCreateOperation(app:Express) {
  const registry = staffOperationsFor(app);
  const policy = {available:(actor:StaffOperationActor) => ['admin','owner'].includes(actor.organizationRole ?? ''),authorize:() => {}};
  const pinned = new WeakMap<StaffOperationTransaction,{inputKey:string;prepared:Awaited<ReturnType<typeof prepareConfiguredProduct>>}>();
  const inputKey = (actor:StaffOperationActor,input:ConfiguredInput) => fingerprint([actor.organizationId,actor.userId,input],Number.POSITIVE_INFINITY);
  registry.register(defineStaffRead({...policy,id:'products.preview_create',description:'Inspect, validate, and optionally calculate an unsaved Product and its initial PBV2 draft.',
    transports:[{method:'POST',path:'/api/products/create-preview'}],input:configuredInput,inputGuidance:guidance,
    async read(actor,input) {
      const prepared = await prepareConfiguredProduct(actor,input);
      return {form:prepared.values,treeJson:prepared.tree,pricingChecks:prepared.prices,warnings:prepared.warnings};
    },
  }));
  registry.register(defineStaffProtected({...policy,id:'products.create',version:'1',description:'Create a catalog Product. An optional initial PBV2 configuration saves one inactive Product and unpublished draft atomically.', transports:[{method:'POST',path:'/api/products'}],effects:['Create product with reviewed workflow and storefront visibility'],input:createInput,inputGuidance:guidance,
    choices:async actor => ({materials:await db.select({id:materials.id,name:materials.name,sku:materials.sku}).from(materials).where(and(eq(materials.organizationId,actor.organizationId),eq(materials.isActive,true))).orderBy(materials.name),productTypes:await db.select({id:productTypes.id,name:productTypes.name}).from(productTypes).where(eq(productTypes.organizationId,actor.organizationId)).orderBy(productTypes.name),formulas:await db.select({id:pricingFormulas.id,name:pricingFormulas.name}).from(pricingFormulas).where(and(eq(pricingFormulas.organizationId,actor.organizationId),eq(pricingFormulas.isActive,true))).orderBy(pricingFormulas.name)}),
    async preview(actor,input,tx) {
      const {form,initialDraft} = input;
      if (!initialDraft) {
        const values = await prepareNewProduct(tx ?? db,actor.organizationId,form);
        return {revision:'new',summary:`Create ${values.isActive ?? true ? 'active' : 'inactive'} product ${values.name}`,details:{product:values}};
      }
      const configured = {form,initialDraft};
      const prepared = await prepareConfiguredProduct(actor,configured,tx);
      const mismatches = prepared.prices.flatMap((price,index) => price.matches === false ? [{
        path:`initialDraft.pricingChecks[${index}].expectedTotalCents`,code:'price_mismatch',
        reason:`${price.label}: expected ${price.expectedTotalCents} cents, calculator returned ${price.totalCents} cents.`,
      }] : []);
      if (mismatches.length) throw new StaffInputValidationError(mismatches,'The calculator totals do not match the requested prices.');
      if (tx) pinned.set(tx,{inputKey:inputKey(actor,configured),prepared});
      return {revision:prepared.revision,summary:`Create inactive ${prepared.values.name} and its initial PBV2 draft`,
        details:{product:prepared.values,initialDraft:{status:'DRAFT',pricingChecks:prepared.prices,warnings:prepared.warnings}}};
    },
    async execute(actor,input,tx) {
      const repo = new SharedRepository(tx);
      const {form,initialDraft} = input;
      if (!initialDraft) return repo.createProduct(actor.organizationId,await prepareNewProduct(tx,actor.organizationId,form),tx);
      const saved = pinned.get(tx);
      pinned.delete(tx);
      const configured = {form,initialDraft};
      if (saved && saved.inputKey !== inputKey(actor,configured)) throw new StaffOperationError(409,'The reviewed Product configuration changed.');
      const prepared = saved?.prepared ?? await prepareConfiguredProduct(actor,configured,tx);
      if (prepared.prices.some(price => price.matches === false)) throw new StaffOperationError(409,'The calculator totals do not match the requested prices.');
      const product = await repo.createProduct(actor.organizationId,prepared.values,tx);
      const {draft} = await canonicalPbv2OptionConfigurationOperations.saveEditorDraft({
        organizationId:actor.organizationId,actorUserId:actor.userId,productId:product.id,treeJson:prepared.tree,createDraft:true,transaction:tx,
      });
      if (product.isActive || product.pbv2ActiveTreeVersionId || draft.status !== 'DRAFT' ||
          fingerprint(draft.treeJson,Number.POSITIVE_INFINITY) !== fingerprint(prepared.tree,Number.POSITIVE_INFINITY)) {
        throw new StaffOperationError(409,'The saved Product or draft differs from the review. Creation was rolled back.');
      }
      await tx.insert(auditLogs).values({organizationId:actor.organizationId,userId:actor.userId,entityType:'product',entityId:product.id,
        actionType:'product_configuration_created',description:'Created inactive Product and its initial PBV2 draft.',newValues:{draftTreeVersionId:draft.id}});
      return {...product,draftTreeVersionId:draft.id};
    },
  }));
}
