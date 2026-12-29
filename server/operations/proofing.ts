import { and, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { proofDecisionSchema, proofQueueSliceSchema } from '@shared/proofing';
import { auditLogs, customers, organizations, fileRecords, lineItemProofVersions, orderAttachments, orderLineItems, orders, proofVersionLineItems } from '@shared/schema';
import { db } from '../db';
import { canonicalProofingOperations } from '../services/canonicalProofingOperations';
import { cancelProofVersion,resolveLineItemProofingTruth,createLineItemProofVersion, prepareManualProofFile, getProofVersionFile, listProofingQueue, resendProofVersion } from '../services/proofingService';
import { claimProofEmailDelivery, deliverQueuedStaffProof } from '../services/proofEmailDelivery';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { lockProofWorkflowLines, lockWorkflowLines } from '../services/workflowMutationLock';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationTransaction } from './index';

const staff = { available: () => true, authorize: () => {} };
const id = z.string().regex(/^[\w-]{1,200}$/);
type AuditActor = { organizationId: string; userId: string; name?: string | null; ipAddress?: string | null; userAgent?: string | null };
export async function auditProofDraft(tx: StaffOperationTransaction, actor: AuditActor, mode: 'generated' | 'uploaded' | 'existing_attachment', lineItemId: string,
  version: { id: string; versionNumber: number; proofFileId: string; status: string }) {
  await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, userName: actor.name,
    actionType: 'CREATE', entityType: 'line_item_proof_version', entityId: version.id, entityName: `Proof v${version.versionNumber}`,
    description: `Created ${mode === 'generated' ? 'generated' : 'uploaded'} proof draft v${version.versionNumber} for line item ${lineItemId}`,
    newValues: { lineItemId, mode, proofFileId: version.proofFileId, versionNumber: version.versionNumber, status: version.status }, ipAddress: actor.ipAddress, userAgent: actor.userAgent });
}

