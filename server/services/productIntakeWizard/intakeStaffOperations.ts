import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import { productIntakeDraftPricingPatchRequestSchema, productIntakeSessionListQuerySchema, productIntakeWizardAnalyzeRequestSchema } from '@shared/productIntakeWizardSchemas';
import { db } from '../../db';
import { boundedStaffDocument } from '../../operations/boundedStaffDocument';
import { analyzeCatalogMigrationSource } from '../catalogMigrationLab/analyzer';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { productIntakeSessions, productIntakeQuestions, productIntakeAnswers, productIntakeAiDiagnostics } from '@shared/schema';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { createDbProductIntakeDraftCreator, prepareIntakeDraft } from './productIntakeDraftService';
import { createDbProductIntakeDraftReviewService } from './productIntakeDraftReviewService';
import { createDbProductIntakeSessionStore, generateProductIntakeQuestions, resolveProductIntakeAnswersForPersistence } from './productIntakeSessionService';
import { generateProductIntakeBrief, type ProductIntakeBriefInput } from './productIntakeBriefService';

const basePath = '/api/admin/product-intake-wizard';
const policy = {available: (actor: StaffOperationActor) => ['owner', 'admin'].includes(actor.organizationRole ?? ''), authorize: () => { /* All targets are tenant-scoped by the wizard services. */ }};
const session = z.object({sessionId: z.string().min(1).max(160)}).strict();
export const intakeCleanupFilter = z.discriminatedUnion('mode',[
  z.object({mode:z.literal('selected'),sessionIds:z.array(z.string().min(1)).min(1).max(200)}).strict(),
  z.object({mode:z.literal('abandoned')}).strict(),z.object({mode:z.literal('analyzer_fallback')}).strict(),
]);
const target = (actor: StaffOperationActor, sessionId: string) => ({organizationId: actor.organizationId, userId: actor.userId, sessionId});
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v)).digest('hex');
type References = Partial<Pick<ProductIntakeBriefInput, 'templates' | 'materials'>>;

