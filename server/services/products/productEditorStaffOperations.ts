import type { Express } from 'express';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { pbv2TreeVersions, products, organizations, productIntakeSessions, updateProductSchema } from '@shared/schema';
import { extractProductOptionPricingMatrix } from '@shared/productOptionPricingMatrix';
import { pricingV2Schema } from '@shared/optionTreeV2';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { applyPbv2OptionConfigurationMutations, pbv2OptionConfigurationMutationSchema, canonicalPbv2OptionConfigurationOperations, CanonicalPbv2OptionConfigurationError, productDraftConflictMessage } from './canonicalPbv2OptionConfigurationOperations';
import { previewActiveProductEditorConfiguration, saveActiveProductEditorConfiguration, saveRequestSchema } from './canonicalProductEditorSaveOperations';
import { canonicalProductPublishOperations, CanonicalProductPublishOperations, loadProductPublishReferences, validateCanonicalProductPublishTarget } from './canonicalProductPublishOperations';

import { prepareTestedProductDraft, testedProductDraftGuidance, testedProductDraftInput } from './testedProductDraft';

const target = z.object({productId:z.string().min(1).max(160)}).strict();
// The editor schema strips unknown keys. A reviewed replacement must reject
// misspellings, rather than silently clearing an existing selling rate.
const reviewedPricing = z.unknown().transform((raw,ctx)=>{
  const parsed=pricingV2Schema.safeParse(raw);
  if (!parsed.success || !isDeepStrictEqual(raw,parsed.data)) {
    ctx.addIssue({code:'custom',message:'Use supported native PBV2 pricing fields and units'});
    return z.NEVER;
  }
  return parsed.data;
});
const builder=boundedStaffDocument(z.object({options:z.array(pbv2OptionConfigurationMutationSchema).min(1).max(24).optional(),pricingV2:reviewedPricing.optional()}).strict());
const edit = target.extend({
  product:boundedStaffDocument(updateProductSchema.pick({name:true,description:true,shopName:true,category:true,productTypeId:true,primaryMaterialId:true,measurementMode:true,workflowIntent:true,requiresProductionJob:true,requiresProofApproval:true,artworkPolicy:true,pricingMode:true,pricingEngine:true,pricingFormula:true,pricingFormulaId:true,pricingProfileKey:true,allowZeroPrice:true,minPricePerItem:true,useNestingCalculator:true,sheetWidth:true,sheetHeight:true,materialType:true}).strict()).optional(),
  request:boundedStaffDocument(saveRequestSchema).optional(),
  builder:builder.optional(),
  confirmWarnings:z.boolean().optional(),
  ...testedProductDraftInput.omit({productId:true}).partial().shape,
}).strict().superRefine((v, ctx) => {
  const tested = v.candidate || v.sourceTreeVersionId || v.pricingChecks;
  if (tested) {
    const guide = (path: string, message: string) => ctx.addIssue({
      code:'custom', path:[path], message, params:{staffInputGuidance:message},
    });
    if (!v.candidate) guide('candidate', 'Supply the targeted Product Builder changes.');
    if (!v.sourceTreeVersionId) guide('sourceTreeVersionId', 'Use the active version ID from products.live_configuration.');
    if (!v.pricingChecks) guide('pricingChecks', testedProductDraftGuidance.pricingChecks);
    for (const key of ['product','request','builder','confirmWarnings'] as const) {
      if (v[key] !== undefined) guide(key, 'Omit this editor field when using a tested candidate.');
    }
  } else if (v.request ? v.product || v.builder || v.confirmWarnings !== undefined
    : !v.builder?.options && !v.builder?.pricingV2 && !Object.keys(v.product ?? {}).length) {
    ctx.addIssue({code:'custom',message:'Provide one editor form or product/builder changes.'});
  }
});

