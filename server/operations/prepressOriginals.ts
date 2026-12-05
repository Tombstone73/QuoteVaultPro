import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, fileRecords, lineItemFiles, orderLineItems, orders, prepressSessions, storagePlacements } from '@shared/schema';
import { db } from '../db';
import { getFileUploadNamingPolicy, linkPrepressOriginal, queueLineItemFilePreviewRepair, supersedePrepressFile } from '../prepressFileService';
import { readCurrentDocumentOriginal } from '../services/purchasing/currentDocumentOriginal';
import { readArtworkFileForOrganization } from '../services/artwork/ArtworkFileAccessService';
import { assertArtworkHeaderNotExecutable } from '../services/artworkUploadValidation';
import { storageApplicationService } from '../services/storage/StorageApplicationService';
import { lockWorkflowLines } from '../services/workflowMutationLock';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

const id = z.string().regex(/^[\w-]{1,200}$/);
const sourceId = z.string().uuid();
const upload = z.object({ sourceId, lineItemId: id, role: z.enum(['original', 'final', 'reference']), sessionId: id.optional(), tag: z.string().trim().max(80).optional() }).strict();
const replace = z.object({ sourceId, fileId: id }).strict();
type Input = z.infer<typeof upload> | z.infer<typeof replace>;
const stageType = 'prepress_original_stage';
const unavailable = () => new StaffOperationError(409, 'Original expired, changed or unavailable for this line');
async function line(org: string, lineId: string, tx?: StaffOperationTransaction) {
  if (tx) await lockWorkflowLines(tx, org, [lineId]);
  const [row] = await (tx ?? db).select({ orderId: orders.id, lineItemId: orderLineItems.id, updatedAt: orderLineItems.updatedAt, quantity: orderLineItems.quantity }).from(orderLineItems)
    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, org))).where(eq(orderLineItems.id, lineId)).limit(1);
  if (!row) throw new StaffOperationError(404, 'Line item not found');
  return row;
}
const slot = (actor: StaffOperationActor, lineId: string) => `prepress-source:${actor.organizationId}:${actor.userId}:${lineId}`;

