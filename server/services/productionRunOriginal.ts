import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, fileRecords, lineItemFiles, localFileDestinations, orderLineItems, orders, productionRuns, productionRunMembers, storagePlacements } from '@shared/schema';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';
import { enqueueFinalProductionFileCopy, getFileUploadNamingPolicy, linkPrepressOriginal } from '../prepressFileService';
import { storageApplicationService } from './storage/StorageApplicationService';
import { ensureRunFileSafety } from './productionRunService';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';

type Target = { runId: string; fileId?: string };
const category = 'production_run_file_stage';
async function context(actor: StaffOperationActor, target: Target, tx?: StaffOperationTransaction) {
  const store = tx ?? db, org = actor.organizationId;
  const query = store.select().from(productionRuns).where(and(eq(productionRuns.id, target.runId), eq(productionRuns.organizationId, org))).limit(1);
  const [run] = await (tx ? query.for('update') : query);
  if (!run) throw new StaffOperationError(404, 'Run not found');
  const admin = hasAdminOrOwnerOperationalRole(actor.organizationRole ?? '');
  if (target.fileId && !admin && actor.organizationRole !== 'manager') throw new StaffOperationError(403, 'File replacement requires a manager');
  if (target.fileId ? run.status === 'in_production' || (run.status.startsWith('completed') && !admin) : run.status === 'canceled' || run.status.startsWith('completed')) throw new StaffOperationError(409, 'Run does not allow this file change');
  const [old] = target.fileId ? await store.select().from(lineItemFiles).where(and(eq(lineItemFiles.id, target.fileId), eq(lineItemFiles.organizationId, org), eq(lineItemFiles.productionRunId, run.id), eq(lineItemFiles.role, 'final'), eq(lineItemFiles.status, 'active'))).limit(1) : [];
  if (target.fileId && !old) throw new StaffOperationError(404, 'Active run file not found');
  const [line] = await store.select({ lineId: orderLineItems.id, orderId: orders.id, customerId: orders.customerId, orderNumber: orders.orderNumber }).from(productionRunMembers).innerJoin(orderLineItems, eq(orderLineItems.id, productionRunMembers.orderLineItemId)).innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, org))).where(and(eq(productionRunMembers.organizationId, org), eq(productionRunMembers.productionRunId, run.id), old ? eq(orderLineItems.id, old.lineItemId) : undefined)).orderBy(productionRunMembers.createdAt, productionRunMembers.id).limit(1);
  if (!line || (old && old.orderId !== line.orderId)) throw new StaffOperationError(409, 'Run member required for file');
  return { run, old, line, admin };
}

