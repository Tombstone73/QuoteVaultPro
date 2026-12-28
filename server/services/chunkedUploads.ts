import crypto from "crypto";
import path from "path";
import fs from "fs";
import * as fsPromises from "fs/promises";
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import {
  ensureDirectory,
  generateRelativePath,
  generateStoredFilename,
  getAbsolutePath,
  getFileExtension,
} from "../utils/fileStorage";
import { getWorkerIntervalOverride, isWorkerEnabled, logWorkerStatus } from "../workers/workerGates";

export type UploadPurpose = "quote-attachment" | "order-attachment" | "portal-artwork";

export type PortalUploadBinding = {
  customerId: string;
  accessId: string;
  note: string | null;
  target: { kind: 'cart'; cartId: string; lineId: string } | { kind: 'order'; orderId: string; lineId: string | null };
};

type UploadSessionStatus = "initiated" | "uploading" | "finalized" | "failed";

type UploadSessionMeta = {
  uploadId: string;
  organizationId: string;
  createdByUserId: string | null;
  purpose: UploadPurpose;
  quoteId: string | null;
  orderId: string | null;
  portal?: PortalUploadBinding;

  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  chunkSizeBytes: number;
  totalChunks: number;

  status: UploadSessionStatus;
  createdAt: string;
  expiresAt: string;

  // Set on finalize
  finalizedAt?: string;

  // Set on finalize
  storedFilename?: string;
  relativePath?: string;
  extension?: string;
  checksum?: string;
  linkedAt?: string | null;
  linkedSourceIsCanonical?: boolean;
};

export const DEFAULT_CHUNK_SIZE_BYTES = 8 * 1024 * 1024; // 8MB
export const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_FINALIZED_UNLINKED_GRACE_MINUTES = 1440; // 24h

function getFinalizedUnlinkedGraceMs(): number {
  const raw = process.env.FILE_UPLOAD_FINALIZED_UNLINKED_GRACE_MINUTES;
  const minutes = raw == null ? DEFAULT_FINALIZED_UNLINKED_GRACE_MINUTES : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return DEFAULT_FINALIZED_UNLINKED_GRACE_MINUTES * 60 * 1000;
  return Math.floor(minutes) * 60 * 1000;
}

function getTempRoot(): string {
  return (
    process.env.FILE_UPLOAD_TEMP_ROOT ||
    path.join(process.cwd(), "uploads", "_tmp", "chunked")
  );
}

function sessionDir(uploadId: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(uploadId)) throw new Error('Invalid upload ID');
  return path.join(getTempRoot(), uploadId);
}

function metaPath(uploadId: string): string {
  return path.join(sessionDir(uploadId), "meta.json");
}

function chunksDir(uploadId: string): string {
  return path.join(sessionDir(uploadId), "chunks");
}

function chunkPath(uploadId: string, chunkIndex: number): string {
  return path.join(chunksDir(uploadId), `${chunkIndex}.part`);
}

export async function createUploadSession(input: {
  organizationId: string;
  createdByUserId: string | null;
  purpose: UploadPurpose;
  quoteId?: string | null;
  orderId?: string | null;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  chunkSizeBytes?: number;
  ttlMs?: number;
  portal?: PortalUploadBinding;
}): Promise<{ uploadId: string; chunkSizeBytes: number; totalChunks: number; expiresAt: string }> {
  const uploadId = crypto.randomUUID();
  if (!input.filename || input.filename.length > 255 || /[\\/:\x00-\x1f]/.test(input.filename) || !Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) throw Object.assign(new Error('Invalid upload metadata'), {statusCode:400});
  const chunkSizeBytes = input.chunkSizeBytes ?? DEFAULT_CHUNK_SIZE_BYTES;
  const totalChunks = Math.max(1, Math.ceil(input.sizeBytes / chunkSizeBytes));
  const ttlMs = input.ttlMs ?? DEFAULT_SESSION_TTL_MS;

  const createdAt = new Date();
  const expiresAt = new Date(createdAt.getTime() + ttlMs);

  const meta: UploadSessionMeta = {
    uploadId,
    organizationId: input.organizationId,
    createdByUserId: input.createdByUserId,
    purpose: input.purpose,
    quoteId: input.quoteId ?? null,
    orderId: input.orderId ?? null,
    ...(input.portal ? { portal: input.portal } : {}),
    originalFilename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes,
    chunkSizeBytes,
    totalChunks,
    status: "initiated",
    createdAt: createdAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
    linkedAt: null,
  };

  await ensureDirectory(chunksDir(uploadId));
  await fsPromises.writeFile(metaPath(uploadId), JSON.stringify(meta, null, 2), "utf8");

  return { uploadId, chunkSizeBytes, totalChunks, expiresAt: meta.expiresAt };
}

