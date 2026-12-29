import { createHash } from 'node:crypto';
import type { Express, Request } from 'express';
import { z } from 'zod';
import { productIntakeAnswersPatchRequestSchema, productIntakeDraftPricingPatchRequestSchema, productIntakeSessionListQuerySchema, productIntakeWizardAnalyzeRequestFields, productIntakeWizardAnalyzeRequestSchema } from '@shared/productIntakeWizardSchemas';
import { db } from '../../db';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { analyzeCatalogMigrationSource, CATALOG_MIGRATION_LAB_MAX_SOURCE_BYTES } from '../catalogMigrationLab/analyzer';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { formulaTemplates, productIntakeSessions, productIntakeQuestions, productIntakeAnswers, productIntakeAiDiagnostics, users } from '@shared/schema';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, staffActorFromRequest, StaffInputValidationError, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { createDbProductIntakeDraftCreator, prepareIntakeDraft } from './productIntakeDraftService';
import { createDbProductIntakeDraftReviewService } from './productIntakeDraftReviewService';
import { createDbProductIntakeSessionStore, generateProductIntakeQuestions, projectProductIntakeAnswerUpdate, validateProductIntakeCorrectionReferences, ProductIntakeSessionError } from './productIntakeSessionService';
import { generateProductIntakeBrief, type ProductIntakeBriefInput } from './productIntakeBriefService';
import { catalogMigrationLabAnalyzerRequestSchema } from '@shared/catalogMigrationLabSchemas';

const basePath = '/api/admin/product-intake-wizard';
export function hasIntakeAuthority(role:unknown,platformAdmin:unknown,platformDeveloper:unknown) {
  return role==='owner' || role==='admin' || platformAdmin===true || platformDeveloper===true;
}
export function intakeActorFromRequest(req:Request) {
  return staffActorFromRequest(req);
}
export const catalogLabPolicy = {available: async(actor:StaffOperationActor,tx?:StaffOperationTransaction) => {
  if(hasIntakeAuthority(actor.organizationRole,false,false)) return true;
  const [user]=await (tx ?? db).select({admin:users.isPlatformAdmin,developer:users.isPlatformDeveloper}).from(users).where(eq(users.id,actor.userId)).limit(1).catch(()=>[]);
  return hasIntakeAuthority(null,user?.admin,user?.developer);
}, authorize: () => { /* All targets are tenant-scoped by the wizard services. */ }};
const policy=catalogLabPolicy;
const session = z.object({sessionId: z.string().min(1).max(160)}).strict();
export function registerIntakeDiagnostics(app:Express,deps:{list:(org:string,id?:string)=>Promise<import('@shared/productIntakeWizardSchemas').ProductIntakeAiDiagnostic[]>;ready:(org:string,user:string)=>Promise<import('@shared/productIntakeWizardSchemas').ProductIntakeAiReadiness>}) {
  const ops=staffOperationsFor(app);
  ops.register(defineStaffRead({...policy,id:'product_intake.diagnostics',description:'Inspect wizard diagnostic counts for this organization or session.',input:z.object({sessionId:z.string().min(1).optional()}).strict(),transports:[{method:'GET',path:`${basePath}/ai-diagnostics`}],read:(actor,i)=>deps.list(actor.organizationId,i.sessionId),projectForDispatch:(_a,data)=>(data as Awaited<ReturnType<typeof deps.list>>).map(r=>({id:r.id,sessionId:r.sessionId,sourceType:r.sourceType,createdAt:r.createdAt,validationIssueCount:r.validationErrors.length,repairCount:r.repairActions?.length??0}))}));
  ops.register(defineStaffRead({...policy,id:'product_intake.readiness',description:'Check availability of configured wizard AI.',input:z.object({}).strict(),transports:[{method:'GET',path:`${basePath}/ai-readiness`}],read:a=>deps.ready(a.organizationId,a.userId),projectForDispatch:(_a,data)=>{const {enabled,featureReviewEnabled,canAttemptLiveAi}=data as Awaited<ReturnType<typeof deps.ready>>;return {enabled,featureReviewEnabled,canAttemptLiveAi};}}));
}
export const intakeCleanupFilter = z.discriminatedUnion('mode',[
  z.object({mode:z.literal('selected'),sessionIds:z.array(z.string().min(1)).min(1).max(200)}).strict(),
  z.object({mode:z.literal('abandoned')}).strict(),z.object({mode:z.literal('analyzer_fallback')}).strict(),
]);
const target = (actor: StaffOperationActor, sessionId: string) => ({organizationId: actor.organizationId, userId: actor.userId, sessionId});
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v)).digest('hex');
type References = Partial<Pick<ProductIntakeBriefInput, 'templates' | 'materials'>>;

