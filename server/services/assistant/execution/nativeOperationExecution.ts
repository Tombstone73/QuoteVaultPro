import { purchaseOrderCompletion } from '../../purchasing/purchaseOrderCompletion';
import { createHash } from 'node:crypto';
import { isStaffLinkDelivery } from '../../../operations/staffLinkDelivery';
import {hasOwnerInvite} from '../../../operations/ownerInviteDelivery';
import { isBrowserDelivery, type BrowserSession } from '../../../operations/nativeBrowserDelivery';
import { isPartialBatch, staffBatchSummary } from '../../../operations/staffBatchReceipt';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, gt, sql } from 'drizzle-orm';
import { aiConfirmations, aiExecutionPlans, aiMessages, aiMessageAttachments, organizationAiSettings } from '@shared/schema';
import { hasCurrentStaffMembership } from '../../../operations/currentStaffMembership';
import { assistantMaterialReceiptSchema, type AssistantContextEnvelope } from '@shared/assistantContracts';
import { db } from '../../../db';
import type { StaffOperationActor, StaffOperationRegistry } from '../../../operations';
import { DrizzleAssistantExecutionRepository } from '../../../storage/assistantExecution.repo';
import { ExecutionPlanningService } from './executionPlanningService';
import { nativeReviewAction, normalizeNativeSnapshot, readNativeReview, type NativeReview } from './nativeOperationReview';
import { ExecutionPlanError, type ExecutionCommandDefinition } from './types';
import { withOperationalEventScope } from '../../operationalDependencyEvents';