export async function loadUploadSessionMeta(uploadId: string): Promise<UploadSessionMeta> {
  const raw = await fsPromises.readFile(metaPath(uploadId), "utf8");
  return JSON.parse(raw) as UploadSessionMeta;
}

export async function saveUploadSessionMeta(uploadId: string, meta: UploadSessionMeta): Promise<void> {
  const destination = metaPath(uploadId);
  const temporary = `${destination}.${crypto.randomUUID()}`;
  try {
    await fsPromises.writeFile(temporary, JSON.stringify(meta, null, 2), { encoding: 'utf8', flag: 'wx' });
    await fsPromises.rename(temporary, destination);
  } finally { await fsPromises.rm(temporary, { force: true }); }
}

export async function loadOwnedUpload(uploadId: string, organizationId: string, userId: string | null, portal?: { customerId: string; accessId: string }) {
  const meta = await loadUploadSessionMeta(uploadId).catch(() => null);
  if (!meta || !userId || meta.uploadId !== uploadId || meta.organizationId !== organizationId || meta.createdByUserId !== userId || !(Date.parse(meta.expiresAt) > Date.now()) ||
      (portal ? meta.purpose !== 'portal-artwork' || meta.portal?.customerId !== portal.customerId || meta.portal.accessId !== portal.accessId : meta.purpose === 'portal-artwork')) {
    throw Object.assign(new Error('Upload session not found'), { statusCode: 404 });
  }
  return meta;
}

const activePortalUploads = new Set<string>();

/** Chunk files are local to the API instance, as with staff staging. */
export async function withPortalUploadLock<T>(id: string, action: () => Promise<T>): Promise<T> {
  if (activePortalUploads.has(id)) throw Object.assign(new Error('This upload is busy. Retry in a moment.'), { statusCode: 409 });
  activePortalUploads.add(id);
  try { return await action(); } finally { activePortalUploads.delete(id); }
}

export async function getReceivedUploadChunks(meta: UploadSessionMeta): Promise<number[]> {
  if (meta.status === 'finalized') return Array.from({ length: meta.totalChunks }, (_, index) => index);
  const entries = await fsPromises.readdir(chunksDir(meta.uploadId));
  return entries.filter(entry => /^\d+\.part$/.test(entry)).map(entry => Number.parseInt(entry, 10)).sort((a, b) => a - b);
}

export async function reservePortalUploadSpace(organizationId: string, accessId: string, sizeBytes: number): Promise<void> {
  await ensureDirectory(getTempRoot());
  // Also reclaim abandoned portal staging on demand when background workers are disabled.
  await cleanupExpiredUploadSessions({ portalOnly: true, limit: 20 });
  const entries = await fsPromises.readdir(getTempRoot(), { withFileTypes: true });
  const sessions = await Promise.all(entries.filter(entry => entry.isDirectory()).map(entry => loadUploadSessionMeta(entry.name).catch(() => null)));
  const portalSessions = sessions.filter(meta => meta?.portal && !meta.linkedAt && Date.parse(meta.expiresAt) > Date.now());
  if (portalSessions.filter(meta => meta?.organizationId === organizationId && meta?.portal?.accessId === accessId).length >= 3) {
    throw Object.assign(new Error('Finish or cancel an existing artwork upload first.'), { statusCode: 429 });
  }
  const available = await fsPromises.statfs(getTempRoot());
  const reserved = portalSessions.reduce((sum, meta) => sum + (meta?.sizeBytes ?? 0), 0);
  if ((reserved + sizeBytes) * 2 > available.bavail * available.bsize - 64 * 1024 * 1024) {
    throw Object.assign(new Error('Artwork staging is temporarily full. Please try again later.'), { statusCode: 503 });
  }
}

export async function writeUploadChunkFromStream(options: {
  uploadId: string;
  chunkIndex: number;
  stream: NodeJS.ReadableStream;
}): Promise<void> {
  const meta = await loadUploadSessionMeta(options.uploadId);
  if (!Number.isSafeInteger(options.chunkIndex) || options.chunkIndex < 0 || options.chunkIndex >= meta.totalChunks || meta.status === 'finalized') throw Object.assign(new Error('Invalid chunk'), { statusCode: 400 });
  const expected = Math.min(meta.chunkSizeBytes, meta.sizeBytes - options.chunkIndex * meta.chunkSizeBytes);
  const dest = chunkPath(options.uploadId, options.chunkIndex);
  const temporary = `${dest}.${crypto.randomUUID()}`;
  let bytes = 0;
  const wrongSize = () => Object.assign(new Error('Incorrect chunk size'), { statusCode:400 });
  const limit = new Transform({ transform(chunk, _encoding, next) {
    bytes += chunk.length;
    if (bytes > expected) next(wrongSize()); else next(null, chunk);
  }});
  try {
    await pipeline(options.stream, limit, fs.createWriteStream(temporary, {flags:'wx'}));
    if (bytes !== expected) throw wrongSize();
    await fsPromises.rename(temporary, dest);
  } finally { await fsPromises.rm(temporary, {force:true}); }
}

