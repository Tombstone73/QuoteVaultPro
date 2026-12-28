import type { Request } from 'express';
import { and, eq, isNull } from 'drizzle-orm';
import { open } from 'node:fs/promises';
import { z } from 'zod';
import { orderAttachments, portalStorefrontCartFiles } from '@shared/schema';
import { PORTAL_ARTWORK_CHUNK_BYTES, PORTAL_ARTWORK_DEFAULT_MAX_BYTES, portalArtworkMimeType } from '@shared/portalArtworkUpload';
import { detectArtworkFormat } from '@shared/artworkPreview';
import { db } from '../db';
import { getAbsolutePath } from '../utils/fileStorage';
import { requirePortalAction } from './portalAuthorization';
import { getPortalScope, PortalAccessError, resolvePortalOrderArtworkTarget, submitStagedPortalOrderArtwork } from './portal.service';
import { scopedStorefrontAccessId } from './portalStorefrontOrdering';
import { resolvePortalCartArtworkTarget, uploadPortalStorefrontCartFile } from './portalStorefrontCheckout.service';
import { storageApplicationService } from './storage/StorageApplicationService';
import type { StagedPortalArtwork } from './portalArtworkSource';
import {
  cancelPortalUploadSession, createUploadSession, finalizeUploadSession, getReceivedUploadChunks, loadOwnedUpload,
  reservePortalUploadSpace, withPortalUploadLock, writeUploadChunkFromStream, type PortalUploadBinding,
} from './chunkedUploads';

const recordId = z.string().min(1).max(128).regex(/^[^\\/:\x00-\x1f\x7f]+$/);
const targetSchema = z.object({ kind: z.enum(['cart', 'order']), targetId: recordId });
const idSchema = z.string().uuid();
const intakeSchema = z.object({
  fileName: z.string().min(1).max(255), mimeType: z.string().max(100).optional(), sizeBytes: z.number().int().positive(),
  note: z.string().trim().max(1000).nullish(), orderLineId: recordId.nullish(),
}).strict();

const DEFAULT_SUPABASE_PORTAL_ARTWORK_MAX_BYTES = 50 * 1024 * 1024;