const draftInput = z.object({ lineItemId: id, attachmentId: id, internalNotes: z.string().max(10000).nullish(), customerMessage: z.string().max(10000).nullish() }).strict();
async function draftTarget(organizationId: string, input: z.infer<typeof draftInput>, tx?: StaffOperationTransaction) {
  const runner = tx ?? db;
  if (tx) await lockWorkflowLines(tx, organizationId, [input.lineItemId]);
  const q = runner.select({ lineItemId: orderLineItems.id, orderId: orders.id, fileName: orderAttachments.fileName, attachmentId: orderAttachments.id,
    fileRecordId: fileRecords.id, checksum: fileRecords.checksum, attachmentUpdatedAt: orderAttachments.updatedAt, lineUpdatedAt: orderLineItems.updatedAt }).from(orderLineItems)
    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, organizationId)))
    .innerJoin(orderAttachments, and(eq(orderAttachments.orderId, orders.id), eq(orderAttachments.orderLineItemId, orderLineItems.id), eq(orderAttachments.role, 'proof')))
    .innerJoin(fileRecords, and(eq(fileRecords.id, orderAttachments.fileRecordId), eq(fileRecords.organizationId, organizationId)))
    .where(and(eq(orderLineItems.id, input.lineItemId), eq(orderAttachments.id, input.attachmentId))).limit(1);
  const [row] = await (tx ? q.for('share') : q);
  if (!row) throw new StaffOperationError(404, 'No current proof upload for this line');
  return row;
}
export const firstProofDraft = defineStaffProtected({ ...staff, id: 'proofing.createUploadedDraft', version: '1', description: 'Create a first proof draft from an existing proof upload attached to this exact line. Does not send or approve.',
  transports: [{ method: 'POST', path: '/api/proofing/line-item/:lineItemId/versions' }], input: draftInput, effects: ['Create the first uploaded proof draft and record its timeline and audit entries'],
  async authorizeReceipt(actor, input, tx) { await draftTarget(actor.organizationId, input, tx); },
  async authorize(actor, input, tx) {
    await draftTarget(actor.organizationId, input, tx);
    const runner = tx ?? db;
    const [primary, member] = await Promise.all([
      runner.select({ id: lineItemProofVersions.id }).from(lineItemProofVersions).where(and(eq(lineItemProofVersions.organizationId, actor.organizationId), eq(lineItemProofVersions.lineItemId, input.lineItemId))).limit(1),
      runner.select({ id: proofVersionLineItems.proofVersionId }).from(proofVersionLineItems).where(and(eq(proofVersionLineItems.organizationId, actor.organizationId), eq(proofVersionLineItems.lineItemId, input.lineItemId))).limit(1),
    ]);
    if (primary.length || member.length) throw new StaffOperationError(409, 'This line already has proof history. Use the native revision workflow.');
  },
  async preview(actor, input, tx) {
    const target = await draftTarget(actor.organizationId, input, tx);
    return { summary: `Create first proof draft from ${target.fileName}`, revision: JSON.stringify(target), details: { ...target, internalNotes: input.internalNotes ?? null, customerMessage: input.customerMessage ?? null } };
  },
  async execute(actor, input, tx) {
    const proofFileId = await prepareManualProofFile(tx, { ...input, organizationId: actor.organizationId, actorUserId: actor.userId });
    const version = await createLineItemProofVersion(tx, { ...input, organizationId: actor.organizationId, createdByUserId: actor.userId, proofFileId, manualSourceAttachmentId: input.attachmentId, sourceAction: 'proof_file_uploaded' });
    await auditProofDraft(tx, { ...actor, name: actor.email }, 'uploaded', input.lineItemId, version);
    return { proofVersionId: version.id, status: version.status, authenticatedUrl: `/api/proofing/versions/${encodeURIComponent(version.id)}/file/content` };
  },
});
export const proofQueue = defineStaffRead({ ...staff, id: 'proofing.queue', mcpRead: true, description: 'Read the current staff proofing queue.',
  transports: [{ method: 'GET', path: '/api/proofing/queue' }], input: z.object({ slice: proofQueueSliceSchema.default('all') }).strict(),
  read: ({ organizationId }, { slice }) => listProofingQueue(db, { organizationId, slice }),
});
const revisionInput = draftInput.extend({ revisesProofVersionId: id });
async function revisionTarget(org: string, input: z.infer<typeof revisionInput>, tx?: StaffOperationTransaction) {
  if (tx) await lockProofWorkflowLines(tx, org, input.revisesProofVersionId);
  const original = await proofTarget(org, input.revisesProofVersionId, tx);
  const source = await draftTarget(org, input, tx);
  if (original.lineItemId !== input.lineItemId || original.orderId !== source.orderId) throw new StaffOperationError(404, 'Proof does not belong to this line');
  const runner = tx ?? db, v = lineItemProofVersions;
  const [latest] = await runner.select({ id: v.id }).from(v).where(and(eq(v.organizationId, org), eq(v.lineItemId, input.lineItemId))).orderBy(desc(v.versionNumber)).limit(1);
  if (latest?.id !== original.proofVersionId || ['cancelled', 'superseded'].includes(original.status)) throw new StaffOperationError(409, 'Select the latest active proof');
  const members = await runner.select({ lineItemId: proofVersionLineItems.lineItemId, updatedAt: orderLineItems.updatedAt }).from(proofVersionLineItems)
    .innerJoin(orderLineItems, and(eq(orderLineItems.id, proofVersionLineItems.lineItemId), eq(orderLineItems.orderId, source.orderId)))
    .where(and(eq(proofVersionLineItems.organizationId, org), eq(proofVersionLineItems.proofVersionId, original.proofVersionId))).orderBy(proofVersionLineItems.lineItemId);
  return { original, source, members };
}
export const reviseUploadedProof = defineStaffProtected({ ...staff, id: 'proofing.reviseUploadedDraft', version: '1', description: 'Revise the latest proof using a verified proof attachment already linked to its primary line. Does not send it.',
  transports: [{ method: 'POST', path: '/api/proofing/line-item/:lineItemId/versions' }], input: revisionInput,
  effects: ['Create a new draft revision of the reviewed package and preserve the historical file', 'Supersede obsolete drafts and record proof history and audit'],
  async authorizeReceipt(actor, input, tx) { await proofTarget(actor.organizationId, input.revisesProofVersionId, tx); },
  async preview(actor, input, tx) { const target = await revisionTarget(actor.organizationId, input, tx);
    return { summary: `Revise proof v${target.original.versionNumber} with ${target.source.fileName}`, details: { ...target, internalNotes: input.internalNotes ?? null, customerMessage: input.customerMessage ?? null }, revision: JSON.stringify(target) }; },
  async execute(actor, input, tx) { const { original } = await revisionTarget(actor.organizationId, input, tx);
    const proofFileId = await prepareManualProofFile(tx, { ...input, organizationId: actor.organizationId, actorUserId: actor.userId });
    const version = await createLineItemProofVersion(tx, { ...input, expectedUpdatedAt: original.updatedAt.toISOString(), organizationId: actor.organizationId, createdByUserId: actor.userId, proofFileId,
      manualSourceAttachmentId: input.attachmentId, sourceAction: 'proof_file_uploaded' });
    await auditProofDraft(tx, { ...actor, name: actor.email }, 'uploaded', input.lineItemId, version);
    return { proofVersionId: version.id, status: version.status };
  } });
