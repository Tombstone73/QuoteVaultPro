import {z} from 'zod';
import type {NativeHistoryCheck} from '@shared/assistantOperatorEvidence';
import type {StaffOperationActor, StaffOperationRegistry} from '../../operations';
import {fingerprint} from '../../operations/readEvidence';
import {nativeReviewAction, readNativeReview} from './execution/nativeOperationReview';
import type {AssistantMessageRecord} from './assistantService';

const id = z.string().min(1).max(120), hash = z.string().regex(/^[a-f0-9]{64}$/);
const checksSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('nativeRead'),operation:id,receipt:z.unknown()}).strict(),
  z.object({kind:z.literal('catalogEntries'),entries:z.array(z.object({id,digest:hash}).strict()).max(100),includesSchemas:z.literal(true).optional()}).strict(),
  z.object({kind:z.literal('catalog'),digest:hash}).strict(),
  z.object({kind:z.literal('blocked')}).strict(),
  z.object({kind:z.literal('review'),operation:id,proposalId:z.string().uuid()}).strict(),
  z.object({kind:z.literal('inspect'),operation:id,digest:hash,selectors:z.object({}).strict().optional()}).strict(),
]);
export const maxNativeChecks = 32;
export function captureInspectCheck(operation:string, spec:unknown): NativeHistoryCheck {
  try { return {kind:'inspect',operation,digest:fingerprint(spec)}; } catch {return {kind:'blocked'};}
}
export function captureCatalogCheck(catalog: {id:string}[], includesSchemas?: true): NativeHistoryCheck {
  try { return catalog.length > 100 ? {kind:'catalog',digest:fingerprint(catalog)} : {kind:'catalogEntries', includesSchemas, entries:catalog.map(op=>({id:op.id,digest:fingerprint(op)}))}; } catch { return {kind:'blocked'}; }
}

export type ReviewExecutionLookup = (key: {organizationId:string; userId:string; conversationId:string; turnId:string; proposalId:string}) => Promise<{
  action:string; commandVersion:string; status:string; expiresAt?:Date | string | null; sanitizedArguments:unknown;
} | null>;

export async function verifyNativeHistory(checks: NativeHistoryCheck[], message: AssistantMessageRecord, actor: StaffOperationActor, conversationId: string, staff?: StaffOperationRegistry, lookup?: ReviewExecutionLookup) {
  const parsed = z.array(checksSchema).max(maxNativeChecks).parse(checks);
  const nativeCards = (message.structuredCards ?? []).filter((c): c is {kind: string; plan: Record<string, unknown>} => typeof c === 'object' && c !== null && 'kind' in c && c.kind === 'action_proposal' && 'plan' in c &&
    typeof c.plan === 'object' && c.plan !== null && 'action' in c.plan && c.plan.action === nativeReviewAction);
  const reviewChecks = parsed.filter(c => c.kind === 'review');
  if (reviewChecks.length !== nativeCards.length || new Set(reviewChecks.map(c => c.proposalId)).size !== reviewChecks.length) throw new Error('Incomplete native review evidence');
  let solePlan: Awaited<ReturnType<ReviewExecutionLookup>> | undefined;
  // A minimal receipt contains no source or review details. Check it before
  // other disclosure, so a former source cannot invalidate the outcome itself.
  if (reviewChecks.length === 1 && staff && lookup && message.turnId) {
    const [check] = reviewChecks;
    const [card] = nativeCards;
    const review = readNativeReview(card.plan, {...actor, conversationId, turnId:message.turnId});
    if (review.proposalId !== check.proposalId || review.operation !== check.operation) throw new Error('Review changed');
    solePlan = await lookup({organizationId:actor.organizationId,userId:actor.userId,conversationId,turnId:message.turnId,proposalId:review.proposalId});
    if (solePlan && (solePlan.action !== nativeReviewAction || solePlan.commandVersion !== review.snapshot.version || fingerprint(solePlan.sanitizedArguments) !== fingerprint(review))) throw new Error('Execution review mismatch');
    if (solePlan?.status === 'succeeded') {
      const completion = await staff.authorizeMinimalCompletion(review.operation,actor,review.snapshot);
      if (completion) return completion;
    }
  }
  for (const check of parsed) {
    if (!staff || check.kind === 'blocked') throw new Error('History cannot be reauthorized');
    if (check.kind === 'nativeRead') await staff.verifyReadReceipt(check.operation,actor,check.receipt);
    else if (check.kind === 'catalogEntries') {
      const ids = check.entries.map(e => e.id);
      const page = check.includesSchemas ? (await staff.discoverPage(actor, {ids})).page : await staff.discover(actor, ids);
      const visible = new Map(page.map(op=>[op.id,fingerprint(op)]));
      if (!check.entries.every(e=>visible.get(e.id)===e.digest)) throw new Error('Historical capability no longer available');
    } else if (check.kind === 'catalog') {
      if (fingerprint(await staff.discover(actor)) !== check.digest) throw new Error('Visible catalog changed');
    } else if (check.kind === 'review') {
      const cards = nativeCards.filter(c => c.plan.proposalId === check.proposalId);
      if (cards.length !== 1 || !message.turnId) throw new Error('Missing saved review');
      const review = readNativeReview(cards[0].plan, {...actor, conversationId, turnId: message.turnId});
      if (review.proposalId !== check.proposalId || review.operation !== check.operation) throw new Error('Review changed');
      const plan = solePlan === undefined ? await lookup?.({organizationId:actor.organizationId, userId:actor.userId, conversationId, turnId:message.turnId, proposalId:review.proposalId}) : solePlan;
      if (plan && (plan.action !== nativeReviewAction || plan.commandVersion !== review.snapshot.version || fingerprint(plan.sanitizedArguments) !== fingerprint(review))) throw new Error('Execution review mismatch');
      if (plan?.status === 'succeeded' || plan?.status === 'partially_failed') {
        await staff.authorizeCompletedReview(review.operation, actor, review.snapshot);
      } else await staff.authorizeSavedReview(review.operation,actor,review.snapshot);
    } else if (fingerprint(await staff.inspect(check.operation,actor))!==check.digest) throw new Error('Historical operation changed');
  }
}
