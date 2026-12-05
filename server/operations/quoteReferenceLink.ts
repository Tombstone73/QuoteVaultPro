import { createHash } from 'node:crypto';
import { z } from 'zod';
import { quoteAttachments } from '@shared/schema';
import { isEpsArtwork } from '@shared/artworkPreview';
import { defaultNewProductionArtworkAllocation } from '@shared/artworkAllocation';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';
import { quoteArtworkScope } from './quoteArtwork';

const id = z.string().regex(/^[\w-]{1,200}$/);
const filename = z.string().min(1).max(255).regex(/^[^:/\\?#\x00-\x1f\x7f]+$/);
const metadata = z.object({ fileName: filename, originalFilename: filename.optional(), fileUrl: z.string().min(1).max(2048),
  mimeType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/).nullish(), fileSize: z.number().int().min(0).max(2147483647).nullish(), description: z.string().max(2000).nullish() }).strict();
const input = metadata.extend({ quoteId: id, lineItemId: id.optional() });
type Link = z.infer<typeof input>;

function validate(actor: StaffOperationActor, i: Link) {
  if (actor.sourceContext?.activeAttachmentIds.length) throw new StaffOperationError(409, 'A selected original cannot be replaced with a reference link');
  let url: URL;
  try { url = new URL(i.fileUrl); } catch { throw new StaffOperationError(400, 'Use an absolute HTTP(S) link or upload the original'); }
  // PH interprets /objects/ as a storage key even inside an absolute URL. Never let
  // a reference link select a PH object, local path, or provider placement.
  if (!/^https?:\/\//i.test(i.fileUrl) || /[\s\\\x00-\x1f\x7f]/.test(i.fileUrl) || url.username || url.password || /^\/objects(?:\/|$)/i.test(url.pathname)) {
    throw new StaffOperationError(400, 'Expected an external HTTP(S) reference link without credentials');
  }
  if (isEpsArtwork(i.fileName, i.mimeType) || isEpsArtwork(i.originalFilename, i.mimeType) || /\.eps$/i.test(url.pathname)) throw new StaffOperationError(400, 'EPS artwork requires a canonical upload for content validation');
}

async function target(actor: StaffOperationActor, i: Link, tx?: StaffOperationTransaction) {
  validate(actor, i);
  return quoteArtworkScope({ quoteId: i.quoteId, lineItemId: i.lineItemId, organizationId: actor.organizationId }, tx, true);
}

async function insert(actor: StaffOperationActor, i: Link, tx: StaffOperationTransaction) {
  await target(actor, i, tx);
  const [row] = await tx.insert(quoteAttachments).values({ quoteId: i.quoteId, quoteLineItemId: i.lineItemId ?? null, organizationId: actor.organizationId,
    uploadedByUserId: actor.userId, uploadedByName: actor.email, fileName: i.fileName, originalFilename: i.originalFilename ?? i.fileName,
    fileUrl: i.fileUrl, description: i.description, fileSize: i.fileSize, mimeType: i.mimeType, fileRecordId: null, relativePath: null, storageProvider: null, bucket: null,
    checksum: null, thumbStatus: 'thumb_failed', thumbError: 'preview_unsupported: external link only', pageCountStatus: 'unknown',
    ...(i.lineItemId && { productionRole: 'artwork', productionQuantity: defaultNewProductionArtworkAllocation('artwork') }) }).returning();
  if (!row) throw new Error('Failed to attach reference link');
  return row;
}

export const quoteReferenceLink = defineStaffProtected({ id: 'documents.linkQuoteReference', version: '1', description: 'Record external link metadata on a quote or quote line. Does not upload, fetch, or verify any file bytes.', input,
  transports: [{ method: 'POST', path: '/api/quotes/:id/files' }, { method: 'POST', path: '/api/quotes/:quoteId/attachments' }, { method: 'POST', path: '/api/quotes/:quoteId/line-items/:lineItemId/files' }],
  available: () => true, authorize: () => {}, effects: ['Store the supplied link and descriptive metadata only. No canonical original, file digest or preview is created.'],
  async authorizeReceipt(actor, i, tx) { await quoteArtworkScope({ ...i, organizationId: actor.organizationId }, tx); },
  async preview(actor, i, tx) { const quote = await target(actor, i, tx); const details = { ...i, sourceKind: 'external_link_only', bytesVerified: false };
    return { summary: `Record link only: ${i.fileName} on quote ${i.quoteId}`, details, revision: createHash('sha256').update(JSON.stringify([quote, details])).digest('hex') }; },
  execute: insert,
});

// Parse the entire legacy body, not just selected fields: a link may never silently
// win over a buffer, upload session, selected document, target override, or file key.
export function recordNativeQuoteLink(registry: StaffOperationRegistry, actor: StaffOperationActor, scope: { quoteId: string; lineItemId?: string }, body: unknown, tx: StaffOperationTransaction) {
  const parsed = metadata.extend({ fileName: filename.optional() }).safeParse(body);
  if (!parsed.success || !(parsed.data.fileName || parsed.data.originalFilename)) throw new StaffOperationError(400, 'Invalid or ambiguous quote link metadata');
  return registry.execute(quoteReferenceLink.id, actor, { ...parsed.data, fileName: parsed.data.fileName ?? parsed.data.originalFilename, ...scope }, tx) as Promise<typeof quoteAttachments.$inferSelect>;
}