export const proofFile = defineStaffRead({ ...staff, id: 'proofing.file', description: 'Find the authenticated content handle for a proof version.',
  transports: [{ method: 'GET', path: '/api/proofing/versions/:proofVersionId/file' },{method:'GET',path:'/api/proofing/versions/:proofVersionId/file/content',kind:'authenticated-binary'}], input: z.object({ proofVersionId: id }).strict(),
  async read({ organizationId }, { proofVersionId }) {
    const { id, fileName, mimeType, available, authenticatedUrl } = await getProofVersionFile(db, { organizationId, proofVersionId });
    return { id, fileName, mimeType, available, authenticatedUrl };
  },
});

export const responseBody = z.object({ decision: proofDecisionSchema, responseNotes: z.string().nullish(), responderName: z.string().nullish(), responderEmail: z.string().nullish(), responderSource: z.string().nullish() });
const cancelInput=z.object({proofVersionId:id,reason:z.string().nullish()}).strict();
export async function cancelStaffProof(tx:StaffOperationTransaction,a:AuditActor,i:z.infer<typeof cancelInput>){
  await lockProofWorkflowLines(tx,a.organizationId,i.proofVersionId);
  const prior=await proofTarget(a.organizationId,i.proofVersionId,tx);
  const {proofVersion,lineItem,workflowTransition}=await cancelProofVersion(tx,{...i,organizationId:a.organizationId,actorUserId:a.userId});
  await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.name,actionType:'UPDATE',entityType:'line_item_proof_version',entityId:proofVersion.id,entityName:`Proof v${proofVersion.versionNumber}`,description:`Cancelled proof version ${proofVersion.versionNumber}`,oldValues:{status:prior.status},newValues:{status:proofVersion.status,orderId:lineItem.orderId,lineItemId:lineItem.lineItemId,reason:i.reason??null,workflowState:workflowTransition?.toState??lineItem.workflowState},ipAddress:a.ipAddress,userAgent:a.userAgent});
  return {proofId:lineItem.lineItemId,versionId:proofVersion.id,status:proofVersion.status,proofing:await resolveLineItemProofingTruth(tx,{organizationId:a.organizationId,lineItemId:lineItem.lineItemId})};
}
export const cancelReview=defineStaffProtected({...staff,id:'proofing.cancelVersion',version:'1',description:'Cancel a draft or withdraw an outstanding customer review for its package.',transports:[{method:'POST',path:'/api/proofing/versions/:proofVersionId/cancel'}],input:cancelInput,effects:['Cancel the selected version and record the cancellation in each affected line history.'],
  authorize:async(a,i,tx)=>{await proofTarget(a.organizationId,i.proofVersionId,tx);},async preview(a,i,tx){if(tx)await lockProofWorkflowLines(tx,a.organizationId,i.proofVersionId);const proof=await proofTarget(a.organizationId,i.proofVersionId,tx);
    if(!['draft','awaiting_response'].includes(proof.status))throw new StaffOperationError(409,'Only draft and outstanding proof versions can be cancelled');
    const truth=await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId:proof.lineItemId});const version=truth.proofVersionHistory.find(v=>v.id===i.proofVersionId);
    const ids=version?.packageLineItems?.map(m=>m.lineItemId)??[];
    const lines=await Promise.all((ids.length?ids:[proof.lineItemId]).map(async lineItemId=>{const t=await resolveLineItemProofingTruth(tx??db,{organizationId:a.organizationId,lineItemId});return {lineItemId,workflow:t.workflowState,approval:t.approvedProofVersionId,requiresApproval:t.requiresProofApproval,updatedAt:t.earlyReleaseReview?.expectedUpdatedAt};}));
    const effect=proof.status==='draft'?'Cancel this unsent draft without changing line workflow.':'Withdraw this sent review, clear package approvals and return its lines to the native proof-pending workflow.';
    const details={...proof,lines,reason:i.reason??null,effect};return {summary:effect,details,revision:JSON.stringify(details)};
  },async execute(a,i,tx){const r=await cancelStaffProof(tx,{...a,name:a.email},i);return {proofVersionId:r.versionId,status:r.status};}});