function configuredPortalArtworkLimit(): number | null {
  const configured = Number(process.env.PORTAL_ARTWORK_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured > 0 ? Math.min(configured, PORTAL_ARTWORK_DEFAULT_MAX_BYTES) : null;
}

function uploadError(error: unknown): never {
  const failure = error as { statusCode?: number; message?: string } | undefined;
  if ([400, 404, 409, 413, 429, 503].includes(failure?.statusCode ?? 0) && failure?.message) {
    throw new PortalAccessError(failure.statusCode!, failure.message);
  }
  throw error;
}

function checkedTarget(req: Request) {
  const parsed = targetSchema.safeParse({ kind: req.params.kind, targetId: req.params.targetId });
  if (!parsed.success) throw new PortalAccessError(404, 'Artwork destination not found.');
  return parsed.data;
}

async function checkedActor(req: Request) {
  await requirePortalAction(req, 'file');
  const scope = getPortalScope(req);
  const accessId = scopedStorefrontAccessId(req, scope);
  if (!accessId || !scope.userId) throw new PortalAccessError(403, 'Active customer portal access is required.');
  return { organizationId: scope.organizationId, customerId: scope.customerId, userId: scope.userId, accessId };
}

async function bindTarget(req: Request, lineId: string | null): Promise<PortalUploadBinding['target']> {
  const { kind, targetId } = checkedTarget(req);
  if (kind === 'cart') {
    if (lineId) throw new PortalAccessError(400, 'Select an item from the cart.');
    const { cart } = await resolvePortalCartArtworkTarget(req, targetId);
    return { kind, cartId: cart.id, lineId: targetId };
  }
  await resolvePortalOrderArtworkTarget(req, targetId, lineId);
  return { kind, orderId: targetId, lineId };
}

export async function startPortalArtworkUpload(req: Request) {
  const actor = await checkedActor(req);
  const parsed = intakeSchema.safeParse(req.body);
  if (!parsed.success) throw new PortalAccessError(400, 'Choose a file and a valid artwork destination. Notes may be up to 1,000 characters.');
  const input = parsed.data;
  const fileName = input.fileName.normalize('NFKC').trim();
  if (!fileName || fileName.length > 255 || /[\\/:\x00-\x1f\x7f]/.test(fileName)) throw new PortalAccessError(400, 'File name is invalid.');
  const mimeType = portalArtworkMimeType(fileName);
  const claimedType = input.mimeType?.toLowerCase();
  if (!mimeType || (claimedType && claimedType !== 'application/octet-stream' && mimeType !== claimedType)) {
    throw new PortalAccessError(400, 'Use a PDF, JPG, PNG, or TIFF file with a matching file extension.');
  }
  const configuredLimit = configuredPortalArtworkLimit();
  const max = configuredLimit ?? PORTAL_ARTWORK_DEFAULT_MAX_BYTES;
  if (input.sizeBytes > max) throw new PortalAccessError(413, `The artwork limit is ${max.toLocaleString('en-US')} bytes per file.`);
  const target = await bindTarget(req, input.orderLineId ?? null);
  try {
    const intake = await storageApplicationService.preflightCanonicalUpload({ organizationId: actor.organizationId, fileName, fileSizeBytes: input.sizeBytes });
    // Hosted Supabase project limits are managed separately from the bucket and
    // cannot be inferred from a signed upload URL. Use the verified default
    // until an operator configures capacity for the selected provider.
    const storageLimit = intake.maxUploadBytes ?? (
      intake.storageTarget === 'supabase' && configuredLimit === null ? DEFAULT_SUPABASE_PORTAL_ARTWORK_MAX_BYTES : max
    );
    const maxUploadBytes = Math.min(max, storageLimit);
    if (input.sizeBytes > maxUploadBytes) throw new PortalAccessError(413, `The shop's storage limit is ${maxUploadBytes.toLocaleString('en-US')} bytes per file.`);
    return await withPortalUploadLock('portal-artwork-reservation', async () => {
      await reservePortalUploadSpace(actor.organizationId, actor.accessId, input.sizeBytes);
      const session = await createUploadSession({ organizationId: actor.organizationId, createdByUserId: actor.userId,
        purpose: 'portal-artwork', filename: fileName, mimeType, sizeBytes: input.sizeBytes, chunkSizeBytes: PORTAL_ARTWORK_CHUNK_BYTES,
        portal: { customerId: actor.customerId, accessId: actor.accessId, target, note: input.note || null },
      });
      return { ...session, maxUploadBytes, receivedChunks: [] as number[] };
    });
  } catch (error) { return uploadError(error); }
}

async function loadScopedSession(req: Request, uploadId: string, actor: Awaited<ReturnType<typeof checkedActor>>) {
  const meta = await loadOwnedUpload(uploadId, actor.organizationId, actor.userId, actor);
  const target = meta.portal!.target;
  const requestTarget = checkedTarget(req);
  if (target.kind !== requestTarget.kind || (target.kind === 'cart' ? target.lineId : target.orderId) !== requestTarget.targetId) {
    throw new PortalAccessError(404, 'Upload session not found.');
  }
  const current = await bindTarget(req, target.kind === 'order' ? target.lineId : null);
  if (target.kind === 'cart' && (current.kind !== 'cart' || target.cartId !== current.cartId)) {
    throw new PortalAccessError(404, 'Upload session not found.');
  }
  return meta;
}

async function receipt(req: Request, uploadId: string, actor: Awaited<ReturnType<typeof checkedActor>>) {
  const { kind, targetId } = checkedTarget(req);
  if (kind === 'cart') {
    const { cart } = await resolvePortalCartArtworkTarget(req, targetId);
    const [file] = await db.select({ id: portalStorefrontCartFiles.id, lineId: portalStorefrontCartFiles.lineId,
      fileName: portalStorefrontCartFiles.originalFilename }).from(portalStorefrontCartFiles).where(and(
      eq(portalStorefrontCartFiles.id, uploadId), eq(portalStorefrontCartFiles.organizationId, actor.organizationId),
      eq(portalStorefrontCartFiles.cartId, cart.id), eq(portalStorefrontCartFiles.lineId, targetId), isNull(portalStorefrontCartFiles.removedAt),
    )).limit(1);
    return file ? { ...file, status: 'Staged for staff review' } : null;
  }
  await resolvePortalOrderArtworkTarget(req, targetId, null);
  const [file] = await db.select({ id: orderAttachments.id, displayName: orderAttachments.fileName }).from(orderAttachments).where(and(
    eq(orderAttachments.id, uploadId), eq(orderAttachments.orderId, targetId), eq(orderAttachments.portalFileCategory, 'customer_upload'),
    eq(orderAttachments.uploadedByUserId, actor.userId),
  )).limit(1);
  return file ? { ...file, entityType: 'order' as const, entityId: targetId, statusLabel: 'Submitted for review' as const,
    message: 'Your file was submitted for staff review. It will not be used for production until your team confirms it.' } : null;
}

function checkedUploadId(req: Request) {
  const result = idSchema.safeParse(req.params.uploadId);
  if (!result.success) throw new PortalAccessError(404, 'Upload session not found.');
  return result.data;
}

export async function getPortalArtworkUpload(req: Request) {
  const actor = await checkedActor(req);
  const id = checkedUploadId(req);
  const completed = await receipt(req, id, actor);
  if (completed) return { completed };
  try {
    const meta = await loadScopedSession(req, id, actor);
    return { uploadId: id, chunkSizeBytes: meta.chunkSizeBytes, totalChunks: meta.totalChunks, expiresAt: meta.expiresAt,
      receivedChunks: await getReceivedUploadChunks(meta) };
  } catch (error) { return uploadError(error); }
}

export async function putPortalArtworkChunk(req: Request) {
  const actor = await checkedActor(req);
  const id = checkedUploadId(req);
  try {
    return await withPortalUploadLock(id, async () => {
      const meta = await loadScopedSession(req, id, actor);
      const index = String(req.params.chunkIndex ?? '');
      const chunkIndex = /^\d+$/.test(index) ? Number(index) : -1;
      if (meta.status === 'finalized') throw new PortalAccessError(409, 'The original is already assembled. Retry the final save.');
      if (!Number.isSafeInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= meta.totalChunks) throw new PortalAccessError(400, 'Invalid artwork chunk.');
      const expected = Math.min(meta.chunkSizeBytes, meta.sizeBytes - chunkIndex * meta.chunkSizeBytes);
      if (!req.is('application/octet-stream') || Number(req.get('content-length')) !== expected) {
        throw new PortalAccessError(400, 'Artwork chunk size or content type does not match the upload.');
      }
      await writeUploadChunkFromStream({ uploadId: id, chunkIndex, stream: req });
      return { received: true };
    });
  } catch (error) { return uploadError(error); }
}

async function verifyArtworkHeader(path: string, mimeType: string) {
  const file = await open(getAbsolutePath(path), 'r');
  const header = Buffer.alloc(32);
  let bytesRead = 0;
  try { ({ bytesRead } = await file.read(header, 0, header.length, 0)); }
  finally { await file.close(); }
  const magic = header.toString('hex', 0, Math.min(bytesRead, 8));
  const valid = mimeType === 'application/pdf' ? detectArtworkFormat(header) === 'pdf'
    : mimeType === 'image/png' ? magic === '89504e470d0a1a0a'
    : mimeType === 'image/jpeg' ? magic.startsWith('ffd8ff')
    : mimeType === 'image/tiff' && ['49492a00', '4d4d002a', '49492b0008000000', '4d4d002b00080000'].some(prefix => magic.startsWith(prefix));
  if (!valid) throw new PortalAccessError(400, 'The file content does not match its artwork format. Cancel this upload and choose a valid original.');
}

export async function finishPortalArtworkUpload(req: Request) {
  const actor = await checkedActor(req);
  const id = checkedUploadId(req);
  try {
    return await withPortalUploadLock(id, async () => {
      const completed = await receipt(req, id, actor);
      if (completed) return completed;
      const meta = await loadScopedSession(req, id, actor);
      if ((await getReceivedUploadChunks(meta)).length !== meta.totalChunks) {
        throw new PortalAccessError(409, 'The upload is incomplete. Retry to send the remaining artwork.');
      }
      const finalized = await finalizeUploadSession({ uploadId: id, organizationId: actor.organizationId, portal: true });
      await verifyArtworkHeader(finalized.relativePath, meta.mimeType);
      const target = meta.portal!.target;
      const staged: StagedPortalArtwork = { uploadId: id, fileName: meta.originalFilename, mimeType: meta.mimeType, note: meta.portal!.note,
        source: { kind: 'upload-session', uploadId: id, expectedPurpose: 'portal-artwork', portal: actor,
          expectedParentId: target.kind === 'cart' ? target.cartId : target.orderId },
      };
      const attachment = target.kind === 'cart' ? await uploadPortalStorefrontCartFile(req, target.lineId, staged)
        : await submitStagedPortalOrderArtwork(req, target.orderId, target.lineId, staged);
      if (!attachment) throw new PortalAccessError(404, 'Artwork destination not found.');
      return attachment;
    });
  } catch (error) { return uploadError(error); }
}

export async function cancelPortalArtworkUpload(req: Request) {
  const actor = await checkedActor(req);
  const id = checkedUploadId(req);
  try {
    return await withPortalUploadLock(id, async () => {
      if (await receipt(req, id, actor)) throw new PortalAccessError(409, 'This file has already been saved.');
      const meta = await loadScopedSession(req, id, actor);
      await cancelPortalUploadSession(meta);
      return { canceled: true };
    });
  } catch (error) { return uploadError(error); }
}
