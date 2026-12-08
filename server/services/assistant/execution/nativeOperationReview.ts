import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nativeHumanChallengeSchema } from '@shared/nativeHumanChallenge';
import type { AssistantStructuredCard } from '@shared/assistantContracts';
import { ExecutionPlanError } from './types';

export const nativeReviewAction = 'native.reviewed_operation';
const snapshot = z.object({
  humanChallenge: nativeHumanChallengeSchema.optional(),
  version: z.string().min(1).max(64), revision: z.string().min(1).max(2048), input: z.record(z.unknown()),
  effects: z.array(z.string().min(1).max(1000)).min(1).max(25), preview: z.object({summary: z.string().min(1).max(2000), details: z.record(z.unknown())}).strict(),
}).strict();
const draft = z.object({ action: z.literal(nativeReviewAction), proposalId: z.string().uuid(), supersedesProposalId: z.string().uuid().optional(), operation: z.string().min(1).max(120), snapshot }).strict();
const saved = draft.extend({ proposalFingerprint: z.string().regex(/^[a-f0-9]{64}$/) });
export type NativeReview = z.infer<typeof saved>;
type Binding = { organizationId: string; userId: string; conversationId: string; turnId: string };

// JSONB reorders object keys. Arrays (including reviewed effect order) remain significant.
function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_k, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex');
}
export function makeNativeOperationCard(operation: string, prepared: unknown, supersedesProposalId?: string): AssistantStructuredCard {
  const plan = draft.parse({action: nativeReviewAction, proposalId: randomUUID(), ...(supersedesProposalId && {supersedesProposalId}), operation, snapshot: normalizeNativeSnapshot(prepared)});
  if (Buffer.byteLength(JSON.stringify(plan)) > 64_000) throw new Error('Operation exceeds the review size limit.');
  return {kind: 'action_proposal', title: operation, summary: plan.snapshot.preview.summary, sourceLinks: [], plan};
}
export function normalizeNativeSnapshot(prepared: unknown) {
  // Compare what the reviewer can see and JSONB can persist, not driver object prototypes (e.g. Date).
  return snapshot.parse(JSON.parse(JSON.stringify(prepared, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Non-finite native review value');
    return value;
  })));
}
export function bindNativeReviewCards(cards: AssistantStructuredCard[], owner: Binding): AssistantStructuredCard[] {
  return cards.map(card => {
    if (card.kind !== 'action_proposal' || card.plan?.action !== nativeReviewAction) return card;
    const plan = draft.parse(card.plan);
    return {...card, plan: {...plan, proposalFingerprint: digest([owner.organizationId, owner.userId, owner.conversationId, owner.turnId, plan])}};
  });
}
export function readNativeReview(raw: unknown, owner: Binding): NativeReview {
  const parsed = saved.safeParse(raw);
  if (parsed.success) {
    const {proposalFingerprint, ...plan} = parsed.data;
    if (proposalFingerprint === digest([owner.organizationId, owner.userId, owner.conversationId, owner.turnId, plan])) return parsed.data;
  }
  throw new ExecutionPlanError('PLAN_STALE', 'The saved native review cannot be verified. Request a fresh proposal.');
}
