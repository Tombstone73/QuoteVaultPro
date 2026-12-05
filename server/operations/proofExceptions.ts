import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { db } from '../db';
import { resolveLineItemProofingTruth } from '../services/proofingService';
import { lockWorkflowLines } from '../services/workflowMutationLock';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { manualApprovalBody, manualApprovalTx, bulkManualApprovalBody, bulkManualApprovalTx, markNotRequiredBody, markNotRequiredTx, earlyReleaseBody, earlyReleaseTx } from './proofExceptionTransactions';

const lineItemId = z.string().min(1);
const protectedProof = { version: '1', available: (a: StaffOperationActor) => a.organizationRole === 'admin' || a.organizationRole === 'owner' };
async function reviewLines(actor: StaffOperationActor, ids: string[], tx?: StaffOperationTransaction) {
  if (tx) await lockWorkflowLines(tx, actor.organizationId, ids);
  return Promise.all(ids.map(async id => {
    const t = await resolveLineItemProofingTruth(tx ?? db, { organizationId: actor.organizationId, lineItemId: id });
    return { orderId: t.orderId, lineItemId: id, workflowState: t.workflowState, requiresProofApproval: t.requiresProofApproval,
      approvedProofVersionId: t.approvedProofVersionId, blockedPendingProofApproval: t.blockedPendingProofApproval,
      earlyRelease: t.proofGate?.earlyRelease?.id ?? null, review: t.earlyReleaseReview ?? null,
      versions: t.proofVersionHistory.map(v => ({ id: v.id, proofFileId: v.proofFileId, status: v.status, updatedAt: v.updatedAt, packageLineItems: v.packageLineItems ?? [] })) };
  }));
}
const linesFor = (i: {lineItemId: string} | {lineItemIds: string[]}) => 'lineItemId' in i ? [i.lineItemId] : i.lineItemIds;
async function authorize(actor: StaffOperationActor, input: Parameters<typeof linesFor>[0], tx?: StaffOperationTransaction) {
  await reviewLines(actor, linesFor(input), tx);
}
async function manualPreview(actor: StaffOperationActor, input: {lineItemIds: string[]; overrideReason: string} | {lineItemId: string; proofVersionId?: string | null; overrideReason: string}, tx?: StaffOperationTransaction) {
  const lines = await reviewLines(actor, linesFor(input), tx);
  if (lines.some(l => l.approvedProofVersionId || !l.versions.length || ('proofVersionId' in input && input.proofVersionId && !l.versions.some(v => v.id === input.proofVersionId)))) throw new StaffOperationError(409, 'Review the current unapproved proof before overriding.');
  const details = { ...input, lines };
  return { summary: `Manually approve ${lines.length} selected proof item(s)`, details, revision: JSON.stringify(details) };
}
const manualEffects = ['Record manual approval, advance the native workflow and create an audit entry for each selected item.'];
export const manualApproval = defineStaffProtected({ ...protectedProof, id: 'proofing.manualApprovalOverride', description: 'Approve a line proof by staff override, not customer approval.',
  transports: [{ method: 'POST', path: '/api/proofing/line-item/:lineItemId/manual-approval-override' }], input: manualApprovalBody.extend({ lineItemId }).strict(), effects: manualEffects,
  authorize, preview: manualPreview, execute: async (a,i,tx) => { const r = await manualApprovalTx(tx,a,i); return { overrideId: r.manualApprovalOverride.id, lineItemId: i.lineItemId, proofVersionId: r.manualApprovalOverride.proofVersionId }; } });
export const bulkManualApproval = defineStaffProtected({ ...protectedProof, id: 'proofing.bulkManualApprovalOverride', description: 'Approve selected line proofs together by manual override.',
  transports: [{ method: 'POST', path: '/api/proofing/line-items/manual-approval-override' }], input: bulkManualApprovalBody.innerType().strict().refine(i => new Set(i.lineItemIds).size === i.lineItemIds.length, 'Duplicate proof selections'), effects: manualEffects,
  authorize, preview: manualPreview, execute: async (a,i,tx) => { const r = await bulkManualApprovalTx(tx,a,i); return r.items.map(item => ({ lineItemId: item.lineItemId, overrideId: item.manualApprovalOverride.id, proofVersionId: item.manualApprovalOverride.proofVersionId })); } });
export const markNotRequired = defineStaffProtected({ ...protectedProof, id: 'proofing.markNotRequired', description: 'Remove the proof requirement without recording approval.',
  transports: [{ method: 'POST', path: '/api/proofing/line-item/:lineItemId/mark-proof-not-required' }], input: markNotRequiredBody.extend({ lineItemId }).strict(), authorize,
  effects: ['Cancel actionable proofs, remove the approval requirement, reconcile workflow and record the reason.'],
  async preview(a,i,tx) { const [line] = await reviewLines(a,[i.lineItemId],tx); if (!line.requiresProofApproval && !line.blockedPendingProofApproval && line.workflowState !== 'awaiting_proof_approval') throw new StaffOperationError(409,'Proof approval is not blocking this item');
    const details = { ...i, line }; return { summary: 'Remove the proof requirement for this line', details, revision: JSON.stringify(details) }; },
  async execute(a,i,tx) { const r = await markNotRequiredTx(tx,a,i); return {lineItemId: i.lineItemId, workflowState: r.workflowTransition.toState}; } });
const releaseInput = earlyReleaseBody.pick({reason:true}).extend({lineItemId}).strict();
async function releaseReview(a: StaffOperationActor, i: z.infer<typeof releaseInput>, tx?: StaffOperationTransaction) {
  const [line] = await reviewLines(a,[i.lineItemId],tx), r = line.review;
  if (!line.requiresProofApproval || line.approvedProofVersionId || line.earlyRelease || !r?.expectedOwnerJobId || r.revision?.status !== 'awaiting_response') throw new StaffOperationError(409,'No current proof eligible for early release');
  return { ...i, proofVersionId:r.revision.proofVersionId, artworkFingerprint:r.revision.artworkFingerprint, expectedUpdatedAt:r.expectedUpdatedAt, expectedOwnerJobId:r.expectedOwnerJobId, orderId:line.orderId };
}
export const earlyRelease = defineStaffProtected({ ...protectedProof, id: 'proofing.earlyRelease', description: 'Authorize production of the current revision while customer approval is pending.',
  transports: [{ method: 'POST', path: '/api/proofing/line-item/:lineItemId/early-production-release' }], input:releaseInput, authorize,
  effects:['Allow production before approval for this artwork revision; customer approval remains pending.'],
  async preview(a,i,tx) { const details = await releaseReview(a,i,tx); return { summary:'Release to production without customer approval', details, revision:JSON.stringify(details) }; },
  async execute(a,i,tx) { const reviewed = await releaseReview(a,i,tx); const r = await earlyReleaseTx(tx,a,{ ...reviewed, operationId:randomUUID(), confirmed:true }); return { authorizationId:r.authorization?.id, lineItemId:i.lineItemId, proofVersionId:reviewed.proofVersionId }; } });