// A native multipart submission writes bytes through the configured storage adapter once. GO never reads bytes or accepts paths.
export async function stageRunOriginal(actor: StaffOperationActor, target: Target, upload: { buffer: Buffer; fileName: string; mimeType: string }) {
  if (!upload.buffer.length || !/^[^/\\:\x00-\x1f]{1,255}$/.test(upload.fileName)) throw new StaffOperationError(400, 'Invalid original');
  const { line } = await context(actor, target);
  const sha256 = createHash('sha256').update(upload.buffer).digest('hex');
  const result = await storageApplicationService.finalizeUpload({ organizationId: actor.organizationId, createdByUserId: actor.userId, resource: { organizationId: actor.organizationId, resourceType: 'order', resourceId: line.orderId, lineItemId: line.lineId }, source: { kind: 'buffer', buffer: upload.buffer, originalFilename: upload.fileName, mimeType: upload.mimeType || 'application/octet-stream' }, persistLink: async (tx, { fileRecord, placement }) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`run-stage:${actor.organizationId}:${actor.userId}:${target.runId}`}))`);
    await tx.update(auditLogs).set({ newValues: sql`${auditLogs.newValues} || '{"current":false}'::jsonb` }).where(and(eq(auditLogs.organizationId, actor.organizationId), eq(auditLogs.entityId, target.runId), eq(auditLogs.userId, actor.userId), eq(auditLogs.entityType, category), sql`${auditLogs.newValues}->>'current' = 'true'`));
    const [receipt] = await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, entityId: target.runId, entityType: category, actionType: 'CREATE', description: 'Staged a production run original', newValues: { current: true, fileRecordId: fileRecord.id, placementId: placement.id, sha256, lineId: line.lineId, replacing: target.fileId ?? null, expiresAt: new Date(Date.now() + 3600_000).toISOString() } }).returning({ id: auditLogs.id });
    return { sourceId: String(receipt.id) };
  } });
  return result.linkedRecord;
}

export async function runOriginal(actor: StaffOperationActor, target: Target & { sourceId: string }, tx?: StaffOperationTransaction) {
  const { run, old, line, admin } = await context(actor, target, tx);
  const store = tx ?? db, org = actor.organizationId;
  const query = store.select({ data: auditLogs.newValues }).from(auditLogs).where(and(eq(auditLogs.id, target.sourceId), eq(auditLogs.organizationId, org), eq(auditLogs.entityType, category), eq(auditLogs.entityId, target.runId), eq(auditLogs.userId, actor.userId), sql`${auditLogs.newValues}->>'current'='true' and (${auditLogs.newValues}->>'expiresAt')::timestamptz > now()`));
  const [stage] = await (tx ? query.for('update') : query);
  const parsed = z.object({ fileRecordId: z.string(), placementId: z.string(), lineId: z.string(), replacing: z.string().nullable(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(stage?.data);
  if (!parsed.success || parsed.data.lineId !== line.lineId || parsed.data.replacing !== (target.fileId ?? null)) throw new StaffOperationError(409, 'Original no longer current for this run and target');
  const [source] = await store.select({ record: fileRecords, placement: storagePlacements }).from(fileRecords).innerJoin(storagePlacements, and(eq(storagePlacements.fileRecordId, fileRecords.id), eq(storagePlacements.id, parsed.data.placementId), eq(storagePlacements.placementRole, 'canonical'), eq(storagePlacements.placementState, 'active'))).where(and(eq(fileRecords.organizationId, org), eq(fileRecords.id, parsed.data.fileRecordId), eq(fileRecords.createdByUserId, actor.userId)));
  const key = source?.placement.objectKey || source?.placement.localPathRef;
  if (!source || !key) throw new StaffOperationError(409, 'Staged original unavailable');
  const destinations = line.customerId ? await store.select().from(localFileDestinations).where(and(eq(localFileDestinations.organizationId, org), eq(localFileDestinations.customerId, line.customerId), eq(localFileDestinations.enabled, true))) : [];
  if (destinations.length > 1) throw new StaffOperationError(409, 'Ambiguous bridge copy destination');
  const naming = await getFileUploadNamingPolicy(org, store);
  const details = { runId: run.id, lineId: line.lineId, replacing: old?.id ?? null, fileName: source.record.originalFilename, sizeBytes: source.record.sizeBytes, sha256: parsed.data.sha256, copyDestinationId: destinations[0]?.id ?? null };
  const revision = createHash('sha256').update(JSON.stringify([details, source, destinations, naming, line, run.updatedAt, old?.status])).digest('hex');
  return { details, revision, persist: async (transaction: StaffOperationTransaction) => {
    const checked = old ? await ensureRunFileSafety({ organizationId: org, actorUserId: actor.userId, runId: run.id, fileId: old.id, action: 'replace', isAdmin: admin, actorRole: actor.organizationRole! }, transaction) : null;
    const file = await linkPrepressOriginal(transaction, { organizationId: org, orderId: line.orderId, lineItemId: line.lineId, productionRunId: run.id, role: 'final', tag: old?.tag ?? 'nested_run', productionQuantity: old?.productionQuantity, productionGroupId: old?.productionGroupId, prepressSessionId: old?.prepressSessionId ?? undefined, originalFilename: details.fileName, createdByUserId: actor.userId }, { fileRecordId: source.record.id, storageKey: key, storagePath: key, bucket: source.placement.bucket, sizeBytes: source.record.sizeBytes, mimeType: source.record.mimeType });
    if (old) { await transaction.update(lineItemFiles).set({ status: 'superseded' }).where(eq(lineItemFiles.id, old.id)); await transaction.update(lineItemFiles).set({ supersedesFileId: old.id }).where(eq(lineItemFiles.id, file.id)); }
    const bridge = await enqueueFinalProductionFileCopy({ organizationId: org, file }, transaction);
    await transaction.update(auditLogs).set({ newValues: sql`${auditLogs.newValues} || '{"current":false}'::jsonb` }).where(eq(auditLogs.id, target.sourceId));
    await transaction.insert(auditLogs).values({ organizationId: org, userId: actor.userId, entityType: 'production_run', entityId: run.id, actionType: 'UPDATE', description: old ? 'Shared production run file replaced' : 'Shared production run file uploaded', newValues: { ...details, fileId: file.id, copyJobId: bridge.copyJobId, canceledCopies: checked?.pendingIds ?? [] } });
    return { file: { id: file.id, originalFilename: details.fileName }, supersededFileId: old?.id, localBridge: bridge, pendingBridgeJobsCanceled: checked?.pendingIds.length ?? 0 };
  } };
}
