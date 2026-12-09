import { and, eq, inArray, isNotNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { fileRecords, storagePlacements, storageProviderConfigs } from '@shared/schema';
import { db } from '../../db';
import type { StaffOperationTransaction } from '../../operations';

const legacyQuery = z.object({
  key: z.string().min(1).max(2048).refine(k => !/[:\\%?#\x00-\x1f]/.test(k) && k.split('/').every(s => s && s !== '.' && s !== '..')),
  filename: z.string().max(255).optional(), bucket: z.string().min(1).max(255).optional(), providerConfigId: z.string().min(1).max(200).optional(),
}).strict();

// Browser compatibility only. A key is an exact DB lookup, never an adapter
// argument. The redirect target authenticates again and resolves storage by ID.
export async function legacyOriginalLocation(org: string, query: unknown) {
  const id = await exactLegacyOriginalId(org,query);
  return id ? `/api/artwork/file-records/${encodeURIComponent(id)}/content?variant=original&download=1` : null;
}

export async function exactLegacyOriginalId(org: string, query: unknown, tx?: StaffOperationTransaction) {
  const parsed = legacyQuery.safeParse(query);
  if (!org || !parsed.success) return null;
  return (await ownedCanonicalPlacement(org,parsed.data,tx))?.id ?? null;
}

export async function ownedCanonicalPlacement(org:string, source:{originalId:string} | z.infer<typeof legacyQuery>, tx?:StaffOperationTransaction) {
  const selection = (tx ?? db).select({id:fileRecords.id, placementId:storagePlacements.id, providerId:storageProviderConfigs.id,
    bucket:storagePlacements.bucket, key:storagePlacements.objectKey, local:storagePlacements.localPathRef,
    providerVersion:storageProviderConfigs.updatedAt, checksum:storagePlacements.checksum, size:storagePlacements.sizeBytes}).from(storagePlacements)
    .innerJoin(fileRecords, and(eq(fileRecords.id,storagePlacements.fileRecordId),eq(fileRecords.organizationId,org)))
    .innerJoin(storageProviderConfigs, and(eq(storageProviderConfigs.id,storagePlacements.providerConfigId),eq(storageProviderConfigs.organizationId,org)))
    .where(and('originalId' in source ? eq(fileRecords.id,source.originalId) : eq(storagePlacements.objectKey,source.key), inArray(fileRecords.lifecycleState,['stored_hot','stored_warm','stored_cold']),
      or(isNotNull(storagePlacements.objectKey),isNotNull(storagePlacements.localPathRef)),
      inArray(storageProviderConfigs.status,['configured','validated']), eq(storagePlacements.placementRole,'canonical'), eq(storagePlacements.placementState,'active'),
      'bucket' in source && source.bucket ? eq(storagePlacements.bucket,source.bucket) : undefined, 'providerConfigId' in source && source.providerConfigId ? eq(storagePlacements.providerConfigId,source.providerConfigId) : undefined)).limit(2);
  const rows = await (tx ? selection.for('share') : selection);
  return rows.length === 1 && (rows[0].key?.trim() || rows[0].local?.trim()) ? rows[0] : null;
}