export function registerIntakeStaffOperations(app: Express, references: (org: string, database?: Pick<typeof db,'select'>) => Promise<References>, dependencies:{productIntakeSessionStore?:ReturnType<typeof createDbProductIntakeSessionStore>;productIntakeDraftReviewService?:ReturnType<typeof createDbProductIntakeDraftReviewService>;productIntakeDraftCreator?:ReturnType<typeof createDbProductIntakeDraftCreator>;runAnalysis?:(input:ProductIntakeBriefInput)=>Promise<Awaited<ReturnType<typeof import('./productIntakeBriefService').generateProductIntakeBriefWithRun>>>} = {}) {
  const registry = staffOperationsFor(app);
  const store = (tx?: StaffOperationTransaction) => dependencies.productIntakeSessionStore ?? createDbProductIntakeSessionStore(tx ?? db);
  const review = (tx?: StaffOperationTransaction) => dependencies.productIntakeDraftReviewService ?? createDbProductIntakeDraftReviewService(tx ?? db);
  const draftReview = async (actor: StaffOperationActor, sessionId: string, tx?: StaffOperationTransaction) => {
    try { return await review(tx).getDraftReview(target(actor, sessionId)); }
    catch (error) {
      if (error instanceof ProductIntakeSessionError) throw new StaffOperationError(error.statusCode, error.message, error.errorCode);
      throw error;
    }
  };
  async function cleanup(actor:StaffOperationActor, filter:z.infer<typeof intakeCleanupFilter>, tx?:StaffOperationTransaction) {
    const database=tx ?? db;
    const sessions=await database.select({id:productIntakeSessions.id,status:productIntakeSessions.status,updatedAt:productIntakeSessions.updatedAt,productId:productIntakeSessions.createdProductId}).from(productIntakeSessions).where(and(eq(productIntakeSessions.organizationId,actor.organizationId),filter.mode==='selected' ? inArray(productIntakeSessions.id,filter.sessionIds) : filter.mode==='abandoned' ? eq(productIntakeSessions.status,'abandoned') : sql`${productIntakeSessions.aiBriefJson}->>'source' = 'rule_based_fallback'`)).orderBy(productIntakeSessions.id);
    const ids=sessions.map(s=>s.id);
    if (!ids.length || (filter.mode==='selected' && ids.length!==new Set(filter.sessionIds).size)) throw new StaffOperationError(404,'No matching session or a selected session is unavailable');
    const children=async(table:typeof productIntakeQuestions | typeof productIntakeAnswers | typeof productIntakeAiDiagnostics)=>database.select({id:table.id,sessionId:table.sessionId}).from(table).where(and(eq(table.organizationId,actor.organizationId),inArray(table.sessionId,ids))).orderBy(table.id);
    const [questions,answers,diagnostics]=await Promise.all([children(productIntakeQuestions),children(productIntakeAnswers),children(productIntakeAiDiagnostics)]);
    return {sessions,questions,answers,diagnostics};
  }
  registry.register(defineStaffProtected({...policy,id:'product_intake.cleanup',description:'Delete matching intake sessions, questions, answers, and diagnostics without deleting catalog products.',transports:[{method:'POST',path:`${basePath}/sessions/bulk-delete`},{method:'DELETE',path:`${basePath}/sessions/:id`}],version:'1',input:z.object({filter:intakeCleanupFilter}).strict(),effects:['Remove the listed intake records and preserve linked products and PBV2 versions'],preview:async(actor,{filter},tx)=>{const details=await cleanup(actor,filter,tx);return {revision:revision(details),summary:`Delete ${details.sessions.length} intake sessions`,details};},execute:async(actor,{filter},tx)=>{
    return store(tx).deleteSessions({organizationId:actor.organizationId,filters:filter.mode==='selected'?{sessionIds:filter.sessionIds}:filter.mode==='abandoned'?{status:'abandoned'}:{briefSource:'rule_based_fallback'}});
  }}));
  const detail = async (actor: StaffOperationActor, id: string, tx?: StaffOperationTransaction) => {
    const result = await store(tx).getSessionDetail(actor.organizationId, id);
    if (!result) throw new StaffOperationError(404, 'Product intake session not found');
    return result;
  };
  const source = z.object({request:boundedStaffDocument(productIntakeWizardAnalyzeRequestFields.strict()),useConfiguredAnalysis:z.boolean().default(false)}).strict();
  const analyze = async (actor: StaffOperationActor, input:z.infer<typeof source>, tx?: StaffOperationTransaction) => {
    const parsed=productIntakeWizardAnalyzeRequestSchema.safeParse(input.request);
    if (!parsed.success) throw new StaffInputValidationError(new z.ZodError(
      parsed.error.issues.map(issue => ({...issue,path:['request',...issue.path]})),
    ));
    const request=parsed.data;
    if(Buffer.byteLength(request.description ?? request.jsonText ?? JSON.stringify(request.analyzerRequest ?? request.sourceJson ?? ''),'utf8')>CATALOG_MIGRATION_LAB_MAX_SOURCE_BYTES) throw new StaffOperationError(413,'Source exceeds intake limit');
    const refs = await references(actor.organizationId, tx);
    const analyzer = request.sourceType==='text_description' ? null : analyzeCatalogMigrationSource(request.analyzerRequest ?? catalogMigrationLabAnalyzerRequestSchema.parse({adapter:'infoflo-json',fileName:request.fileName,jsonText:request.jsonText,sourceJson:request.sourceJson}), {materials:refs.materials});
    return {orgId:actor.organizationId, request, analyzer, templates:refs.templates ?? [], materials:refs.materials,createdByUserId:actor.userId};
  };
  registry.register(defineStaffProtected({...policy, id:'product_intake.start', version:'1', effects:['Create intake session and its review questions; no catalog product'],
    transports:[{method:'POST', path:`${basePath}/analyze`}], description:'Analyze text or pasted catalog JSON with native deterministic analysis. Uploaded sources and external AI analysis use the native wizard.',
    input:source,
    preview:async (actor, input, tx) => {
      const params=await analyze(actor,input,tx),brief=await generateProductIntakeBrief({...params,provider:null});
      return {revision:revision([brief,input]), summary:`Start intake for ${brief.productIdentity.likelyProductName.value}`, details:{brief, questions:generateProductIntakeQuestions(brief),source:{kind:input.request.sourceType,fingerprint:revision(input.request)},configuredAnalysis:input.useConfiguredAnalysis?'On GO the configured provider may receive the source and generate different questions; no product is created.':false}};
    }, execute:async (actor, input, tx) => {
      const params=await analyze(actor,input,tx);
      const run=input.useConfiguredAnalysis && dependencies.runAnalysis ? await dependencies.runAnalysis(params) : {brief:await generateProductIntakeBrief({...params,provider:null}),aiRun:null};
      const detail=await store(tx).createFromAnalysis({organizationId:actor.organizationId,userId:actor.userId,request:params.request,analyzer:params.analyzer,brief:run.brief});
      return {...detail,...run,analyzer:params.analyzer};
    },
  }));
  registry.register(defineStaffRead({...policy, id:'product_intake.list', description:'Find wizard sessions in the current organization.', transports:[{method:'GET',path:`${basePath}/sessions`}], input:productIntakeSessionListQuerySchema.strict(), read:(actor, filters) => store().listSessions(actor.organizationId, filters)}));
  registry.register(defineStaffRead({...policy, id:'product_intake.inspect', description:'Read the current brief, readiness, questions, configured choices and answers.', transports:[{method:'GET',path:`${basePath}/sessions/:id`}], input:session, read:(actor,{sessionId}) => detail(actor,sessionId)}));
  const intakeErrors = async <T>(work: () => Promise<T>) => {
    try { return await work(); }
    catch (error) {
      if (error instanceof ProductIntakeSessionError) throw new StaffOperationError(error.statusCode, error.message, error.errorCode);
      throw error;
    }
  };
  registry.register(defineStaffProtected({...policy, id:'product_intake.answer', description:'Answer native intake questions or propose partial structured corrections to product identity, material, workflow, options and selling rates.', transports:[{method:'PATCH',path:`${basePath}/sessions/:id/answers`}], version:'2',effects:['Update intake answers, corrected brief and readiness'],
    input:session.extend({form:boundedStaffDocument(productIntakeAnswersPatchRequestSchema.strict())}).strict(),
    choices: async actor => ({
      formulaTemplates: ['owner', 'admin'].includes(actor.organizationRole ?? '') ? await db.select({
        id: formulaTemplates.id, name: formulaTemplates.name, description: formulaTemplates.description,
      }).from(formulaTemplates).where(and(eq(formulaTemplates.organizationId, actor.organizationId), eq(formulaTemplates.isActive, true))).orderBy(formulaTemplates.name) : [],
    }),
    authorize:(actor,{form}) => {
      if (form.corrections?.requiresDesign !== undefined && actor.organizationRole !== 'admin' && actor.organizationRole !== 'owner') {
        throw new StaffOperationError(403,'Organization administrators can change the design requirement.');
      }
      if (form.corrections?.formulaTemplate !== undefined && actor.organizationRole !== 'admin' && actor.organizationRole !== 'owner') {
        throw new StaffOperationError(403,'Organization administrators can select formula templates.');
      }
    },
    preview:(actor,{sessionId,form:{answers,corrections}},tx) => intakeErrors(async () => {
      if (tx && !dependencies.productIntakeSessionStore) await tx.select({id:productIntakeSessions.id}).from(productIntakeSessions)
        .where(and(eq(productIntakeSessions.organizationId,actor.organizationId),eq(productIntakeSessions.id,sessionId))).for('update');
      const current = await detail(actor,sessionId,tx);
      if (['abandoned','draft_created'].includes(current.session.status)) throw new StaffOperationError(409,'This session is no longer taking answers');
      const {resolved,brief} = projectProductIntakeAnswerUpdate(current,answers,corrections);
      await validateProductIntakeCorrectionReferences(tx ?? db,actor.organizationId,brief);
      return {revision:revision(current), summary:'Update product intake configuration', details:{
        sessionId, answers:resolved.map(({question,answer}) => ({question:question.label, answer})),
        ...(corrections && {corrections}),
      }};
    }), execute:(actor,{sessionId,form:{answers,corrections}},tx) =>
      intakeErrors(() => store(tx).upsertAnswers({...target(actor,sessionId), answers, corrections})),
  }));
  registry.register(defineStaffProtected({...policy, id:'product_intake.create_draft',description:'Create the inactive product and its PBV2 DRAFT from the ready wizard session.',transports:[{method:'POST',path:`${basePath}/sessions/:id/create-draft`}], version:'1',effects:['Create inactive product','Create PBV2 draft','Link intake session and record audit'],input:session,
    preview:(actor,{sessionId},tx) => intakeErrors(async () => {
      // IDs and creation time are allocated by the writer, never by the model.
      const prepared = await prepareIntakeDraft(tx ?? db,target(actor,sessionId),'(new product)',new Date(0));
      const {id:_allocatedId,...product} = prepared.productValues;
      const {updatedAt:_allocatedTime,...meta} = prepared.treeJson.meta ?? {};
      return {revision:revision(prepared), summary:`Create inactive ${prepared.productName} and PBV2 draft`,details:{
        product, ...(prepared.requiresDesign !== undefined && {designConfiguration:{requiresDesign:prepared.requiresDesign}}),
        configuration:{...prepared.treeJson,meta}, quality:prepared.draftQuality,
      }};
    }), execute:(actor,{sessionId},tx) =>
      intakeErrors(() => (dependencies.productIntakeDraftCreator ?? createDbProductIntakeDraftCreator(tx)).createDraftFromSession(target(actor,sessionId))),
  }));
  registry.register(defineStaffRead({...policy, id:'product_intake.draft_review',description:'Inspect the draft product, PBV2 groups, option values, pricing and publish readiness.',transports:[{method:'GET',path:`${basePath}/sessions/:id/draft-review`}],input:session,
    read:(actor,{sessionId}) => draftReview(actor,sessionId),
  }));
  registry.register(defineStaffRead({...policy,id:'product_intake.draft_link',description:'Find the intake session linked to a product.',transports:[{method:'GET',path:`${basePath}/products/:productId/draft-link`}],input:z.object({productId:z.string().min(1)}).strict(),read:(actor,{productId})=>review().getDraftLinkForProduct({organizationId:actor.organizationId,productId})}));
  registry.register(defineStaffProtected({...policy,id:'product_intake.abandon',description:'Abandon an intake session.',transports:[{method:'POST',path:`${basePath}/sessions/:id/abandon`}],version:'1',input:session,effects:['Mark the selected intake session abandoned'],preview:async(actor,{sessionId},tx)=>{const before=await detail(actor,sessionId,tx);return {revision:revision(before),summary:'Abandon intake session',details:{sessionId,before:before.session.status,after:'abandoned'}};},execute:(actor,{sessionId},tx)=>store(tx).abandonSession(target(actor,sessionId))}));
  registry.register(defineStaffProtected({...policy, id:'product_intake.activate',description:'Activate an inactive intake product after its PBV2 tree was published.',transports:[{method:'POST',path:`${basePath}/sessions/:id/activate-product`}],input:session,version:'1',effects:['Activate the published intake product and record audit'],
    preview:async (actor,{sessionId},tx) => {
      const current = await draftReview(actor,sessionId,tx);
      const blocker = current.publishReadiness.findings.find(f => f.severity === 'ERROR');
      if (blocker || current.intake.status !== 'draft_created' || current.product.isActive || current.pbv2Tree.status !== 'ACTIVE' || !current.publishReadiness.activeTreeAssigned) throw new StaffOperationError(409,blocker?.message ?? 'An inactive product with a published tree is required');
      return {revision:revision(current),summary:`Activate ${current.product.name}`,details:{productId:current.product.id,activeTree:current.pbv2Tree.id,readiness:current.publishReadiness}};
    }, execute:(actor,{sessionId},tx) => review(tx).activateProduct(target(actor,sessionId)),
  }));
  registry.register(defineStaffProtected({...policy, id:'product_intake.draft_pricing',description:'Edit inactive draft PBV2 base pricing (integer cents).',transports:[{method:'PATCH',path:`${basePath}/sessions/:id/draft-pricing`}],input:session.extend({base:productIntakeDraftPricingPatchRequestSchema.shape.base.strict().refine(v => Object.keys(v).length > 0)}).strict(),version:'1',effects:['Update PBV2 draft base pricing and record audit'],
    preview:async (actor,{sessionId,base},tx) => {
      const current = await draftReview(actor,sessionId,tx);
      if (!current.publishReadiness.productInactive || !current.publishReadiness.pbv2TreeDraft) throw new StaffOperationError(409,'Inactive draft required');
      return {revision:revision(current),summary:`Edit draft pricing for ${current.product.name}`, details:{sessionId, before:current.pbv2Tree.basePricing, after:{...current.pbv2Tree.basePricing,...base}}};
    }, execute:(actor,{sessionId,base},tx) => review(tx).updateDraftPricing({...target(actor,sessionId),base}),
  }));
}
