import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { organizationStorageProfiles, storageProviderConfigs } from '@shared/schema';
import { storageSettingsValidateRequestSchema } from '@shared/storageSettings';
import { db } from '../db';
import { OrganizationStorageSettingsService, type OrganizationStorageSettingsView } from '../services/storage/OrganizationStorageSettingsService';
import { SharedRepository } from '../storage/shared.repo';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';

const admin = (a: StaffOperationActor) => ['owner', 'admin'].includes(a.organizationRole ?? '');
const policy = { available: admin, authorize: () => {}, version: '1' };
const empty = z.object({}).strict();
const captured = z.object({ handle: z.string().uuid() }).strict();
const target = z.object({ id: z.string().uuid() }).strict();
const unavailable = () => new StaffOperationError(404, 'Captured input or record unavailable.');
const revision = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const mediaInput = z.object({ filename: z.string().min(1).max(255), url: z.string().min(1).max(16384), fileSize: z.number().int().nonnegative().max(2147483647), mimeType: z.string().min(1).max(100) });

// Private browser inputs are never serialized into model arguments, previews or receipts.
// Expiry, restart, or routing to another instance fails closed and requires recapture.
function vault<T>(schema: z.ZodType<T, z.ZodTypeDef, any>) {
  const drafts = new Map<string, { org: string; user: string; value: T; expires: number; timer: NodeJS.Timeout }>();
  const discard = (key: string) => { const row = drafts.get(key); if (row) clearTimeout(row.timer); drafts.delete(key); };
  return {
    capture(actor: StaffOperationActor, raw: unknown) {
      if (!admin(actor)) throw unavailable();
      const value = schema.parse(raw);
      if (drafts.size >= 1024) throw new StaffOperationError(429, 'Capture capacity reached. Try later.');
      const handle = randomUUID(), ttl = 10 * 60_000;
      drafts.set(handle, { org: actor.organizationId, user: actor.userId, value, expires: Date.now() + ttl, timer: setTimeout(() => discard(handle), ttl).unref() });
      return { handle };
    },
    resolve(actor: StaffOperationActor, handle: string, consume = false) {
      const row = drafts.get(handle);
      if (!admin(actor) || !row || row.org !== actor.organizationId || row.user !== actor.userId || row.expires <= Date.now()) throw unavailable();
      if (consume) discard(handle);
      return row.value;
    }, discard,
  };
}
export const storageDrafts = vault(storageSettingsValidateRequestSchema);
export const mediaUploads = vault(mediaInput);
const browserData = new WeakMap<object, unknown>();
function project<T extends object>(safe: T, raw: unknown) { browserData.set(safe, raw); return safe; }
export function nativeBrowserData(result: unknown) { return browserData.get(result as object); }