const draftEdit = target.extend({
  draftId:z.string().uuid().optional(),expectedDraftUpdatedAt:z.string().datetime().optional(),
  createDraft:z.boolean().optional(),skipAutoActivation:z.boolean().optional(),
  builder:builder.optional(),treeJson:boundedStaffDocument(z.record(z.unknown())).optional(),
  ...testedProductDraftInput.omit({productId:true}).partial().shape,
}).superRefine((v, ctx) => {
  const guide = (path: string, message: string) => ctx.addIssue({
    code: 'custom', path: [path], message, params: { staffInputGuidance: message },
  });
  if (v.candidate || v.sourceTreeVersionId || v.pricingChecks) {
    if (!v.candidate) guide('candidate', 'Provide targeted changes in candidate.options, candidate.base, or another supported candidate field.');
    if (!v.sourceTreeVersionId) guide('sourceTreeVersionId', 'Use the active or saved draft version ID from products.live_configuration.');
    if (!v.pricingChecks) guide('pricingChecks', 'Supply a labeled calculator case for each choice, with width, height, quantity and selections.');
    if (v.draftId && v.draftId !== v.sourceTreeVersionId) guide('draftId', 'To update an explicitly selected draft, use that exact ID in both draftId and sourceTreeVersionId.');
    for (const key of ['builder', 'treeJson', 'expectedDraftUpdatedAt', 'skipAutoActivation'] as const) {
      if (v[key] !== undefined) guide(key, 'Omit this editor field when using a tested candidate.');
    }
    return;
  }
  if (v.createDraft && v.draftId) guide('draftId', 'Omit draftId to create a separate draft.');
  if (v.expectedDraftUpdatedAt && !v.draftId) guide('draftId', 'A draft version check requires the specific draft ID.');
  if ((v.createDraft || v.draftId) && v.skipAutoActivation === false) guide('skipAutoActivation', 'A specifically targeted draft must remain unpublished.');
  if (v.treeJson && v.builder) guide('builder', 'Send a native tree or targeted builder changes, one per request.');
  if (!v.treeJson && !v.draftId) guide('draftId', 'For builder changes, use a saved draftId. To start from an active tree, use candidate, sourceTreeVersionId and pricingChecks together.');
  if (!v.treeJson && !v.builder?.options && !v.builder?.pricingV2) guide('candidate', 'Provide a tested candidate, a native tree, or targeted draft builder changes.');
});

async function current(actor: StaffOperationActor, productId: string, tx?: StaffOperationTransaction) {
  const database = tx ?? (await import('../../db')).db;
  const [product] = await database.select().from(products).where(and(eq(products.organizationId,actor.organizationId), eq(products.id,productId))).limit(1);
  if (!product?.isActive) throw new StaffOperationError(404,'Live configurable product not found');
  if (!product.pbv2ActiveTreeVersionId) return {product, active:null};
  const [active] = await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,productId),eq(pbv2TreeVersions.status,'ACTIVE'),eq(pbv2TreeVersions.id,product.pbv2ActiveTreeVersionId))).limit(1);
  if (!active) throw new StaffOperationError(409,'Active PBV2 version is unavailable');
  return {product, active};
}