export async function runNativeReview(registry: StaffOperationRegistry, actor: StaffOperationActor, conversationId: string, turnId: string,
  review: NativeReview, context: AssistantContextEnvelope, confirmation?: {planId: string; token: string; expectedVersion: number; humanChallenge?: string; browserSession?: BrowserSession}) {
  const stale = () => new ExecutionPlanError('PLAN_STALE', 'The operation or its reviewed state changed. Request a fresh proposal.');
  const transaction = () => db.transaction(async tx => {
    // Serialize confirmation with staff revisions of this conversation's review.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${conversationId}))`);
    const owner = {...actor, conversationId, turnId};
    const scope = {...actor, environment: process.env.NODE_ENV ?? 'development'};
    if (!actor.permissions.includes('assistant.internal_staff') || !await hasCurrentStaffMembership(actor, tx)) {
      throw new ExecutionPlanError('PERMISSION_CHANGED', 'Your staff authority changed.');
    }
    const [enabled] = await tx.select({master: organizationAiSettings.isEnabled, assistant: organizationAiSettings.assistantEnabled}).from(organizationAiSettings)
      .where(eq(organizationAiSettings.orgId, actor.organizationId)).for('share');
    if (!enabled?.master || !enabled.assistant) throw new ExecutionPlanError('ASSISTANT_DISABLED', 'The assistant is disabled.');
    const messages = await tx.select({id:aiMessages.id, sequence:aiMessages.sequence, evidence:aiMessages.operatorEvidence, role: aiMessages.role, cards: aiMessages.structuredCards}).from(aiMessages).where(and(
      eq(aiMessages.orgId, actor.organizationId), eq(aiMessages.actorUserId, actor.userId), eq(aiMessages.conversationId, conversationId), eq(aiMessages.turnId, turnId))).for('share');
    const replies = messages.filter(m => m.role === 'assistant');
    const cards = replies.flatMap(m => m.cards.filter(c => c.kind === 'action_proposal' || c.kind === 'action_plan'));
    if (replies.length !== 1 || messages.filter(m => m.role === 'user').length !== 1 || cards.length !== 1 || cards[0].kind !== 'action_proposal' ||
      !isDeepStrictEqual(readNativeReview(cards[0].plan, owner), review)) throw stale();
    const [existingPlan]=await tx.select({status:aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
      eq(aiExecutionPlans.id,review.proposalId),eq(aiExecutionPlans.orgId,actor.organizationId),eq(aiExecutionPlans.userId,actor.userId),
      eq(aiExecutionPlans.conversationId,conversationId))).limit(1);
    const completed=['succeeded','partially_failed'].includes(existingPlan?.status??'');
    if (review.supersedesProposalId) {
      const [parent]=await tx.select({status:aiExecutionPlans.status}).from(aiExecutionPlans).where(and(
        eq(aiExecutionPlans.id,review.supersedesProposalId),eq(aiExecutionPlans.orgId,actor.organizationId),eq(aiExecutionPlans.userId,actor.userId),
        eq(aiExecutionPlans.conversationId,conversationId))).limit(1);
      if (['succeeded','partially_failed'].includes(parent?.status??'')) throw stale();
    }
    const [replacement] = await tx.select({id:aiMessages.id}).from(aiMessages).where(and(
      eq(aiMessages.orgId,actor.organizationId),eq(aiMessages.actorUserId,actor.userId),eq(aiMessages.conversationId,conversationId),
      eq(aiMessages.role,'assistant'),gt(aiMessages.sequence,replies[0].sequence),
      sql`${aiMessages.structuredCards} @> ${JSON.stringify([{plan:{supersedesProposalId:review.proposalId}}])}::jsonb`)).limit(1);
    if (replacement && !completed) throw stale();

    const bound = await tx.select({id:aiMessageAttachments.id}).from(aiMessageAttachments).where(and(eq(aiMessageAttachments.orgId,actor.organizationId),eq(aiMessageAttachments.uploadedByUserId,actor.userId),eq(aiMessageAttachments.conversationId,conversationId),eq(aiMessageAttachments.messageId,messages.find(m=>m.role==='user')!.id)));
    const sourceActor={...actor,sourceContext:{conversationId,activeAttachmentIds:bound.length?bound.map(r=>r.id):replies[0].evidence?.attachmentIds??[]}};
    const current = async () => {
      const actual = await registry.preview(review.operation, sourceActor, review.snapshot.input, tx);
      if (!isDeepStrictEqual(normalizeNativeSnapshot(actual), review.snapshot)) throw stale();
    };
    const presentation = {title: review.operation, summary: review.snapshot.preview.summary,
      nativeReview: {operation: review.operation, input: review.snapshot.input, details: review.snapshot.preview.details, revision: review.snapshot.revision, ...(review.snapshot.humanChallenge && {humanChallenge:review.snapshot.humanChallenge})}, sideEffects: review.snapshot.effects, affectedRecords: []};
    // Persist only explicitly projected receipt fields, never a raw writer response.
    // Only the fresh invocation can hand a private delivery handle to HTTP.
    let deliveryHandle: unknown;
    const command: ExecutionCommandDefinition = {
      name: nativeReviewAction, version: review.snapshot.version, requiredPermissions: ['assistant.internal_staff'], riskLevel: 'high',
      testOnly: false, confirmationTtlMs: 10 * 60_000, maxAffectedRecords: 0,
      buildPreview: async () => ({arguments: review, preview: presentation}),
      revalidate: async () => { await current(); return {valid: true}; },
      execute: async () => {
        const writerResult = await registry.execute(review.operation, {...sourceActor, confirmedReview: confirmation && {
          planId: confirmation.planId, operation: review.operation, version: review.snapshot.version, revision: review.snapshot.revision, browserSession:confirmation.browserSession,
        }}, review.snapshot.input, tx, {humanChallenge:confirmation?.humanChallenge});
        if (isStaffLinkDelivery(writerResult) || isBrowserDelivery(writerResult) || hasOwnerInvite(writerResult)) deliveryHandle = writerResult;
        const purchaseOrder = purchaseOrderCompletion(review.operation, writerResult, review.snapshot.preview.details.lines);
        const material = review.operation === 'materials.create' && writerResult && typeof writerResult === 'object'
          && 'data' in writerResult && 'created' in writerResult && writerResult.data && typeof writerResult.data === 'object'
          ? assistantMaterialReceiptSchema.safeParse({ ...writerResult.data, created: writerResult.created }).data
          : undefined;
        const productConfigurationChanged = review.operation === 'products.edit_live_configuration' ||
          (review.operation === 'products.edit_draft_configuration' && Array.isArray(review.snapshot.preview.details.pricingChecks));
        const summary = purchaseOrder ? `${purchaseOrder.action} ${purchaseOrder.number}` :
          material ? `${material.created ? 'Created material' : 'Returned existing material'} ${material.name}.` :
          productConfigurationChanged ? (review.operation === 'products.edit_live_configuration' ? 'Published' : 'Draft saved') :
          staffBatchSummary(writerResult)??`Completed ${review.operation}.`;
        const partial = isPartialBatch(writerResult);
        return {status: partial ? 'partially_failed' : 'succeeded', summary,
          ...(purchaseOrder && {details:{purchaseOrder}}), ...(material && {details:{material}}),
          ...(productConfigurationChanged && {details:{productConfigurationChanged}}),
          steps: [{commandName: review.operation, commandVersion: review.snapshot.version, status: partial ? 'failed' : 'succeeded', summary}]};
      },
    };
    const repo = new DrizzleAssistantExecutionRepository(tx);
    const service = new ExecutionPlanningService(repo, {get: name => name === nativeReviewAction ? command : undefined, list: () => [command]}, {allowProductionExecution: true, savedNativeCommand: command});
    let plan = await repo.get(scope, review.proposalId);
    if (plan && (plan.commandName !== nativeReviewAction || plan.commandVersion !== review.snapshot.version || plan.turnId !== turnId ||
      plan.conversationId !== conversationId || !isDeepStrictEqual(plan.sanitizedArguments, review) || !isDeepStrictEqual(plan.preview, presentation))) throw stale();
    if (confirmation) {
      if (!plan || confirmation.planId !== plan.id) throw stale();
      // A native proposal is immutable. v1 is the initial preview and v2 the only issued review.
      const terminalReceipt = plan.status === 'succeeded' || plan.status === 'partially_failed';
      if (confirmation.expectedVersion !== 2 || (!terminalReceipt && confirmation.expectedVersion !== plan.version)) throw stale();
      if (terminalReceipt) {
        // A receipt may describe a row no longer present. Verify the consumed token, context, and current operation access before replay.
        await registry.authorizeReceipt(review.operation, actor, review.snapshot, tx);
        const [used] = await tx.select({id: aiConfirmations.id}).from(aiConfirmations).where(and(eq(aiConfirmations.planId, plan.id),
          eq(aiConfirmations.orgId, actor.organizationId), eq(aiConfirmations.userId, actor.userId), eq(aiConfirmations.status, 'used'),
          eq(aiConfirmations.tokenHash, createHash('sha256').update(confirmation.token).digest('hex'))));
        if (!used || plan.contextHash !== createHash('sha256').update(JSON.stringify(context)).digest('hex')) throw stale();
      }
      const executed = await service.confirmAndExecute(scope, {planId:confirmation.planId, expectedVersion:confirmation.expectedVersion,token:confirmation.token,context});
      return {kind: 'executed' as const, ...executed, deliveryHandle: executed.plan.status === 'succeeded' || (executed.plan.status === 'partially_failed' && hasOwnerInvite(deliveryHandle)) ? deliveryHandle : undefined};
    }
    await current();
    plan ??= await service.createPlan(scope, {conversationId, turnId, nativeReviewPlanId: review.proposalId, context, arguments: review, commandName: nativeReviewAction});
    if (!['preview_ready', 'awaiting_confirmation'].includes(plan.status) || plan.contextHash !== createHash('sha256').update(JSON.stringify(context)).digest('hex')) throw stale();
    return {kind: 'prepared' as const, ...await service.issueConfirmation(scope, plan.id, plan.version)};
  }, {isolationLevel: 'serializable'});
  try {
    return confirmation ? await withOperationalEventScope(transaction, {origin: 'staff'}) : await transaction();
  } catch (error) {
    // Drizzle wraps PG errors in cause. Never auto-retry a possibly committed writer.
    const pg = (error as {cause?: {code?: string; constraint?: string}})?.cause ?? error as {code?: string; constraint?: string};
    if (pg?.code === '40001' || pg?.code === '40P01' || (!confirmation && pg?.code === '23505' && pg.constraint === 'ai_execution_plans_pkey')) {
      throw new ExecutionPlanError('NATIVE_REVIEW_CONFLICT', 'This review was updated concurrently. Retry using the same review.');
    }
    throw error;
  }
}