export async function finalizeUploadSession(options: {
  uploadId: string;
  organizationId: string;
  quoteId?: string;
  orderId?: string;
  portal?: boolean;
}): Promise<{
  fileId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  relativePath: string;
}> {
  const meta = await loadUploadSessionMeta(options.uploadId);

  if (meta.organizationId !== options.organizationId) {
    throw new Error("Upload session does not belong to this organization");
  }
  if ((meta.purpose === 'portal-artwork') !== (options.portal === true) || (options.portal && !meta.portal)) {
    throw new Error("Unsupported upload purpose");
  }

  // For quote attachments we require quoteId. Order attachments may be finalized
  // without orderId only for draft/new-order TEMP uploads, then linked after
  // /api/orders succeeds.
  if (meta.purpose === "quote-attachment") {
    if (!options.quoteId) throw new Error("quoteId is required for quote-attachment");
    if (meta.quoteId && meta.quoteId !== options.quoteId) {
      throw new Error("Upload session quoteId mismatch");
    }
    meta.quoteId = options.quoteId;
  } else if (meta.purpose === "order-attachment") {
    if (meta.orderId && meta.orderId !== options.orderId) {
      throw new Error("Upload session orderId mismatch");
    }
    meta.orderId = options.orderId ?? null;
  }

  if (meta.status === "finalized" && meta.relativePath && meta.checksum) {
    return {
      fileId: meta.uploadId,
      filename: meta.originalFilename,
      mimeType: meta.mimeType,
      sizeBytes: meta.sizeBytes,
      checksum: meta.checksum,
      relativePath: meta.relativePath,
    };
  }

  // Verify chunks exist
  for (let i = 0; i < meta.totalChunks; i++) {
    const p = chunkPath(meta.uploadId, i);
    try {
      await fsPromises.access(p);
    } catch {
      meta.status = "failed";
      await saveUploadSessionMeta(meta.uploadId, meta);
      throw new Error(`Missing chunk ${i}`);
    }
  }

  meta.status = "uploading";
  await saveUploadSessionMeta(meta.uploadId, meta);

  const storedFilename = meta.portal && meta.storedFilename ? meta.storedFilename : generateStoredFilename(meta.originalFilename);
  const tempOrderResourceId = `draft-${meta.uploadId}`;
  const relativePath = generateRelativePath({
    organizationId: meta.organizationId,
    resourceType: meta.purpose === "quote-attachment" ? "quote" : meta.purpose === 'portal-artwork' ? 'customer' : 'order',
    resourceId: meta.purpose === "quote-attachment" ? options.quoteId! : (meta.portal?.customerId ?? options.orderId ?? tempOrderResourceId),
    storedFilename,
  });

  const absolutePath = getAbsolutePath(relativePath);
  await ensureDirectory(path.dirname(absolutePath));
  if (meta.portal) {
    if (meta.relativePath === relativePath) await fsPromises.rm(absolutePath, { force: true });
    meta.relativePath = relativePath;
    meta.storedFilename = storedFilename;
    await saveUploadSessionMeta(meta.uploadId, meta);
  }

  const hash = crypto.createHash("sha256");

  async function* parts() {
    for (let i = 0; i < meta.totalChunks; i++) {
      const expected = Math.min(meta.chunkSizeBytes, meta.sizeBytes - i * meta.chunkSizeBytes);
      let bytes = 0;
      for await (const data of fs.createReadStream(chunkPath(meta.uploadId,i))) {
        bytes += data.length;
        if (bytes > expected) throw new Error('Incorrect stored chunk size');
        hash.update(data);
        yield data;
      }
      if (bytes !== expected) throw new Error('Incorrect stored chunk size');
    }
  }
  // Exclusive create: cleanup on failure can only unlink our own output.
  const output = await fsPromises.open(absolutePath,'wx');
  try { await pipeline(parts(), output.createWriteStream()); }
  catch (error) { await output.close(); await fsPromises.rm(absolutePath,{force:true}); throw error; }

  const checksum = hash.digest("hex");

  meta.status = "finalized";
  meta.finalizedAt = new Date().toISOString();
  meta.storedFilename = storedFilename;
  meta.relativePath = relativePath;
  meta.extension = getFileExtension(meta.originalFilename);
  meta.checksum = checksum;
  await saveUploadSessionMeta(meta.uploadId, meta);
  await fsPromises.rm(chunksDir(meta.uploadId), { recursive: true, force: true }).catch(() => undefined);

  return {
    fileId: meta.uploadId,
    filename: meta.originalFilename,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    checksum,
    relativePath,
  };
}