const configurationView=z.enum(['summary','tree']);
const configurationInput = target.extend({
  draftTreeVersionId:z.string().min(1).max(160).optional(),
  view:configurationView.optional(),
  inputKey:z.string().min(1).max(160).optional(),
  choiceOffset:z.number().int().min(0).max(10000).optional(),
});
type TreeReadInput={productId:string;draftTreeVersionId?:string;view?:z.infer<typeof configurationView>;inputKey?:string;choiceOffset?:number};
type EditorTree = {id:string;configuration:Record<string,any>};
function summarizeConfiguration(version:EditorTree|null,input:TreeReadInput) {
  if (!version) return null;
  if (input.view==='tree') return version;
  const tree=version.configuration;
  const matrix=extractProductOptionPricingMatrix(tree);
  const nodes=Object.values(tree.nodes??{}).filter((node:any)=>node?.status!=='DELETED');
  const inputs=nodes.filter((node:any)=>node.type==='INPUT' && (!input.inputKey || node.input?.selectionKey===input.inputKey));
  const offset=input.choiceOffset??0;
  return {id:version.id,formula:tree.meta?.pricingFormula??null,formulaOutputMeaning:tree.meta?.formulaOutputMeaning??null,
    base:tree.meta?.pricingV2?.base??null,matrix:matrix?{axes:matrix.dimensions,rows:matrix.rows.length,unit:tree.meta?.pricingV2?.optionMatrixPricingUnit??null}:null,
    groups:nodes.filter((node:any)=>node.type==='GROUP').slice(0,24).map((node:any)=>({id:node.id,key:node.key,label:node.label})),
    inputCount:inputs.length,inputs:inputs.slice(0,20).map((node:any)=>({
      id:node.id,selectionKey:node.input?.selectionKey,type:node.input?.type,label:node.label,status:node.status,
      required:node.input?.required===true,defaultValue:node.input?.defaultValue??null,choiceCount:node.choices?.length??0,
      nextChoiceOffset:node.choices?.length>offset+24?offset+24:null,
      choices:node.choices?.slice(offset,offset+24).map((choice:any)=>({value:choice.value,label:choice.label,priced:!!(choice.pricingOverride || choice.pricingImpact?.length)}))??[],
    })),
  };
}
type TreePair={draft:typeof pbv2TreeVersions.$inferSelect|null;active:typeof pbv2TreeVersions.$inferSelect|null};
type ConfigurationSummary = Exclude<ReturnType<typeof summarizeConfiguration>, EditorTree | null>;

function pricingText(value: unknown, max = 160) {
  return typeof value === 'string' && value.length <= max ? value : null;
}