type Response = z.infer<typeof responseBody> & { proofVersionId: string };
export async function applyStaffProofResponse(tx: StaffOperationTransaction, actor: { organizationId: string; userId: string; name?: string | null; ipAddress?: string | null; userAgent?: string | null }, input: Response) {
  const result = await canonicalProofingOperations.recordResponse(tx, { ...input, organizationId: actor.organizationId, actorUserId: actor.userId });
  const { approval, workflowTransition } = result;
  await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, userName: actor.name,
    actionType: 'CREATE', entityType: 'line_item_proof_approval', entityId: approval.id, entityName: `Proof response ${approval.id}`,
    description: `Recorded ${approval.decision} response for proof version ${approval.proofVersionId}`,
    newValues: { lineItemId: approval.lineItemId, proofVersionId: approval.proofVersionId, decision: approval.decision, workflowState: workflowTransition.toState },
    ipAddress: actor.ipAddress, userAgent: actor.userAgent });
  return result;
}

async function proofTarget(organizationId: string, proofVersionId: string, tx?: StaffOperationTransaction) {
  const runner = tx ?? db;
  const v = lineItemProofVersions;
  const query = runner.select({ orderId: v.orderId, lineItemId: v.lineItemId, proofVersionId: v.id, status: v.status, versionNumber: v.versionNumber, customerVersionNumber: v.customerVersionNumber,
    updatedAt: v.updatedAt, attachmentId: orderAttachments.id, fileRecordId: orderAttachments.fileRecordId, fileName: orderAttachments.fileName,
    attachmentUpdatedAt: orderAttachments.updatedAt, orderUpdatedAt: orders.updatedAt }).from(v)
    .innerJoin(orders, and(eq(orders.id, v.orderId), eq(orders.organizationId, organizationId)))
    .innerJoin(orderAttachments, and(eq(orderAttachments.id, v.proofFileId), eq(orderAttachments.orderId, v.orderId)))
    .where(and(eq(v.organizationId, organizationId), eq(v.id, proofVersionId))).limit(1);
  const [target] = await (tx ? query.for('share') : query);
  if (!target) throw new StaffOperationError(404, 'Proof version not found');
  return target;
}

export const proofResponse = defineStaffProtected({ ...staff, id: 'proofing.recordResponse', version: '1', description: 'Record an internal staff decision on an awaiting proof and transition its package lines.',
  transports: [{ method: 'POST', path: '/api/proofing/versions/:proofVersionId/respond' }],
  input: responseBody.pick({ decision: true, responseNotes: true }).extend({ proofVersionId: id }).strict(),
  effects: ['Record the authenticated staff response and audit entry', 'Update the proof status and workflow of its package lines'],
  async authorizeReceipt(actor, input, tx) { await proofTarget(actor.organizationId, input.proofVersionId, tx); },
  async preview(actor, input, tx) {
    if (tx) await lockProofWorkflowLines(tx, actor.organizationId, input.proofVersionId);
    const target = await proofTarget(actor.organizationId, input.proofVersionId, tx);
    if (target.status !== 'awaiting_response') throw new StaffOperationError(409, 'Proof is not awaiting a response');
    const members = await (tx ?? db).select({ lineItemId: proofVersionLineItems.lineItemId }).from(proofVersionLineItems)
      .where(and(eq(proofVersionLineItems.organizationId, actor.organizationId), eq(proofVersionLineItems.proofVersionId, input.proofVersionId))).orderBy(proofVersionLineItems.lineItemId);
    const lines = await Promise.all((members.length ? members : [{ lineItemId: target.lineItemId }]).map(async ({ lineItemId }) => {
      const [line] = await (tx ?? db).select({ lineItemId: orderLineItems.id, workflowState: orderLineItems.workflowState, updatedAt: orderLineItems.updatedAt }).from(orderLineItems)
        .where(and(eq(orderLineItems.orderId, target.orderId), eq(orderLineItems.id, lineItemId))).limit(1);
      if (!line) throw new StaffOperationError(409, 'Proof package has changed');
      return line;
    }));
    const details = { ...target, lines, decision: input.decision, responseNotes: input.responseNotes ?? null };
    return { summary: `Record ${input.decision} for proof v${target.versionNumber} (${lines.length} lines)`, revision: JSON.stringify(details), details };
  },
  async execute(actor, input, tx) {
    const { approval } = await applyStaffProofResponse(tx, { ...actor, name: actor.email }, { ...input, responderSource: 'internal' });
    return { proofVersionId: approval.proofVersionId, approvalId: approval.id, decision: approval.decision };
  },
});

