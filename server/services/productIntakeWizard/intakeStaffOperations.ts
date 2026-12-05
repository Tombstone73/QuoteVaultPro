import { createHash } from 'node:crypto';
import type { Express } from 'express';
import { z } from 'zod';
import { productIntakeDraftPricingPatchRequestSchema, productIntakeSessionListQuerySchema, productIntakeWizardAnalyzeRequestSchema } from '@shared/productIntakeWizardSchemas';
import { db } from '../../db';
import { defineStaffProtected, defineStaffRead, staffOperationsFor, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { createDbProductIntakeDraftCreator, prepareIntakeDraft } from './productIntakeDraftService';
import { createDbProductIntakeDraftReviewService } from './productIntakeDraftReviewService';
import { createDbProductIntakeSessionStore, generateProductIntakeQuestions, resolveProductIntakeAnswersForPersistence } from './productIntakeSessionService';
import { generateProductIntakeBrief, type ProductIntakeBriefInput } from './productIntakeBriefService';

const basePath = '/api/admin/product-intake-wizard';
const policy = {available: (actor: StaffOperationActor) => ['owner', 'admin'].includes(actor.organizationRole ?? ''), authorize: () => { /* All targets are tenant-scoped by the wizard services. */ }};
const session = z.object({sessionId: z.string().min(1).max(160)}).strict();
const target = (actor: StaffOperationActor, sessionId: string) => ({organizationId: actor.organizationId, userId: actor.userId, sessionId});
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v)).digest('hex');
type References = Partial<Pick<ProductIntakeBriefInput, 'templates' | 'materials'>>;

export function registerIntakeStaffOperations(app: Express, references: (org: string, database?: Pick<typeof db,'select'>) => Promise<References>) {
  const registry = staffOperationsFor(app);
  const store = (tx?: StaffOperationTransaction) => createDbProductIntakeSessionStore(tx ?? db);
  const review = (tx?: StaffOperationTransaction) => createDbProductIntakeDraftReviewService(tx ?? db);
  const detail = async (actor: StaffOperationActor, id: string, tx?: StaffOperationTransaction) => {
    const result = await store(tx).getSessionDetail(actor.organizationId, id);
    if (!result) throw new StaffOperationError(404, 'Product intake session not found');
    return result;
  };
  const analyze = async (actor: StaffOperationActor, description: string, tx?: StaffOperationTransaction) => {
    const request = productIntakeWizardAnalyzeRequestSchema.parse({sourceType:'text_description', description});
    const refs = await references(actor.organizationId, tx);
    const brief = await generateProductIntakeBrief({orgId:actor.organizationId, request, analyzer:null, templates:refs.templates ?? [], materials:refs.materials, provider:null});
    return {organizationId:actor.organizationId, userId:actor.userId, request, analyzer:null, brief};
  };
  registry.register(defineStaffProtected({...policy, id:'product_intake.start', version:'1', effects:['Create intake session and its review questions; no catalog product'],
    transports:[{method:'POST', path:`${basePath}/analyze`}], description:'Start the text-description wizard using its deterministic analyzer and current catalog references.',
    input:z.object({description:z.string().trim().min(1).max(20000)}).strict(),
    preview:async (actor, {description}, tx) => {
      const {brief} = await analyze(actor, description, tx);
      return {revision:revision(brief), summary:`Start intake for ${brief.productIdentity.likelyProductName.value}`, details:{brief, questions:generateProductIntakeQuestions(brief)}};
    }, execute:async (actor, {description}, tx) => store(tx).createFromAnalysis(await analyze(actor, description, tx)),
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