export function registerIntakeStaffOperations(app: Express, references: (org: string, database?: Pick<typeof db,'select'>) => Promise<References>) {
  const registry = staffOperationsFor(app);
  const store = (tx?: StaffOperationTransaction) => createDbProductIntakeSessionStore(tx ?? db);
  const review = (tx?: StaffOperationTransaction) => createDbProductIntakeDraftReviewService(tx ?? db);
  async function cleanup(actor:StaffOperationActor, filter:z.infer<typeof intakeCleanupFilter>, tx?:StaffOperationTransaction) {
    const database=tx ?? db;
    const sessions=await database.select({id:productIntakeSessions.id,status:productIntakeSessions.status,updatedAt:productIntakeSessions.updatedAt,productId:productIntakeSessions.createdProductId}).from(productIntakeSessions).where(and(eq(productIntakeSessions.organizationId,actor.organizationId),filter.mode==='selected' ? inArray(productIntakeSessions.id,filter.sessionIds) : filter.mode==='abandoned' ? eq(productIntakeSessions.status,'abandoned') : sql`${productIntakeSessions.aiBriefJson}->>'source' = 'rule_based_fallback'`)).orderBy(productIntakeSessions.id);
    const ids=sessions.map(s=>s.id);
    if (!ids.length || (filter.mode==='selected' && ids.length!==new Set(filter.sessionIds).size)) throw new StaffOperationError(404,'No matching session or a selected session is unavailable');
    const children=async(table:typeof productIntakeQuestions | typeof productIntakeAnswers | typeof productIntakeAiDiagnostics)=>database.select({id:table.id,sessionId:table.sessionId}).from(table).where(and(eq(table.organizationId,actor.organizationId),inArray(table.sessionId,ids))).orderBy(table.id);
    const [questions,answers,diagnostics]=await Promise.all([children(productIntakeQuestions),children(productIntakeAnswers),children(productIntakeAiDiagnostics)]);
    return {sessions,questions,answers,diagnostics};
  }
  registry.register(defineStaffProtected({...policy,id:'product_intake.cleanup',description:'Delete matching intake sessions, questions, answers, and diagnostics without deleting catalog products.',transports:[{method:'POST',path:`${basePath}/sessions/bulk-delete`}],version:'1',input:z.object({filter:intakeCleanupFilter}).strict(),effects:['Remove the listed intake records and preserve linked products and PBV2 versions'],preview:async(actor,{filter},tx)=>{const details=await cleanup(actor,filter,tx);return {revision:revision(details),summary:`Delete ${details.sessions.length} intake sessions`,details};},execute:async(actor,{filter},tx)=>{
    const details=await cleanup(actor,filter,tx);
    const result=await store(tx).deleteSessions({organizationId:actor.organizationId,filters:{sessionIds:details.sessions.map(s=>s.id)}});
    if ((Object.keys(result) as Array<keyof typeof result>).some(k=>result[k]!==details[k].length)) throw new StaffOperationError(409,'Cleanup did not match reviewed effects');
    return result;
  }}));
  const detail = async (actor: StaffOperationActor, id: string, tx?: StaffOperationTransaction) => {
    const result = await store(tx).getSessionDetail(actor.organizationId, id);
    if (!result) throw new StaffOperationError(404, 'Product intake session not found');
    return result;
  };
  const source = z.object({description:z.string().trim().min(1).max(20000).optional(),sourceJson:boundedStaffDocument(z.record(z.unknown())).optional()}).strict().refine(v=>(v.description !== undefined) !== (v.sourceJson !== undefined),'Provide either text or pasted catalog JSON');
  const analyze = async (actor: StaffOperationActor, input:z.infer<typeof source>, tx?: StaffOperationTransaction) => {
    const request = productIntakeWizardAnalyzeRequestSchema.parse(input.sourceJson ? {sourceType:'pasted_json',sourceJson:input.sourceJson} : {sourceType:'text_description',description:input.description});
    const refs = await references(actor.organizationId, tx);
    const analyzer = input.sourceJson ? analyzeCatalogMigrationSource({adapter:'infoflo-json',sourceJson:input.sourceJson}, {materials:refs.materials}) : null;
    const brief = await generateProductIntakeBrief({orgId:actor.organizationId, request, analyzer, templates:refs.templates ?? [], materials:refs.materials, provider:null});
    return {organizationId:actor.organizationId, userId:actor.userId, request, analyzer, brief};
  };
  registry.register(defineStaffProtected({...policy, id:'product_intake.start', version:'1', effects:['Create intake session and its review questions; no catalog product'],
    transports:[{method:'POST', path:`${basePath}/analyze`}], description:'Analyze text or pasted catalog JSON with native deterministic analysis. Uploaded sources and external AI analysis use the native wizard.',
    input:source,
    preview:async (actor, input, tx) => {
      const {brief,analyzer} = await analyze(actor, input, tx);
      return {revision:revision([brief,input]), summary:`Start intake for ${brief.productIdentity.likelyProductName.value}`, details:{brief, questions:generateProductIntakeQuestions(brief),source:analyzer ? {kind:'pasted_json', fingerprint:revision(input.sourceJson), counts:analyzer.counts} : {kind:'text_description'}}};
    }, execute:async (actor, input, tx) => store(tx).createFromAnalysis(await analyze(actor, input, tx)),
  }));
  registry.register(defineStaffRead({...policy, id:'product_intake.list', description:'Find wizard sessions in the current organization.', transports:[{method:'GET',path:`${basePath}/sessions`}], input:productIntakeSessionListQuerySchema.strict(), read:(actor, filters) => store().listSessions(actor.organizationId, filters)}));
  registry.register(defineStaffRead({...policy, id:'product_intake.inspect', description:'Read the current brief, readiness, questions, configured choices and answers.', transports:[{method:'GET',path:`${basePath}/sessions/:id`}], input:session, read:(actor,{sessionId}) => detail(actor,sessionId)}));
  registry.register(defineStaffProtected({...policy, id:'product_intake.answer', description:'Answer current wizard questions using their native keys and choices.', transports:[{method:'PATCH',path:`${basePath}/sessions/:id/answers`}], version:'1',effects:['Update intake answers, corrected brief, questions and readiness'],
    input:session.extend({answers:z.array(z.object({questionKey:z.string().min(1), answer:z.union([z.string(), z.boolean(), z.number(), z.array(z.string())])}).strict()).min(1).max(100)}).strict(),
    preview:async (actor,{sessionId,answers},tx) => {
      const current = await detail(actor,sessionId,tx);
      if (['abandoned','draft_created'].includes(current.session.status)) throw new StaffOperationError(409,'This session is no longer taking answers');
      const resolved = resolveProductIntakeAnswersForPersistence({questions:current.questions, answers});
      return {revision:revision(current), summary:'Update product intake answers', details:{sessionId, answers:resolved.map(({question,answer}) => ({question:question.label, answer}))}};
    }, execute:(actor,{sessionId,answers},tx) => store(tx).upsertAnswers({...target(actor,sessionId), answers}),
  }));
  registry.register(defineStaffProtected({...policy, id:'product_intake.create_draft',description:'Create the inactive product and its PBV2 DRAFT from the ready wizard session.',transports:[{method:'POST',path:`${basePath}/sessions/:id/create-draft`}], version:'1',effects:['Create inactive product','Create PBV2 draft','Link intake session and record audit'],input:session,
    preview:async (actor,{sessionId},tx) => {
      // IDs and creation time are allocated by the writer, never by the model.
      const prepared = await prepareIntakeDraft(tx ?? db,target(actor,sessionId),'(new product)',new Date(0));
      const {id:_allocatedId,...product} = prepared.productValues;
      const {updatedAt:_allocatedTime,...meta} = prepared.treeJson.meta ?? {};
      return {revision:revision(prepared), summary:`Create inactive ${prepared.productName} and PBV2 draft`,details:{product, configuration:{...prepared.treeJson,meta}, quality:prepared.draftQuality}};
    }, execute:(actor,{sessionId},tx) => createDbProductIntakeDraftCreator(tx).createDraftFromSession(target(actor,sessionId)),
  }));
  registry.register(defineStaffRead({...policy, id:'product_intake.draft_review',description:'Inspect the draft product, PBV2 groups, option values, pricing and publish readiness.',transports:[{method:'GET',path:`${basePath}/sessions/:id/draft-review`}],input:session,read:(actor,{sessionId}) => review().getDraftReview(target(actor,sessionId))}));
  registry.register(defineStaffProtected({...policy, id:'product_intake.activate',description:'Activate an inactive intake product after its PBV2 tree was published.',transports:[{method:'POST',path:`${basePath}/sessions/:id/activate-product`}],input:session,version:'1',effects:['Activate the published intake product and record audit'],
    preview:async (actor,{sessionId},tx) => {
      const current = await review(tx).getDraftReview(target(actor,sessionId));
      const blocker = current.publishReadiness.findings.find(f => f.severity === 'ERROR');
      if (blocker || current.intake.status !== 'draft_created' || current.product.isActive || current.pbv2Tree.status !== 'ACTIVE' || !current.publishReadiness.activeTreeAssigned) throw new StaffOperationError(409,blocker?.message ?? 'An inactive product with a published tree is required');
      return {revision:revision(current),summary:`Activate ${current.product.name}`,details:{productId:current.product.id,activeTree:current.pbv2Tree.id,readiness:current.publishReadiness}};
    }, execute:(actor,{sessionId},tx) => review(tx).activateProduct(target(actor,sessionId)),
  }));
  registry.register(defineStaffProtected({...policy, id:'product_intake.draft_pricing',description:'Edit inactive draft PBV2 base pricing (integer cents).',transports:[{method:'PATCH',path:`${basePath}/sessions/:id/draft-pricing`}],input:session.extend({base:productIntakeDraftPricingPatchRequestSchema.shape.base.strict().refine(v => Object.keys(v).length > 0)}).strict(),version:'1',effects:['Update PBV2 draft base pricing and record audit'],
    preview:async (actor,{sessionId,base},tx) => {
      const current = await review(tx).getDraftReview(target(actor,sessionId));
      if (!current.publishReadiness.productInactive || !current.publishReadiness.pbv2TreeDraft) throw new StaffOperationError(409,'Inactive draft required');
      return {revision:revision(current),summary:`Edit draft pricing for ${current.product.name}`, details:{sessionId, before:current.pbv2Tree.basePricing, after:{...current.pbv2Tree.basePricing,...base}}};
    }, execute:(actor,{sessionId,base},tx) => review(tx).updateDraftPricing({...target(actor,sessionId),base}),
  }));
}