export function proofDeliveryOperation(resend: boolean) {
  const input = z.object({ proofVersionId: id }).strict();
  async function review(org: string, versionId: string, tx?: StaffOperationTransaction) {
    const r = tx ?? db;
    if (tx) await lockProofWorkflowLines(tx, org, versionId);
    const proof = await proofTarget(org, versionId, tx);
    if (proof.status !== (resend ? 'awaiting_response' : 'draft')) throw new StaffOperationError(409, 'Proof is not in the required review state');
    const [row] = await r.select({ customerId: customers.id, email: customers.email, previousRecipient: lineItemProofVersions.sentToEmail, customerMessage: lineItemProofVersions.customerMessage,
      disclaimer: sql<string | null>`${organizations.settings}->'preferences'->'proofing'->>'defaultProofDisclaimerText'` }).from(lineItemProofVersions)
      .innerJoin(orders, and(eq(orders.id, lineItemProofVersions.orderId), eq(orders.organizationId, org)))
      .innerJoin(customers, and(eq(customers.id, orders.customerId), eq(customers.organizationId, org))).innerJoin(organizations, eq(organizations.id, org))
      .where(and(eq(lineItemProofVersions.organizationId, org), eq(lineItemProofVersions.id, versionId))).limit(1);
    const recipient = z.string().trim().email().safeParse(resend ? row?.previousRecipient : row?.email);
    if (!row || !recipient.success) throw new StaffOperationError(409, 'No single verified proof destination is available; use the native recipient composer');
    const members = await r.select({ lineItemId: proofVersionLineItems.lineItemId }).from(proofVersionLineItems).where(and(eq(proofVersionLineItems.organizationId, org), eq(proofVersionLineItems.proofVersionId, versionId))).orderBy(proofVersionLineItems.lineItemId);
    return { proof, customerId: row.customerId, recipient: recipient.data, customerMessage: row.customerMessage, disclaimer: row.disclaimer?.trim() || null, members };
  }
  return defineStaffProtected({ ...staff, id: resend ? 'proofing.resendNotification' : 'proofing.sendForReview', version: '1',
    description: resend ? 'Resend the exact awaiting proof to its saved recipient.' : 'Send the draft proof for review to the current order customer email.',
    transports: [{ method: 'POST', path: `/api/proofing/versions/:proofVersionId/${resend ? 'resend' : 'send'}` }], input,
    effects: [resend ? 'Refresh customer proof access for this revision' : 'Transition the package lines to proof review', 'Queue one customer email containing a private approval link; delivery is not approval'],
    async authorizeReceipt(actor, i, tx) { await proofTarget(actor.organizationId, i.proofVersionId, tx); },
    async preview(actor, i, tx) { const details = await review(actor.organizationId, i.proofVersionId, tx);
      return { summary: resend
      ? `Resend proof v${details.proof.customerVersionNumber ?? details.proof.versionNumber} to ${details.recipient}`
      : `Send proof to ${details.recipient}`, details, revision: JSON.stringify(details) }; },
    async execute(actor, i, tx) {
      const details = await review(actor.organizationId, i.proofVersionId, tx);
      const origin = z.string().url().safeParse(process.env.APP_PUBLIC_WEB_ORIGIN || process.env.APP_URL);
      if (!origin.success || new URL(origin.data).protocol !== 'https:') throw new StaffOperationError(409, 'Configure the public HTTPS proof origin before sending');
      const args = { organizationId: actor.organizationId, proofVersionId: i.proofVersionId, actorUserId: actor.userId, sentToEmail: details.recipient,
        customerMessage: details.customerMessage, customerVisibleDisclaimer: details.disclaimer };
      const attemptId = await claimProofEmailDelivery(tx, args);
      const result = resend ? await resendProofVersion(tx, args) : await canonicalProofingOperations.sendVersion(tx, args);
      await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, userName: actor.email, actionType: 'UPDATE',
        entityType: 'line_item_proof_version', entityId: i.proofVersionId, description: `${resend ? 'Resent' : 'Sent'} proof version ${result.proofVersion.customerVersionNumber ?? result.proofVersion.versionNumber} for review`,
        newValues: { status: result.proofVersion.status, sentToEmail: details.recipient }, ipAddress: actor.ipAddress, userAgent: actor.userAgent });
      const job = { dispatch: 'queued', customerId: details.customerId, proofFileId: details.proof.attachmentId, recipient: details.recipient, origin: new URL(origin.data).origin };
      await tx.update(auditLogs).set({ newValues: sql`${auditLogs.newValues} || ${JSON.stringify(job)}::jsonb` }).where(and(eq(auditLogs.id, attemptId), eq(auditLogs.organizationId, actor.organizationId)));
      afterOperationalCommit(async () => { await deliverQueuedStaffProof(attemptId).catch(() => console.warn('[ProofEmail] Check delivery status.')); });
      return { proofVersionId: i.proofVersionId, delivery: 'queued' };
    } });
}
