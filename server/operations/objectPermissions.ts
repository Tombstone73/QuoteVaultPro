import { createHash } from 'node:crypto';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { fileDerivatives, fileRecords, storagePlacements as p, storageProviderConfigs as c, users, userOrganizations } from '@shared/schema';
import { db } from '../db';
import { ACL_POLICY_METADATA_KEY as aclKey } from '../objectAcl';
import { getStorageClient } from '../objectStorage';
import { afterOperationalCommit, hasOperationalEventScope } from '../services/operationalDependencyEvents';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { objectPublicationReceipt } from './staffBatchReceipt';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction as Tx } from './index';

const input = z.object({ fileRecordId: z.string().regex(/^[\w-]{1,128}$/) }).strict();
const unavailable = () => new StaffOperationError(404, 'Canonical object policy unavailable');
const changed = () => new StaffOperationError(409, 'Object policy or placement changed or could not be verified');
const nativeTargets = new WeakMap<Tx, { actor: StaffOperationActor; fileRecordId: string }>();
const publicationKey = 'custom:aclPublicationId';
const safeKey = (s: string) => s.length <= 1024 && s.split('/').every(part => /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(part));
function location() {
  const dir = process.env.PRIVATE_OBJECT_DIR?.replace(/^\//, '').replace(/\/$/, '');
  if (!dir || !safeKey(dir)) throw unavailable();
  const [bucket, ...prefix] = dir.split('/');
  return { bucket, prefix: prefix.length ? prefix.join('/') + '/' : '' };
}

async function available(a: StaffOperationActor, tx?: Tx) {
  const query = (tx ?? db).select({ admin: users.isAdmin }).from(users)
    .innerJoin(userOrganizations, eq(userOrganizations.userId, users.id))
    .where(and(eq(users.id, a.userId), eq(userOrganizations.organizationId, a.organizationId), eq(userOrganizations.isActive, true))).limit(1);
  const [row] = await (tx ? query.for('share') : query);
  return row?.admin === true;
}

// Only the legacy HTTP adapter accepts a path. Resolve it in the database, never
// against storage. The writer independently resolves the record in the same tx.
export async function legacyObjectSelection(actor: StaffOperationActor, raw: unknown, tx: Tx) {
  if (!await available(actor, tx)) throw new StaffOperationError(403, 'Platform administrator required');
  const parsed = z.object({ objectPath: z.string().min(1).max(8192) }).strict().safeParse(raw);
  if (!parsed.success) throw new StaffOperationError(400, 'objectPath is required');
  const { objectPath } = parsed.data;
  const { bucket, prefix } = location();
  const urlBase = `https://storage.googleapis.com/${bucket}/${prefix}`;
  const relative = objectPath.startsWith(urlBase) ? objectPath.slice(urlBase.length).split('?')[0] : objectPath.startsWith('/objects/') ? objectPath.slice('/objects/'.length) : '';
  if (!safeKey(relative)) throw unavailable();
  await tx.execute(sql`lock table storage_placements in share mode nowait`);
  const rows = await tx.select({ fileRecordId: p.fileRecordId }).from(p).innerJoin(fileRecords, eq(fileRecords.id, p.fileRecordId))
    .where(and(eq(fileRecords.organizationId, actor.organizationId), eq(p.bucket, bucket), eq(p.objectKey, prefix + relative), eq(p.placementRole, 'canonical'), eq(p.placementState, 'active'))).limit(2);
  if (rows.length !== 1) throw unavailable();
  nativeTargets.set(tx, { actor, fileRecordId: rows[0].fileRecordId });
  return { selection: rows[0], path: `/objects/${relative}` };
}

const policySchema = z.object({ owner: z.string().regex(/^[\w-]{1,128}$/), visibility: z.enum(['public','private']), aclRules: z.array(z.never()).optional() }).strict();
async function snapshot(actor: StaffOperationActor, id: string, tx?: Tx) {
  const ex = tx ?? db;
  if (!await available(actor, tx)) throw new StaffOperationError(403, 'Platform administrator required');
  const rows = await ex.select({ placement: { id: p.id, providerConfigId: p.providerConfigId, bucket: p.bucket, objectKey: p.objectKey, localPathRef: p.localPathRef }, org: c.organizationId, type: c.providerType, role: c.role, status: c.status, state: fileRecords.lifecycleState }).from(fileRecords)
    .innerJoin(p, eq(p.fileRecordId, fileRecords.id)).innerJoin(c, eq(c.id, p.providerConfigId))
    .where(and(eq(fileRecords.id, id), eq(fileRecords.organizationId, actor.organizationId), eq(p.placementRole, 'canonical'), eq(p.placementState, 'active'))).limit(2);
  const r = rows[0], loc = location();
  if (rows.length !== 1 || r.org !== actor.organizationId || r.type !== 'gcs' || r.role !== 'canonical' || r.status !== 'validated' ||
      !['stored_hot','stored_warm','stored_cold'].includes(r.state)) throw unavailable();
  const { bucket, objectKey, localPathRef } = r.placement;
  if (localPathRef !== null || bucket !== loc.bucket || !objectKey?.startsWith(loc.prefix) || !safeKey(objectKey.slice(loc.prefix.length))) throw unavailable();
  const matches = await ex.select({ id: p.id }).from(p).where(and(or(eq(p.bucket, bucket), isNull(p.bucket)), eq(p.objectKey, objectKey))).limit(2);
  if (matches.length !== 1 || matches[0].id !== r.placement.id) throw unavailable();
  const aliases = await ex.select({ id: fileDerivatives.id }).from(fileDerivatives).where(and(or(eq(fileDerivatives.bucket, bucket), isNull(fileDerivatives.bucket)), eq(fileDerivatives.objectKey, objectKey))).limit(1);
  if (aliases.length) throw unavailable();
  const file = getStorageClient().bucket(bucket).file(objectKey);
  try {
    const [meta] = await file.getMetadata();
    const generation = String(meta.generation), metageneration = String(meta.metageneration);
    if (meta.name !== objectKey || meta.bucket !== bucket || !/^\d+$/.test(generation) || !/^\d+$/.test(metageneration)) throw changed();
    const raw = meta.metadata?.[aclKey];
    const policy = raw === undefined ? null : policySchema.parse(JSON.parse(String(raw)));
    const digest = (v:unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
    const target = digest([actor.organizationId,id,r.placement.id,r.placement.providerConfigId,bucket,objectKey,generation]);
    const revision = digest([target,actor.userId,actor.organizationRole,metageneration,policy]);
    return { file, generation, metageneration, revision, target, marker:meta.metadata?.[publicationKey], current: { fileRecordId: id, visibility: policy?.visibility ?? 'unset', ownerId: policy?.owner ?? null } };
  } catch { throw changed(); }
}

const publishId = 'storage.publishObjectPolicy';
async function lockTarget(tx: Tx, a: StaffOperationActor, id: string) {
  await tx.execute(sql`lock table storage_placements, file_derivatives in share mode nowait`);
  await tx.select({id:fileRecords.id}).from(fileRecords).where(and(eq(fileRecords.id,id),eq(fileRecords.organizationId,a.organizationId))).for('share');
  await tx.select({id:c.id}).from(c).innerJoin(p,eq(p.providerConfigId,c.id)).where(eq(p.fileRecordId,id)).for('share');
}

// Claim in its own committed transaction. After a crash, an existing claim may
// only inspect the publication marker, never repeat an ambiguous provider send.
export async function deliverObjectPublication(a: StaffOperationActor, id: string) {
  const scope = sql`id=${id} and organization_id=${a.organizationId} and actor_user_id=${a.userId} and actor_role=${a.organizationRole}`;
  const claimed = await db.transaction(async tx => {
    if (!await hasCurrentStaffMembership(a,tx) || !await available(a,tx)) throw unavailable();
    return (await tx.execute(sql`update object_policy_publications set state='claimed',updated_at=now() where ${scope} and state='queued' returning id`)).rows.length === 1;
  });
  // Even if this separate delivery transaction fails to commit after the CAS,
  // the durable claim survives, preventing another send.
  return db.transaction(async tx => {
    const [row] = (await tx.execute(sql`select file_record_id,revision,target_digest,state from object_policy_publications where ${scope} for update`)).rows;
    if (!row || !await hasCurrentStaffMembership(a,tx) || !await available(a,tx)) throw unavailable();
    const finish = async (state:string) => {
      await tx.execute(sql`update object_policy_publications set state=${state},updated_at=now() where ${scope}`);
      return state;
    };
    const recordId = String(row.file_record_id);
    await lockTarget(tx,a,recordId);
    let s: Awaited<ReturnType<typeof snapshot>>;
    try { s = await snapshot(a,recordId,tx); } catch (e) {
      if (claimed && e instanceof StaffOperationError) return finish('stale');
      throw e;
    }
    if (s.target !== row.target_digest) { if (claimed) return finish('stale'); throw unavailable(); }
    const desired = s.current.visibility === 'public' && s.current.ownerId === a.userId;
    if (!claimed) {
      if (desired && s.marker === id && ['claimed','uncertain'].includes(String(row.state))) return finish('applied');
      return String(row.state);
    }
    if (s.revision !== row.revision || row.state !== 'claimed') return finish('stale');
    if (desired) return finish('applied'); // Repeated native request, already verified; do not rewrite metadata.
    const policy = JSON.stringify({ owner:a.userId, visibility:'public' });
    try {
      const [result] = await s.file.setMetadata({metadata:{[aclKey]:policy,[publicationKey]:id}}, {ifGenerationMatch:s.generation,ifMetagenerationMatch:s.metageneration});
      if (result.name !== s.file.name || result.bucket !== s.file.bucket.name || String(result.generation) !== s.generation || result.metadata?.[aclKey] !== policy || result.metadata?.[publicationKey] !== id) return finish('uncertain');
    } catch { return finish('uncertain'); }
    return finish('applied');
  });
}
export const objectPolicy = defineStaffRead({ id: 'storage.objectPolicy', description: 'Read the GCS application access policy for one canonical organization file.',
  transports: [{ method: 'GET', path: '/api/objects/acl/:fileRecordId' }], input, available, authorize: () => {},
  read: async (a, i) => {
    const s = await snapshot(a,i.fileRecordId);
    const [publication] = (await db.execute(sql`select id,state from object_policy_publications where organization_id=${a.organizationId} and actor_user_id=${a.userId} and file_record_id=${i.fileRecordId} and target_digest=${s.target} order by created_at desc,id limit 1`)).rows;
    return {...s.current,...(publication && {publication})};
  } });
export const publishObjectPolicy = defineStaffProtected({ id: publishId, version: '2', description: 'Queue conditional publication of the canonical GCS application policy. Does not change cloud IAM.',
  transports: [{ method: 'POST', path: '/api/objects/acl' }], input, available, authorize: () => {}, effects: ['Set application visibility to public and owner to the acting administrator'],
  authorizeReceipt: async (a, i, tx, details) => {
    if ((await snapshot(a,i.fileRecordId,tx)).target !== details.targetBinding) throw unavailable();
  },
  async preview(a, i, tx) {
    const { current, revision, target } = await snapshot(a, i.fileRecordId, tx);
    return { revision, summary: 'Queue publication of the canonical object application policy', details: { ...current, targetBinding:target, newVisibility: 'public', newOwnerId: a.userId, delivery:'After commit; inspect the object policy to verify application.' } };
  },
  async execute(a, i, tx) {
    const native = nativeTargets.get(tx);
    nativeTargets.delete(tx);
    if (!(native?.actor === a && native.fileRecordId === i.fileRecordId) && a.confirmedReview?.operation !== publishId) {
      throw new StaffOperationError(403, 'A reviewed change or a scoped native request is required');
    }
    const s = await snapshot(a, i.fileRecordId, tx);
    if (a.confirmedReview && (a.confirmedReview.operation !== publishId || a.confirmedReview.revision !== s.revision)) throw changed();
    if (!hasOperationalEventScope()) throw new StaffOperationError(409,'Publication requires a commit scope');
    await tx.execute(sql`insert into object_policy_publications(organization_id,actor_user_id,actor_role,file_record_id,target_digest,revision) values(${a.organizationId},${a.userId},${a.organizationRole},${i.fileRecordId},${s.target},${s.revision}) on conflict do nothing`);
    const [row] = (await tx.execute(sql`select id,state from object_policy_publications where organization_id=${a.organizationId} and actor_user_id=${a.userId} and actor_role=${a.organizationRole} and file_record_id=${i.fileRecordId} and target_digest=${s.target} and (revision=${s.revision} or state in ('queued','claimed','uncertain')) order by created_at desc limit 1`)).rows;
    if (!row || row.state === 'stale') throw changed();
    const id = String(row.id);
    if (row.state !== 'applied') afterOperationalCommit(async () => {
      try { await deliverObjectPublication(a,id); }
      catch { console.warn('[ObjectPolicy] Publication requires inspection', {id}); }
    });
    return objectPublicationReceipt(id,String(row.state));
  } });
