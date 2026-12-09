import { randomUUID, createHash } from 'node:crypto';
import { and, eq, gt, lt } from 'drizzle-orm';
import { z } from 'zod';
import { materialCsvSources as sources } from '@shared/schema';
import { db } from '../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../operations';

export const materialSourceInput = z.object({ sourceId: z.string().uuid() }).strict();
export async function stageMaterialCsv(actor: StaffOperationActor, text: unknown, filename?: unknown, tx?: StaffOperationTransaction) {
  if (typeof text !== 'string' || !text.length || text.includes('\0')) throw new StaffOperationError(400, 'CSV data is required');
  if (Buffer.byteLength(text) > 3145728) throw new StaffOperationError(413, 'CSV exceeds 3 MB');
  if (filename != null && (typeof filename !== 'string' || filename.length > 255)) throw new StaffOperationError(400, 'Invalid CSV filename');
  const executor = tx ?? db;
  const values = { id: randomUUID(), organizationId: actor.organizationId, userId: actor.userId, filename: typeof filename === 'string' ? filename : null,
    csvText: text, sha256: createHash('sha256').update(text).digest('hex'), expiresAt: new Date(Date.now() + 3600000) };
  await executor.delete(sources).where(lt(sources.expiresAt, new Date()));
  await executor.insert(sources).values(values).onConflictDoUpdate({ target: [sources.organizationId, sources.userId], set: values });
  return { sourceId: values.id, filename: values.filename, sha256: values.sha256, expiresAt: values.expiresAt };
}

export async function readMaterialCsv(actor: StaffOperationActor, sourceId: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select().from(sources).where(and(eq(sources.id, sourceId), eq(sources.organizationId, actor.organizationId), eq(sources.userId, actor.userId), gt(sources.expiresAt, new Date())));
  const [source] = await (tx ? q.for('share') : q);
  if (!source || createHash('sha256').update(source.csvText).digest('hex') !== source.sha256) throw new StaffOperationError(404, 'Material CSV source expired, replaced, or unavailable');
  return source;
}