function settingsResult(v: OrganizationStorageSettingsView) {
  return project({ mode: v.profile.mode, status: v.profile.status, providers: v.providers.map(p => ({ id: p.id, type: p.providerType, status: p.status, active: p.isActive, canActivate: p.canActivate })) }, v);
}
const storagePaths = (method: 'GET' | 'POST' | 'PUT', suffix = '') => ['/api/settings/storage', '/api/admin/storage-settings'].map(path => ({ method, path: path + suffix }));
async function storageRevision(org: string, tx?: StaffOperationTransaction) {
  const ex = tx ?? db;
  const profiles = await ex.select({id:organizationStorageProfiles.id, updated:organizationStorageProfiles.updatedAt}).from(organizationStorageProfiles).where(eq(organizationStorageProfiles.organizationId, org));
  const providers = await ex.select({id:storageProviderConfigs.id, updated:storageProviderConfigs.updatedAt}).from(storageProviderConfigs).where(eq(storageProviderConfigs.organizationId, org)).orderBy(storageProviderConfigs.id);
  return revision([profiles, providers]);
}
// Native provider errors can contain endpoints, signed URLs or paths. Never propagate them to the gateway.
async function safeProvider<T>(fn: () => Promise<T>) {
  try { return await fn(); } catch { throw new StaffOperationError(400, 'Storage operation failed. Check the native storage settings.'); }
}
export function registerStorageOperations(registry: StaffOperationRegistry) {
  const service = new OrganizationStorageSettingsService();
  registry.register(defineStaffRead({ ...policy, id:'storage.settings', description:'Read organization storage profile status and saved provider choices without private configuration.', transports:storagePaths('GET'), input:empty,
    read: a => safeProvider(async () => settingsResult(await service.getSettings(a.organizationId))) }));
  registry.register(defineStaffRead({ ...policy, id:'storage.validate', description:'Validate a storage draft captured by an administrator in the native browser. Supply its opaque handle, never credentials or paths.', transports:storagePaths('POST','/validate'), input:captured,
    read: async (a,i) => { const draft = storageDrafts.resolve(a,i.handle); return safeProvider(async () => { const v = await service.validateRequest(a.organizationId,draft); return project({kind:v.kind,valid:v.valid,...(v.kind === 'provider' && { type:v.providerType,canActivate:v.canActivate })},v); }); } }));
  registry.register(defineStaffProtected({ ...policy, id:'storage.save', description:'Save an administrator-captured storage configuration using its opaque browser handle.', transports:storagePaths('PUT'), input:captured, effects:['Save organization storage configuration'],
    preview: async (a,i,tx) => { const draft = storageDrafts.resolve(a,i.handle); return {summary:'Save the captured storage configuration', revision:await storageRevision(a.organizationId,tx), details:{kind:draft.kind,type:draft.data.providerType,...(draft.kind==='orchestration' && {mode:draft.data.mode,routing:draft.data.config.routingMode})}}; },
    execute: async (a,i,tx) => { const draft = storageDrafts.resolve(a,i.handle,true); return safeProvider(async () => settingsResult(await new OrganizationStorageSettingsService(tx).saveRequest(a.organizationId,draft))); } }));
  registry.register(defineStaffProtected({ ...policy, id:'storage.activate', description:'Activate an existing organization storage provider selected from storage.settings.', transports:storagePaths('POST','/activate'), input:z.object({providerConfigId:z.string().uuid()}).strict(), effects:['Change the active organization storage provider'],
    preview: async (a,i,tx) => { const rows = await (tx ?? db).select({id:storageProviderConfigs.id,type:storageProviderConfigs.providerType,role:storageProviderConfigs.role}).from(storageProviderConfigs).where(eq(storageProviderConfigs.organizationId,a.organizationId)); const p = rows.find(p=>p.id===i.providerConfigId && p.role==='canonical' && p.type!=='titan_managed'); if (!p) throw unavailable(); return {summary:'Activate the selected storage provider',revision:await storageRevision(a.organizationId,tx),details:{id:p.id,type:p.type}}; },
    execute:(a,i,tx) => safeProvider(async () => settingsResult(await new OrganizationStorageSettingsService(tx).activateProvider(a.organizationId,i.providerConfigId))) }));
}

function mediaSummary(row: {id:string;fileSize:number;mimeType:string}) {
  const category = row.mimeType.split('/')[0];
  return { id:row.id, fileSize:row.fileSize, category:['image','video','audio','text','application'].includes(category) ? category : 'other' };
}
export function registerMediaOperations(registry: StaffOperationRegistry) {
  const path = '/api/media';
  registry.register(defineStaffRead({ ...policy,id:'media.list',description:'List organization media IDs, file categories and sizes (private filenames and delivery URLs excluded).',transports:[{method:'GET',path}],input:empty,
    read:async a=>{const rows=await new SharedRepository().getAllMediaAssets(a.organizationId);return project(rows.map(mediaSummary),rows);} }));
  registry.register(defineStaffProtected({ ...policy,id:'media.create',description:'Register a native browser-captured upload by its opaque handle. No file or URL arguments.',transports:[{method:'POST',path}],input:captured,effects:['Create media library entry for the captured upload'],
    preview:(a,i)=>{const draft=mediaUploads.resolve(a,i.handle);return {summary:'Register the captured media upload',revision:i.handle,details:{fileSize:draft.fileSize}};},
    execute:async (a,i,tx)=>{const draft=mediaUploads.resolve(a,i.handle,true);try {const row=await new SharedRepository(tx).createMediaAsset(a.organizationId,{...draft,uploadedBy:a.userId});return project(mediaSummary(row),row);} catch {throw new StaffOperationError(400,'Failed to register media.');}} }));
  registry.register(defineStaffProtected({ ...policy,id:'media.delete',description:'Remove the selected organization media library entry.',transports:[{method:'DELETE',path:path+'/:id'}],input:target,effects:['Remove the media library entry'],
    preview:async (a,i,tx)=>{const row=await new SharedRepository(tx).getMediaAssetById(a.organizationId,i.id);if(!row) throw unavailable();return {summary:'Remove selected media library entry',revision:revision(row),details:mediaSummary(row)};},
    execute:async (a,i,tx)=>{await new SharedRepository(tx).deleteMediaAsset(a.organizationId,i.id);return {success:true};} }));
}