// Bytes enter through authenticated native transport only. Staging never changes the line or a production-file relationship.
export async function stagePrepressOriginal(actor: StaffOperationActor, lineId: string, bytes: Buffer, filename: string, mimeType: string) {
  if (!bytes.length || bytes.length > 250 * 1024 * 1024 || !/^[^/\\:\x00-\x1f]{1,255}$/.test(filename) || !/^[\w.+-]+\/[\w.+-]+$/.test(mimeType)) throw new StaffOperationError(400, 'Invalid prepress original');
  const target = await line(actor.organizationId, lineId);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const stored = await storageApplicationService.finalizeUpload({ organizationId: actor.organizationId, createdByUserId: actor.userId,
    resource: { organizationId: actor.organizationId, resourceType: 'order', resourceId: target.orderId, lineItemId: lineId }, source: { kind: 'buffer', buffer: bytes, originalFilename: filename, mimeType },
    persistLink: async (tx, { fileRecord }) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${slot(actor, lineId)}))`);
      // Rotate the slot, even when old and new originals have equal timestamps or contents.
      await tx.update(auditLogs).set({ newValues: sql`${auditLogs.newValues} || '{"current":false}'::jsonb` }).where(and(eq(auditLogs.organizationId, actor.organizationId), eq(auditLogs.userId, actor.userId), eq(auditLogs.entityId, lineId), eq(auditLogs.entityType, stageType), sql`${auditLogs.newValues}->>'current' = 'true'`));
      const [receipt] = await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, entityType: stageType, entityId: lineId, actionType: 'CREATE', description: 'Staged a prepress original',
        newValues: { current: true, fileRecordId: fileRecord.id, digest, expiresAt: new Date(Date.now() + 3600_000).toISOString() } }).returning({ sourceId: auditLogs.id });
      return receipt as { sourceId: string };
    } });
  return { sourceId: stored.linkedRecord.sourceId, filename, sizeBytes: bytes.length };
}

async function original(actor: StaffOperationActor, sourceId: string, lineId: string, tx?: StaffOperationTransaction) {
  const org = actor.organizationId, r = tx ?? db;
  let fileRecordId: string, digest: string;
  if (actor.sourceContext?.activeAttachmentIds.length) {
    const source = await readCurrentDocumentOriginal(actor, sourceId, tx);
    if (!('fileRecordId' in source) || typeof source.fileRecordId !== 'string') throw unavailable();
    assertArtworkHeaderNotExecutable(source.fileName, source.mimeType, source.bytes);
    fileRecordId = source.fileRecordId; digest = source.sha256;
  } else {
    if (tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${slot(actor, lineId)}))`);
    const [stage] = await r.select({ data: auditLogs.newValues }).from(auditLogs).where(and(eq(auditLogs.organizationId, org), eq(auditLogs.userId, actor.userId), eq(auditLogs.entityId, lineId), eq(auditLogs.entityType, stageType), eq(auditLogs.id, sourceId), sql`${auditLogs.newValues}->>'current' = 'true' AND (${auditLogs.newValues}->>'expiresAt')::timestamptz > now()`)).limit(1);
    const parsed = z.object({ fileRecordId: id, digest: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(stage?.data);
    if (!parsed.success) throw unavailable();
    fileRecordId = parsed.data.fileRecordId; digest = parsed.data.digest;
    const bytes = await readArtworkFileForOrganization({ organizationId: org, fileRecordId, variant: 'original' });
    if (!bytes || createHash('sha256').update(bytes.buffer).digest('hex') !== digest) throw unavailable();
  }
  const query = r.select({ fileRecordId: fileRecords.id, name: fileRecords.originalFilename, mimeType: fileRecords.mimeType, sizeBytes: fileRecords.sizeBytes,
    placementId: storagePlacements.id, bucket: storagePlacements.bucket, key: storagePlacements.objectKey, path: storagePlacements.localPathRef }).from(fileRecords)
    .innerJoin(storagePlacements, and(eq(fileRecords.id, storagePlacements.fileRecordId), eq(storagePlacements.placementRole, 'canonical'), eq(storagePlacements.placementState, 'active')))
    .where(and(eq(fileRecords.organizationId, org), eq(fileRecords.id, fileRecordId))).limit(2);
  const rows = await (tx ? query.for('share') : query);
  if (rows.length !== 1 || !(rows[0].key || rows[0].path)) throw unavailable();
  return { ...rows[0], digest };
}
async function target(actor: StaffOperationActor, i: Input, tx?: StaffOperationTransaction) {
  const r = tx ?? db, org = actor.organizationId;
  const [old] = 'fileId' in i ? await r.select().from(lineItemFiles).where(and(eq(lineItemFiles.organizationId, org), eq(lineItemFiles.id, i.fileId))).limit(1) : [];
  if ('fileId' in i && (!old || old.status !== 'active')) throw new StaffOperationError(409, 'Select an active prepress file');
  const context = await line(org, 'lineItemId' in i ? i.lineItemId : old!.lineItemId, tx);
  if (old && old.orderId !== context.orderId) throw unavailable();
  const sessionId = 'lineItemId' in i ? i.sessionId : old?.prepressSessionId;
  if (sessionId) {
    const [s] = await r.select({ id: prepressSessions.id }).from(prepressSessions).where(and(eq(prepressSessions.organizationId, org), eq(prepressSessions.id, sessionId), eq(prepressSessions.lineItemId, context.lineItemId), eq(prepressSessions.orderId, context.orderId))).limit(1);
    if (!s) throw new StaffOperationError(404, 'Prepress session not found for this line');
  }
  const role = 'role' in i ? i.role : old!.role, tag = 'lineItemId' in i ? i.tag : old?.tag;
  if ('role' in i && role === 'final' && (!tag || tag === 'none') && (await getFileUploadNamingPolicy(org)).prepressFileLabelMode === 'required') throw new StaffOperationError(400, 'Final artwork requires a file label');
  const source = await original(actor, i.sourceId, context.lineItemId, tx).catch(() => { throw unavailable(); });
  return { old, context, role, sessionId, tag: tag === 'none' ? null : tag, source };
}
export function prepressOriginalOperation(replacement: boolean) {
  return defineStaffProtected({ id: replacement ? 'prepress.replaceFile' : 'prepress.uploadFile', version: '1', description: `${replacement ? 'Replace an active file with' : 'Attach'} an authenticated current original to a prepress line.`,
    transports: [{ method: 'POST', path: replacement ? '/api/prepress/files/:fileId/replace' : '/api/prepress/files/upload' }], input: replacement ? replace : upload,
    available: () => true, authorize: () => {}, effects: [replacement ? 'Link the reviewed original and supersede the prior file relationship' : 'Create the native file and artwork relationship', 'Run final-file preview generation after commit'],
    async authorizeReceipt(actor, _i, tx, details) { if (typeof details.lineItemId !== 'string') throw unavailable(); await line(actor.organizationId, details.lineItemId, tx); },
    async preview(actor, input, tx) { const { context, old, source, role, tag, sessionId } = await target(actor, input, tx);
      const details = { ...context, sourceId: input.sourceId, sha256: source.digest, fileRecordId: source.fileRecordId, placementId: source.placementId, fileName: source.name, sizeBytes: source.sizeBytes,
        role, tag: tag ?? null, sessionId: sessionId ?? null, replacing: old ? { fileId: old.id, fileRecordId: old.fileRecordId, name: old.originalFilename, quantity: old.productionQuantity, group: old.productionGroupId, side: old.sourceArtworkSide } : null };
      return { summary: `${old ? 'Replace ' + old.originalFilename + ' with' : 'Attach'} ${source.name} as ${role}`, details, revision: JSON.stringify(details) }; },
    async execute(actor, input, tx) { const { context, old, role, tag, sessionId, source } = await target(actor, input, tx);
      if (old?.fileRecordId === source.fileRecordId) throw new StaffOperationError(409, 'The selected original is already linked to this file');
      const file = await linkPrepressOriginal(tx, { organizationId: actor.organizationId, orderId: context.orderId, lineItemId: context.lineItemId, productionRunId: old?.productionRunId, prepressSessionId: sessionId ?? undefined,
        role, tag: tag ?? undefined, productionQuantity: old?.productionQuantity, productionGroupId: old?.productionGroupId, sourceArtworkSide: old?.sourceArtworkSide as 'front'|'back'|'both'|'na'|null,
        originalFilename: source.name, createdByUserId: actor.userId }, { fileRecordId: source.fileRecordId, storagePath: source.key || source.path!, storageKey: source.key || source.path!, bucket: source.bucket, mimeType: source.mimeType, sizeBytes: source.sizeBytes });
      if (old) await supersedePrepressFile(tx, old, file, actor.userId);
      if (role === 'final') afterOperationalCommit(async () => { await queueLineItemFilePreviewRepair({ organizationId: actor.organizationId, fileId: file.id, actorUserId: actor.userId }).completion; });
      return { fileId: file.id, authenticatedUrl: `/api/prepress/files/${encodeURIComponent(file.id)}/download` };
    } });
}
