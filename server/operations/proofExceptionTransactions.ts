import { z } from 'zod';
import { auditLogs } from '@shared/schema';
import type { StaffOperationTransaction } from './index';
import { releaseProofToProductionEarly, markLineItemProofNotRequired, recordManualProofApprovalOverride, recordManualProofApprovalOverrides, resolveLineItemProofingTruth } from '../services/proofingService';
type ProofActor = { organizationId: string; userId: string; name?: string | null; email?: string | null; ipAddress?: string | null; userAgent?: string | null };

export const manualApprovalBody = z.object({
        proofVersionId: z.string().min(1).optional().nullable(),
        overrideReason: z.string().trim().min(1, "Override reason is required"),
        internalNote: z.string().optional().nullable(),
      });
export async function manualApprovalTx(tx: StaffOperationTransaction, actor: ProofActor, input: z.infer<typeof manualApprovalBody> & { lineItemId: string }) {
  const { organizationId, userId } = actor;
  const { lineItemId } = input;

  const overrideResult = await recordManualProofApprovalOverride(tx, {
    organizationId,
    lineItemId,
    proofVersionId: input.proofVersionId ?? null,
    actorUserId: userId,
    actorName: actor.name ?? null,
    actorEmail: actor.email ?? null,
    overrideReason: input.overrideReason,
    internalNote: input.internalNote ?? null,
  });

  await tx.insert(auditLogs).values({
    organizationId,
    userId,
    userName: actor.email || actor.name || null,
    actionType: "CREATE",
    entityType: "line_item_proof_manual_approval_override",
    entityId: overrideResult.manualApprovalOverride.id,
    entityName: `Manual proof override ${overrideResult.manualApprovalOverride.id}`,
    description: `Manual approval override recorded for proof version ${overrideResult.manualApprovalOverride.proofVersionId}`,
    newValues: {
      source: "manual_override",
      lineItemId,
      proofVersionId: overrideResult.manualApprovalOverride.proofVersionId,
      overrideReason: overrideResult.manualApprovalOverride.overrideReason,
      internalNote: overrideResult.manualApprovalOverride.internalNote,
      workflowState: overrideResult.workflowTransition.toState,
    },
    ipAddress: actor.ipAddress || null,
    userAgent: actor.userAgent || null,
  } as any);

  const proofing = await resolveLineItemProofingTruth(tx, {
    organizationId,
    lineItemId,
  });

  return {
    ...overrideResult,
    proofing,
  };
}

export const bulkManualApprovalBody = z.object({
        lineItemIds: z.array(z.string().trim().min(1, "Each selected proof item must have a valid id")).min(1, "Select at least one proof item to override").max(100),
        overrideReason: z.string().trim().min(1, "Override reason is required"),
        internalNote: z.string().optional().nullable(),
      }).superRefine((value, ctx) => {
        if (new Set(value.lineItemIds).size !== value.lineItemIds.length) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lineItemIds"], message: "Selected proof items must not contain duplicates" });
        }
      });
export async function bulkManualApprovalTx(tx: StaffOperationTransaction, actor: ProofActor, input: z.infer<typeof bulkManualApprovalBody>) {
  const { organizationId, userId } = actor;

  const overrides = await recordManualProofApprovalOverrides(tx, {
    organizationId,
    lineItemIds: input.lineItemIds,
    actorUserId: userId,
    actorName: actor.name ?? null,
    actorEmail: actor.email ?? null,
    overrideReason: input.overrideReason,
    internalNote: input.internalNote ?? null,
  });

  const items = [];
  for (let index = 0; index < overrides.length; index += 1) {
    const lineItemId = input.lineItemIds[index]!;
    const overrideResult = overrides[index]!;
    await tx.insert(auditLogs).values({
      organizationId,
      userId,
      userName: actor.email || actor.name || null,
      actionType: "CREATE",
      entityType: "line_item_proof_manual_approval_override",
      entityId: overrideResult.manualApprovalOverride.id,
      entityName: `Manual proof override ${overrideResult.manualApprovalOverride.id}`,
      description: `Manual approval override recorded for proof version ${overrideResult.manualApprovalOverride.proofVersionId}`,
      newValues: {
        source: "manual_override",
        lineItemId,
        proofVersionId: overrideResult.manualApprovalOverride.proofVersionId,
        overrideReason: overrideResult.manualApprovalOverride.overrideReason,
        internalNote: overrideResult.manualApprovalOverride.internalNote,
        workflowState: overrideResult.workflowTransition.toState,
      },
      ipAddress: actor.ipAddress || null,
      userAgent: actor.userAgent || null,
    } as any);

    items.push({
      lineItemId,
      ...overrideResult,
      proofing: await resolveLineItemProofingTruth(tx, { organizationId, lineItemId }),
    });
  }
  return { items };
}

export const markNotRequiredBody = z.object({
        reason: z.string().min(1, "Reason is required").max(1000),
        internalNote: z.string().max(2000).optional().nullable(),
      });
export async function markNotRequiredTx(tx: StaffOperationTransaction, actor: ProofActor, input: z.infer<typeof markNotRequiredBody> & { lineItemId: string }) {
  const { organizationId, userId } = actor;
  const { lineItemId } = input;

  const markResult = await markLineItemProofNotRequired(tx, {
    organizationId,
    lineItemId: lineItemId,
    actorUserId: userId,
    reason: input.reason,
    internalNote: input.internalNote ?? null,
  });
  const proofing = await resolveLineItemProofingTruth(tx, {
    organizationId,
    lineItemId: lineItemId,
  });
  return { ...markResult, proofing };
}

export const earlyReleaseBody = z.object({ reason: z.string().trim().min(1).max(2000), confirmed: z.literal(true), operationId: z.string().uuid(),
        proofVersionId: z.string().min(1), artworkFingerprint: z.string().length(64), expectedUpdatedAt: z.string().datetime({ offset: true }), expectedOwnerJobId: z.string().min(1),
      }).strict();
export async function earlyReleaseTx(tx: StaffOperationTransaction, actor: ProofActor, input: z.infer<typeof earlyReleaseBody> & { lineItemId: string }) {
  const { organizationId, userId } = actor;
  const { lineItemId } = input;
  const actorUserId = userId;

  const release = await releaseProofToProductionEarly(tx, { ...input, organizationId, actorUserId, lineItemId });
  return { ...release, proofing: await resolveLineItemProofingTruth(tx, { organizationId, lineItemId }) };
}