export async function deleteUploadSession(uploadId: string): Promise<void> {
  await fsPromises.rm(sessionDir(uploadId), { recursive: true, force: true });
}

export async function cancelPortalUploadSession(meta: UploadSessionMeta): Promise<void> {
  if (meta.purpose !== 'portal-artwork' || meta.linkedAt) return;
  if (meta.relativePath) await fsPromises.rm(getAbsolutePath(meta.relativePath), { force: true });
  await deleteUploadSession(meta.uploadId);
}

export async function cleanupExpiredUploadSessions(options: { portalOnly?: boolean; limit?: number } = {}): Promise<{ deleted: number; errors: number }> {
  const root = getTempRoot();
  let deleted = 0;
  let errors = 0;

  try {
    await fsPromises.mkdir(root, { recursive: true });
  } catch {
    // ignore
  }

  let entries: fs.Dirent[] = [];
  try {
    entries = await fsPromises.readdir(root, { withFileTypes: true });
  } catch {
    return { deleted, errors };
  }

  const now = Date.now();
  const finalizedUnlinkedGraceMs = getFinalizedUnlinkedGraceMs();

  for (const entry of entries) {
    if (options.limit != null && deleted >= options.limit) break;
    if (!entry.isDirectory()) continue;
    const uploadId = entry.name;
    if (activePortalUploads.has(uploadId)) continue;
    try {
      const meta = await loadUploadSessionMeta(uploadId);
      if (options.portalOnly && !meta.portal) continue;
      const expiresAtMs = Date.parse(meta.expiresAt);

      // Non-finalized sessions: purge when expired (fast cleanup)
      if (meta.status !== "finalized") {
        const isExpired = Number.isFinite(expiresAtMs) && expiresAtMs <= now;
        if (!isExpired) continue;
        if (meta.portal) await cancelPortalUploadSession(meta);
        else await deleteUploadSession(uploadId);
        deleted += 1;
        continue;
      }

      // Finalized sessions:
      // - If linked, the link endpoint deletes the session folder immediately (no-op here).
      // - If not linked, keep the assembled file + session metadata for a grace period,
      //   so a transient client failure doesn't destroy a legitimate upload.
      if (meta.linkedAt) {
        // If somehow still present, treat as expired-only cleanup.
        const isExpired = Number.isFinite(expiresAtMs) && expiresAtMs <= now;
        if (!isExpired) continue;
        if (meta.portal && !meta.linkedSourceIsCanonical && meta.relativePath) await fsPromises.rm(getAbsolutePath(meta.relativePath), { force: true });
        await deleteUploadSession(uploadId);
        deleted += 1;
        continue;
      }

      const finalizedAtMs = Date.parse(meta.finalizedAt || meta.createdAt);
      const isPastGrace = Number.isFinite(finalizedAtMs) && finalizedAtMs + finalizedUnlinkedGraceMs <= now;
      if (!isPastGrace) {
        // Preserve for grace period (even if expiresAt has passed).
        continue;
      }

      // Grace elapsed: delete assembled file + session folder.
      if (meta.relativePath) {
        try {
          await fsPromises.unlink(getAbsolutePath(meta.relativePath));
        } catch {
          // best-effort
        }
      }
      await deleteUploadSession(uploadId);
      deleted += 1;
    } catch {
      errors += 1;
    }
  }

  return { deleted, errors };
}

export const UPLOAD_CLEANUP_INTERVAL_PROD_MS = 6 * 60 * 60 * 1000;
export const UPLOAD_CLEANUP_INTERVAL_NON_PROD_MS = 6 * 60 * 60 * 1000;

export function getUploadCleanupIntervalMs(): number {
  return getWorkerIntervalOverride(
    "UPLOAD_CLEANUP",
    UPLOAD_CLEANUP_INTERVAL_PROD_MS,
    UPLOAD_CLEANUP_INTERVAL_NON_PROD_MS,
    "UPLOAD_CLEANUP_WORKER_INTERVAL_MS"
  );
}

export function startUploadCleanupTimerOnce(options?: {
  intervalMs?: number;
}): void {
  const key = "__qvp_chunked_upload_cleanup_timer_started__";
  if ((globalThis as any)[key]) return;
  (globalThis as any)[key] = true;

  const enabled = isWorkerEnabled("UPLOAD_CLEANUP", true);
  const intervalMs = options?.intervalMs ?? getUploadCleanupIntervalMs();
  logWorkerStatus(
    "UploadCleanup",
    enabled,
    enabled ? intervalMs : undefined,
    enabled ? "runs once on startup, then scheduled cleanup" : undefined
  );
  if (!enabled) return;

  cleanupExpiredUploadSessions().catch(() => {
    // fail-soft
  });

  const timer = setInterval(() => {
    cleanupExpiredUploadSessions().catch(() => {
      // fail-soft
    });
  }, intervalMs);
  timer.unref?.();
}