function finiteNumber(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function selectionValue(value: unknown) {
  if (typeof value === 'boolean') return value;
  return pricingText(value) ?? finiteNumber(value);
}

function mcpConfigurationSummary(summary: ConfigurationSummary | null, args: Record<string, unknown>) {
  if (!summary) return null;
  const choiceLimit = args.inputKey ? 24 : 4;
  const offset = Number(args.choiceOffset ?? 0);
  const { base, matrix } = summary;
  return {
    id: summary.id,
    formula: pricingText(summary.formula, 4000),
    formulaOutputMeaning: pricingText(summary.formulaOutputMeaning),
    base: base ? {
      perSqftCents: finiteNumber(base.perSqftCents),
      perPieceCents: finiteNumber(base.perPieceCents),
      minimumChargeCents: finiteNumber(base.minimumChargeCents),
    } : null,
    matrix: matrix ? {
      axes: matrix.axes.slice(0, 16).map(axis => pricingText(axis)),
      axisCount: matrix.axes.length,
      rows: matrix.rows,
      unit: pricingText(matrix.unit),
    } : null,
    groups: summary.groups.map(group => ({ id: pricingText(group.id), key: pricingText(group.key), label: pricingText(group.label) })),
    inputCount: summary.inputCount,
    inputs: summary.inputs.map(input => {
      const choices = input.choices?.slice(0, choiceLimit) ?? [];
      return {
        id: pricingText(input.id), selectionKey: pricingText(input.selectionKey), type: pricingText(input.type),
        label: pricingText(input.label), status: pricingText(input.status), required: input.required,
        defaultValue: Array.isArray(input.defaultValue) ? input.defaultValue.slice(0, 8).map(selectionValue) : selectionValue(input.defaultValue),
        choiceCount: input.choiceCount,
        nextChoiceOffset: offset + choices.length < input.choiceCount ? offset + choices.length : null,
        choices: choices.map((choice: { value: unknown; label: unknown; priced: boolean }) => ({
          value: selectionValue(choice.value), label: pricingText(choice.label), priced: choice.priced,
        })),
      };
    }),
  };
}

export function projectMcpProductConfiguration(data: unknown, args: Record<string, unknown>) {
  const summary = data as {
    productId: string; name: string; active: ConfigurationSummary | null; draft: ConfigurationSummary | null;
    pricingSource: { engine: unknown; profileKey: unknown; formulaId: unknown; manualFormula: unknown; measurementMode: unknown };
  };
  const { engine, profileKey, formulaId, manualFormula, measurementMode } = summary.pricingSource;
  return {
    productId: summary.productId,
    name: summary.name,
    pricingSource: {
      engine: pricingText(engine), profileKey: pricingText(profileKey), formulaId: pricingText(formulaId),
      manualFormula: pricingText(manualFormula, 4000), measurementMode: pricingText(measurementMode),
    },
    active: mcpConfigurationSummary(summary.active, args),
    draft: mcpConfigurationSummary(summary.draft, args),
  };
}

const treeDelivery=new WeakMap<object,TreePair>();
export function nativeTreeResponse(result:unknown) {const data=treeDelivery.get(result as object);if(!data)throw new Error('Missing native editor response');return data;}
export function registerProductEditorStaffOperations(app: Express) {
  const registry = staffOperationsFor(app);
  const policy = {available:(actor: StaffOperationActor) => ['admin','owner'].includes(actor.organizationRole ?? ''), authorize:() => { /* current() scopes product and tree to this actor. */ }};
  function requireExplicitDraft(isActive: boolean, input: z.infer<typeof draftEdit>) {
    if (isActive && !input.createDraft && !input.draftId) {
      throw new StaffOperationError(409, 'Use Save Changes for a live product edit. To keep changes unpublished, explicitly create a draft or select an existing draft.');
    }
  }
  async function draftPlan(actor:StaffOperationActor,input:z.infer<typeof draftEdit>,tx?:StaffOperationTransaction) {
    if (input.candidate) {
      const args = testedProductDraftInput.parse({ productId: input.productId, sourceTreeVersionId: input.sourceTreeVersionId, candidate: input.candidate, pricingChecks: input.pricingChecks });
      const database = tx ?? (await import('../../db')).db;
      const [product] = await database.select().from(products)
        .where(and(eq(products.organizationId, actor.organizationId), eq(products.id, args.productId))).limit(1);
      if (!product) throw new StaffOperationError(404, 'Product not found');
      requireExplicitDraft(product.isActive, input);

      const lookup = database.select().from(pbv2TreeVersions).where(and(
        eq(pbv2TreeVersions.organizationId, actor.organizationId),
        eq(pbv2TreeVersions.productId, product.id),
        eq(pbv2TreeVersions.id, args.sourceTreeVersionId),
        inArray(pbv2TreeVersions.status, ['ACTIVE', 'DRAFT']),
      )).limit(1);
      // During GO, keep the reviewed baseline stable until the new draft is saved.
      const [source] = await (tx ? lookup.for('share') : lookup);
      if (!source || (source.status === 'ACTIVE' && product.pbv2ActiveTreeVersionId !== source.id)) {
        throw new StaffOperationError(409, 'Choose a current active configuration or a saved draft from products.live_configuration for this product.');
      }
      if (input.draftId && source.status !== 'DRAFT') throw new StaffOperationError(409, 'The selected configuration is no longer an unpublished draft.');
      if (!input.draftId) {
        const [existing] = await database.select({id:pbv2TreeVersions.id}).from(pbv2TreeVersions).where(and(
          eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,product.id),eq(pbv2TreeVersions.status,'DRAFT'),
        )).limit(1);
        if (existing) throw new StaffOperationError(409, productDraftConflictMessage);
      }
      const tested = await prepareTestedProductDraft(product, source, args, tx);
      return {...tested,details:{...tested.details,...(input.draftId && {updatesSavedDraft:true})},validation:null};
    }
    const database=tx ?? (await import('../../db')).db;
    const [product]=await database.select().from(products).where(and(eq(products.organizationId,actor.organizationId),eq(products.id,input.productId))).limit(1);
    if(!product) throw new StaffOperationError(404,'Product not found');
    requireExplicitDraft(product.isActive, input);
    const [draft]=await database.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,input.productId),input.draftId?eq(pbv2TreeVersions.id,input.draftId):undefined,eq(pbv2TreeVersions.status,'DRAFT'))).limit(1);
    if(input.createDraft && draft) throw new StaffOperationError(409, productDraftConflictMessage);
    if(input.draftId && !draft) throw new StaffOperationError(404,'Selected product draft not found');
    if(input.expectedDraftUpdatedAt && draft?.updatedAt.toISOString() !== input.expectedDraftUpdatedAt) {
      throw new StaffOperationError(409, 'This draft changed. Reload the draft before saving.');
    }
    const applied=input.builder?.options ? applyPbv2OptionConfigurationMutations(draft.treeJson,input.builder.options) : {tree:structuredClone(input.treeJson ?? draft.treeJson),changes:[]};
    if(input.builder?.pricingV2) applied.tree.meta={...applied.tree.meta,pricingV2:input.builder.pricingV2};
    const checked=canonicalPbv2OptionConfigurationOperations.prepareEditorDraft(applied.tree);
    const [org]=await database.select({mode:organizations.pbv2ActivationMode}).from(organizations).where(eq(organizations.id,actor.organizationId));
    const [linked]=await database.select({id:productIntakeSessions.id}).from(productIntakeSessions).where(and(eq(productIntakeSessions.organizationId,actor.organizationId),eq(productIntakeSessions.createdProductId,product.id),eq(productIntakeSessions.status,'draft_created'))).limit(1);
    const attempt=!product.isActive && org?.mode==='auto_on_save' && !linked && !input.skipAutoActivation && !input.draftId && !input.createDraft;
    const refs=attempt?await loadProductPublishReferences(database,product,checked.tree):undefined;
    const validation=refs?validateCanonicalProductPublishTarget({product,tree:{id:draft?.id??'new',organizationId:actor.organizationId,productId:product.id,status:'DRAFT',schemaVersion:2,treeJson:checked.tree,publishedAt:null,updatedAt:product.updatedAt},...refs}):null;
    return {revision:JSON.stringify([product.updatedAt,draft?.id,draft?.updatedAt,org?.mode,linked?.id,refs,product.pbv2ActiveTreeVersionId]),tree:checked.tree,validation,details:{draftId:draft?.id ?? null,productId:input.productId,changes:applied.changes,sanitizerChanges:checked.sanitizerChanges,activationAttempted:attempt,willActivate:attempt&&!validation?.errors.length,findings:validation?.findings??[],previousActiveVersion:product.pbv2ActiveTreeVersionId,...(input.treeJson?{replacesTree:true}:{builder:input.builder}),...(input.builder?.pricingV2 ? {previousPricing:draft.treeJson.meta?.pricingV2 ?? null} : {})}};
  }
  registry.register(defineStaffProtected({...policy,id:'products.edit_draft_configuration',version:'3',transports:[{method:'PUT',path:'/api/products/:productId/pbv2/draft'}],description:'Save a tested unpublished configuration when staff explicitly requests a draft, or when starting from an inactive product. For ordinary edits to a live product use products.edit_live_configuration. For a tested draft supply sourceTreeVersionId, candidate changes and pricingChecks together. Native editor forms also support legacy draft saves.',input:draftEdit,
    inputGuidance:{...testedProductDraftGuidance, sourceTreeVersionId:'Use the active configuration for a new unpublished draft. When staff deliberately selects an existing draft to edit, use that draft ID in both sourceTreeVersionId and draftId.',draftId:'Only use an existing draft ID when staff intends to edit that draft. One unpublished draft can be saved per product.',createDraft:'Set true to explicitly save an unpublished draft for an active product.'},
    effects:['Save the reviewed draft. A tested candidate stays unpublished; activation requires a separate Publish approval. Legacy editor forms still follow the reviewed activation policy.'],preview:async(actor,input,tx)=>{const {revision,details}=await draftPlan(actor,input,tx);return {revision,summary:'updatesSavedDraft' in details?'Update unpublished product configuration':details.willActivate?'Save and activate product configuration':'Save unpublished product configuration',details};},execute:async(actor,input,tx)=>{
    const {tree,details,validation}=await draftPlan(actor,input,tx);
    const {draft}=await canonicalPbv2OptionConfigurationOperations.saveEditorDraft({organizationId:actor.organizationId,actorUserId:actor.userId,productId:input.productId,draftId:input.draftId,createDraft:input.candidate?!input.draftId:input.createDraft,treeJson:tree,transaction:tx}).catch(error=>{
      if(error instanceof CanonicalPbv2OptionConfigurationError && error.code==='PBV2_DRAFT_CONFLICT') throw new StaffOperationError(409,error.message);
      throw error;
    });
    if(!details.activationAttempted)return {success:true,data:draft,activationAttempted:false};
    if(validation?.errors.length)return {success:true,data:draft,activationAttempted:true,activationResult:{success:false,activated:false,errorCode:'VALIDATION_ERRORS',message:'Draft saved but not activated: validation errors present',findings:validation.findings}};
    const publish=CanonicalProductPublishOperations.inTransaction(tx);const proposal=await publish.propose({organizationId:actor.organizationId,productId:input.productId,treeVersionId:draft.id});await publish.execute({...proposal,organizationId:actor.organizationId,actorUserId:actor.userId,activateProduct:false,confirmWarnings:true});
    return {success:true,data:draft,activationAttempted:true,activationResult:{success:true,activated:true,message:'Draft saved and activated successfully',findings:validation?.warnings.length?validation.findings:undefined}};
  }}));
  const publishInput = z.object({treeVersionId:z.string().min(1),confirmWarnings:z.boolean().optional(),activateProduct:z.boolean().default(false),
    revision:z.object({productUpdatedAt:z.string().datetime(),treeUpdatedAt:z.string().datetime()}).strict().optional(),
  }).strict();
  function assertPublishRevision(input:z.infer<typeof publishInput>, proposal:Awaited<ReturnType<typeof canonicalProductPublishOperations.propose>>) {
    if (input.revision && (input.revision.productUpdatedAt !== proposal.expectedProductUpdatedAt ||
        input.revision.treeUpdatedAt !== proposal.expectedTreeUpdatedAt)) {
      throw new StaffOperationError(409,'The product or draft changed. Reload and review the current configuration before activating.');
    }
  }
  registry.register(defineStaffProtected({...policy,id:'products.publish_configuration',version:'1',description:'Validate and publish a specific PBV2 draft; optionally activate its product.',transports:[{method:'POST',path:'/api/pbv2/tree-versions/:id/publish'}], input:publishInput, effects:['Publish PBV2 draft as ACTIVE and replace product pointer','Apply explicitly requested product activation and record audit'],
    preview:async (actor,input,tx) => {
      const op = tx ? CanonicalProductPublishOperations.inTransaction(tx) : canonicalProductPublishOperations;
      const proposal = await op.propose({organizationId:actor.organizationId, treeVersionId:input.treeVersionId});
      assertPublishRevision(input,proposal);
      if (proposal.alreadyPublished) throw new StaffOperationError(409,'This configuration is already published');
      if (proposal.warnings.length && !input.confirmWarnings) throw new StaffOperationError(409,`Confirm publish warnings: ${proposal.warnings.map(w=>w.message).join('; ')}`);
      return {revision:proposal.fingerprint,summary:`Publish ${proposal.productName}${input.activateProduct ? ' and activate product' : ''}`, details:{...proposal,activateProduct:input.activateProduct}};
    },execute:async (actor,input,tx) => {
      const op = CanonicalProductPublishOperations.inTransaction(tx);
      const proposal = await op.propose({organizationId:actor.organizationId,treeVersionId:input.treeVersionId});
      assertPublishRevision(input,proposal);
      if (proposal.warnings.length && !input.confirmWarnings) return {success:true,requiresWarningsConfirm:true,findings:proposal.warnings};
      const result=await op.execute({...proposal,...input,organizationId:actor.organizationId,actorUserId:actor.userId});
      return {success:true,data:result.tree,product:result.product,productId:result.product.id,pbv2ActiveTreeVersionId:result.tree.id,findings:proposal.warnings,...(proposal.alreadyPublished?{message:'Tree version already published and active'}:{})};
    },
  }));
  registry.register(defineStaffRead({...policy,available:() => true,id:'products.live_configuration',description:'Read native active and draft configuration IDs, option keys and choice values, defaults, matrix axes, and pricing source. Request the full tree only if necessary.',
    inputGuidance:{view:'Summary is the default. Use inputKey and choiceOffset for additional choices. Use tree only if you need the complete native configuration.'},
    transports:[{method:'GET',path:'/api/products/:productId/pbv2/tree'}],
    input:configurationInput.extend({draftTreeVersionId:z.string().min(1).optional()}),
    mcpRead:{input:configurationInput.extend({view:z.literal('summary').optional()}),project:projectMcpProductConfiguration},
    read:async (actor,{productId,draftTreeVersionId}:TreeReadInput) => {
    const {db}=await import('../../db');
    const [product]=await db.select().from(products).where(and(eq(products.id,productId),eq(products.organizationId,actor.organizationId))).limit(1);
    if(!product)throw new StaffOperationError(404,'Product not found');
    const row=async(id:string,status:'DRAFT'|'ACTIVE')=>(await db.select().from(pbv2TreeVersions).where(and(eq(pbv2TreeVersions.organizationId,actor.organizationId),eq(pbv2TreeVersions.productId,productId),eq(pbv2TreeVersions.id,id),eq(pbv2TreeVersions.status,status))).limit(1))[0] ?? null;
    const draft=draftTreeVersionId ? await row(draftTreeVersionId,'DRAFT') : await (await import('../pricing/PricingService')).loadCurrentPbv2DraftTreeVersion({organizationId:actor.organizationId,productId});
    if(draftTreeVersionId && !draft)throw new StaffOperationError(404,'Requested PBV2 draft tree was not found for this product.');
    const active=product.pbv2ActiveTreeVersionId ? await row(product.pbv2ActiveTreeVersionId,'ACTIVE') : null;
    const safe=(r:typeof active)=>{if(!r)return null;const {productImages:_,...meta}=r.treeJson.meta ?? {};return {id:r.id,configuration:{...r.treeJson,meta}};};
    const result={productId,name:product.name,draft:safe(draft),active:safe(active),pricingSource:{
      engine:product.pricingEngine,profileKey:product.pricingProfileKey,formulaId:product.pricingFormulaId,
      manualFormula:product.pricingEngine==='pricingFormula'?product.pricingFormula:null,measurementMode:product.measurementMode,
    }};treeDelivery.set(result,{draft,active});return result;
  },projectForDispatch:(_actor,raw,input)=>{
    const result=raw as {productId:string;name:string;active:EditorTree|null;draft:EditorTree|null;pricingSource:unknown};
    return {...result,active:summarizeConfiguration(result.active,input),draft:summarizeConfiguration(result.draft,input)};
  }}));
  async function prepare(actor: StaffOperationActor, input:z.infer<typeof edit>, tx?: StaffOperationTransaction) {
    const {product,active} = await current(actor,input.productId,tx);
    const target = {organizationId:actor.organizationId, actorUserId:actor.userId, productId:product.id};
    if (input.request) return {save:{...target,request:input.request}, product, changes:[], previousTree:active?.treeJson};
    if (!active) throw new StaffOperationError(409,'This product has no live PBV2 version. Open its editor to configure it before preparing a targeted PBV2 edit.');
    if (input.candidate) {
      const args = testedProductDraftInput.parse({
        productId:product.id, sourceTreeVersionId:input.sourceTreeVersionId,
        candidate:input.candidate, pricingChecks:input.pricingChecks,
      });
      if (args.sourceTreeVersionId !== active.id) {
        throw new StaffOperationError(409, 'Read the current active version of this product before preparing the live edit. Saved drafts have a separate Publish action.');
      }
      const tested = await prepareTestedProductDraft(product, active, args, tx);
      const save = {...target, request:{
        expectedProductUpdatedAt:product.updatedAt.toISOString(), expectedActiveTreeVersionId:active.id,
        product:{}, treeJson:tested.tree, confirmWarnings:true,
      }};
      return {...tested, save, product, changes:tested.details.changes, previousTree:active.treeJson};
    }
    const options = input.builder?.options;
    const mutated = options ? applyPbv2OptionConfigurationMutations(active.treeJson,options) : {tree:structuredClone(active.treeJson),changes:[]};
    if (input.builder?.pricingV2) mutated.tree.meta = {...mutated.tree.meta, pricingV2:input.builder.pricingV2};
    const request = {expectedProductUpdatedAt:product.updatedAt.toISOString(), expectedActiveTreeVersionId:active.id, product:input.product ?? {}, treeJson:mutated.tree, confirmWarnings:input.confirmWarnings};
    const save = {...target, request};
    return {save, product, changes:mutated.changes, previousTree:active.treeJson};
  }
  registry.register(defineStaffProtected({...policy,id:'products.edit_live_configuration',version:'1',
    description:'Default for editing an active product in Product Builder. Save and publish in one GO, preserving saved drafts. For pricing and option changes supply the active sourceTreeVersionId, candidate and pricingChecks together. Supports choice percentages, rates, defaults, matrix and formula changes. Native editor forms also support metadata.',
    inputGuidance:{...testedProductDraftGuidance,sourceTreeVersionId:'Use the active configuration ID from products.live_configuration. An existing unpublished draft stays separate.'},
    transports:[{method:'POST',path:'/api/products/:id/save-live-configuration'}], input:edit,effects:['Save metadata and publish replacement ACTIVE PBV2 version atomically','Preserve unpublished drafts and record audit'],
    preview:async (actor,input,tx) => {
      const prepared = await prepare(actor,input,tx);
      const {save,product,changes,previousTree} = prepared;
      const checked = await previewActiveProductEditorConfiguration(tx ?? (await import('../../db')).db,save);
      if ('details' in prepared && prepared.details) {
        const {activationAttempted:_attempted, willActivate:_activate, formulaEffect:_effect, ...tested} = prepared.details;
        return {revision:prepared.revision,summary:`Save and publish changes to ${product.name}`,
          details:{...tested, warnings:checked.warnings}};
      }
      return {revision:`${checked.updatedAt}/${checked.activeTreeVersionId}`,summary:`Save live configuration for ${product.name}`,details:{productId:product.id,metadata:checked.metadataChanges,changes,warnings:checked.warnings,...(input.request ? {replacesTree:true,configuration:input.request.treeJson}:{}),...(input.builder?.pricingV2 ? {pricingBefore:previousTree?.meta?.pricingV2 ?? null,pricingAfter:input.builder.pricingV2} : {})}};
    }, execute:async (actor,input,tx) => saveActiveProductEditorConfiguration({...((await prepare(actor,input,tx)).save), transaction:tx}),
  }));
}
