import { and, desc, eq, isNull, or, notExists } from 'drizzle-orm';
import { z } from 'zod';
import { assets, assetLinks, auditLogs, quoteAttachmentPages, quoteAttachments, quoteLineItems, quotes } from '@shared/schema';
import { EPS_PREVIEW_UNSUPPORTED, isEpsArtwork, isVectorArtwork } from '@shared/artworkPreview';
import { isPortalFileCategory, normalizePortalFileCategory } from '@shared/portalFileVisibility';
import { defaultNewProductionArtworkAllocation } from '@shared/artworkAllocation';
import { db } from '../db';
import { createHash } from 'node:crypto';
import { quoteDownloadAccess, quoteFileAccess } from '@shared/quoteFileAccess';
import { getEffectiveWorkflowState, isQuoteLocked } from '@shared/quoteWorkflow';
import { assertArtworkHeaderNotExecutable } from '../services/artworkUploadValidation';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import type { StoredObjectDescriptor } from '../services/storage/adapters/StorageProviderAdapter';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

const id = z.string().regex(/^[\w-]{1,200}$/);
const input = z.object({ quoteId: id, lineItemId: id.optional(), sourceId: z.string().uuid(), description: z.string().max(2000).optional() }).strict();
type Target = { organizationId: string; quoteId: string; lineItemId?: string };

export async function quoteArtworkScope(t: Target, tx?: StaffOperationTransaction, editable = false) {
  const r = tx ?? db;
  const q = r.select({ id: quotes.id, quoteNumber: quotes.quoteNumber, status: quotes.status, validUntil: quotes.validUntil, convertedToOrderId: quotes.convertedToOrderId, conversionManifest: quotes.conversionManifest }).from(quotes)
    .where(and(eq(quotes.organizationId, t.organizationId), eq(quotes.id, t.quoteId))).limit(1);
  const [quote] = await (tx ? q.for('share') : q);
  if (!quote) throw new StaffOperationError(404, 'Quote not found');
  if (editable && (quote.conversionManifest || isQuoteLocked(getEffectiveWorkflowState(quote.status, quote.validUntil, !!quote.convertedToOrderId)))) throw new StaffOperationError(409, 'Quote is locked');
  if (t.lineItemId) {
    const l = r.select({ id: quoteLineItems.id }).from(quoteLineItems).where(and(eq(quoteLineItems.id, t.lineItemId), eq(quoteLineItems.quoteId, t.quoteId))).limit(1);
    if (!(await (tx ? l.for('share') : l)).length) throw new StaffOperationError(404, 'Line item not found');
  }
  return quote;
}

type Stored = Pick<StoredObjectDescriptor, 'originalFilename' | 'mimeType' | 'sizeBytes' | 'checksum' | 'bucket' | 'storedFilename' | 'extension'>;
type Row = typeof quoteAttachments.$inferInsert;
export async function linkCanonicalQuoteArtwork(tx: StaffOperationTransaction, target: Target & { userId?: string | null; userName?: string | null; description?: string | null; thumbStatus?: Row['thumbStatus']; pageCountStatus?: Row['pageCountStatus']; copyInstruction?: Pick<Row, 'side' | 'productionRole' | 'productionGroupId' | 'productionQuantity'> }, fileRecordId: string, f: Stored) {
  await quoteArtworkScope(target, tx, true);
  const { organizationId, quoteId, lineItemId } = target;
  const eps = isEpsArtwork(f.originalFilename, f.mimeType);
  const linePdf = lineItemId && !eps && (/pdf/i.test(f.mimeType) || /\.pdf$/i.test(f.originalFilename));
  const pageColumns = lineItemId && (await import('../db')).hasPageCountStatusColumn();
  const [row] = await tx.insert(quoteAttachments).values({ organizationId, quoteId, quoteLineItemId: lineItemId ?? null, fileRecordId,
    uploadedByUserId: target.userId, uploadedByName: target.userName, description: target.description || null, fileName: f.originalFilename, originalFilename: f.originalFilename,
    mimeType: f.mimeType, fileSize: f.sizeBytes, sizeBytes: f.sizeBytes, checksum: f.checksum, bucket: f.bucket ?? 'titan-private', storedFilename: f.storedFilename, extension: f.extension,
    thumbStatus: eps ? 'thumb_failed' : target.thumbStatus ?? (linePdf ? 'thumb_pending' : 'uploaded'), thumbError: eps ? EPS_PREVIEW_UNSUPPORTED : null,
    pageCountStatus: target.pageCountStatus ?? (pageColumns ? linePdf ? 'detecting' : 'unknown' : undefined),
    ...(lineItemId && { productionQuantity: defaultNewProductionArtworkAllocation('artwork'), productionRole: 'artwork' as const, ...target.copyInstruction }) }).returning();
  if (!row) throw new Error('Failed to link quote attachment');
  if (lineItemId) {
    const { assetRepository } = await import('../services/assets/AssetRepository');
    const asset = await assetRepository.createAsset(organizationId, { fileRecordId, fileName: f.originalFilename, mimeType: f.mimeType, sizeBytes: f.sizeBytes }, tx);
    await assetRepository.linkAsset(organizationId, asset.id, 'quote_line_item', lineItemId, target.copyInstruction?.productionRole === 'reference' ? 'reference' : 'primary', tx);
  }
  return row;
}

export const quoteArtworkUrl = (quoteId: string, lineId: string | null | undefined, fileId: string) => `/api/quotes/${encodeURIComponent(quoteId)}/${lineId ? `line-items/${encodeURIComponent(lineId)}/files` : 'attachments'}/${encodeURIComponent(fileId)}/download/proxy`;

const lineInput = z.object({ quoteId: id, lineItemId: id }).strict();
export async function quoteArchiveManifest(actor: StaffOperationActor, quoteId: string) {
  const quote=await quoteArtworkScope({quoteId,organizationId:actor.organizationId});
  const rows=await db.select({id:quoteAttachments.id,fileRecordId:quoteAttachments.fileRecordId,fileUrl:quoteAttachments.fileUrl,fileName:quoteAttachments.fileName,line:quoteAttachments.quoteLineItemId}).from(quoteAttachments)
    .where(and(eq(quoteAttachments.quoteId,quoteId),eq(quoteAttachments.organizationId,actor.organizationId))).orderBy(quoteAttachments.createdAt,quoteAttachments.id);
  const files=rows.flatMap(r=>quoteFileAccess(r).kind==='canonical' && r.fileRecordId ? [{id:r.id,fileRecordId:r.fileRecordId,filename:r.line?`line-item-${r.line}-${r.fileName}`:r.fileName}] : []);
  return {files,excluded:rows.length-files.length,downloadName:`Quote-${quote.quoteNumber ?? quoteId}-attachments.zip`};
}
export const quoteArtworkArchive = defineStaffRead({ id: 'documents.quoteArtworkArchive', description: 'Open the authenticated ZIP of attachments for one quote.', input: lineInput.pick({ quoteId: true }),
  transports: [{ method: 'GET', path: '/api/quotes/:quoteId/attachments.zip' }], available: () => true,
  authorize:()=>{}, async read(actor,i) {const manifest=await quoteArchiveManifest(actor,i.quoteId);return {fileCount:manifest.files.length,excluded:manifest.excluded,authenticatedUrl:manifest.files.length?`/api/quotes/${encodeURIComponent(i.quoteId)}/attachments.zip`:null};} });

export async function temporaryLineFiles(actor: StaffOperationActor, lineItemId: string, fileId?: string) {
  return db.select().from(quoteAttachments).where(and(eq(quoteAttachments.organizationId, actor.organizationId), eq(quoteAttachments.uploadedByUserId, actor.userId),
    isNull(quoteAttachments.quoteId), eq(quoteAttachments.quoteLineItemId, lineItemId), fileId ? eq(quoteAttachments.id, fileId) : undefined)).orderBy(desc(quoteAttachments.createdAt));
}
export const temporaryArtwork = defineStaffRead({ id: 'documents.temporaryQuoteLineFiles', description: 'List your own unattached draft-line files and authenticated download routes.', input: lineInput.pick({ lineItemId: true }),
  transports: [{ method: 'GET', path: '/api/line-items/:lineItemId/files' }, { method: 'GET', path: '/api/line-items/:lineItemId/files/:fileId/download' }], available: () => true, authorize: () => {},
  async read(actor, i) { return (await temporaryLineFiles(actor, i.lineItemId)).map(f => ({ attachmentId: f.id, fileName: f.fileName, mimeType: f.mimeType, authenticatedUrl: `/api/line-items/${encodeURIComponent(i.lineItemId)}/files/${encodeURIComponent(f.id)}/download` })); } });
type ArtworkRow = typeof quoteAttachments.$inferSelect;
type PageKeys = Pick<typeof quoteAttachmentPages.$inferSelect, 'thumbFileRecordId' | 'thumbKey' | 'previewFileRecordId' | 'previewKey'>;
const fileInput = z.object({ quoteId: id, attachmentId: id }).strict();
const thumbnailInput = fileInput.extend({ lineItemId: id });
export const quoteFileLinks = defineStaffRead({ id: 'documents.quoteFileLinks', description: 'Open authenticated download and preview routes for a specific quote or line file.',
  input: fileInput.extend({ lineItemId: id.optional() }), available: () => true, authorize: () => {},
  transports: [{ method: 'GET', path: '/api/quotes/:quoteId/attachments/:attachmentId/download/proxy' },
    { method: 'GET', path: '/api/quotes/:quoteId/line-items/:lineItemId/files/:fileId/download' }, { method: 'GET', path: '/api/quotes/:quoteId/line-items/:lineItemId/files/:fileId/download/proxy' },
    { method: 'GET', path: '/api/quotes/:quoteId/line-items/:lineItemId/files/:fileId/assets' }],
  async read(actor, i) { const { row } = await scopedArtwork({ ...i, organizationId: actor.organizationId });
    return { attachmentId: row.id, fileName: row.fileName, mimeType: row.mimeType, thumbStatus: row.thumbStatus, ...quoteDownloadAccess(row, quoteArtworkUrl(i.quoteId, i.lineItemId, row.id)),
      ...(i.lineItemId && row.fileRecordId && { assetsUrl: `/api/quotes/${encodeURIComponent(i.quoteId)}/line-items/${encodeURIComponent(i.lineItemId)}/files/${encodeURIComponent(row.id)}/assets` }) }; },
});
async function thumbnailTarget(actor: StaffOperationActor, i: z.infer<typeof thumbnailInput>, tx?: StaffOperationTransaction) {
  const { row, predicate } = await scopedArtwork({ ...i, organizationId: actor.organizationId }, tx);
  if (quoteFileAccess(row).kind !== 'canonical') throw new StaffOperationError(400,'Thumbnail generation requires a canonical original');
  const module = await import('../services/thumbnailGenerator');
  if (!module.isThumbnailGenerationEnabled() || !await module.ensureSharp()) throw new StaffOperationError(503, 'Thumbnail generation temporarily unavailable');
  const name = row.originalFilename || row.fileName;
  const vector = isVectorArtwork(name, row.mimeType);
  if (row.mimeType === 'application/pdf' && !vector) throw new StaffOperationError(501, 'PDF thumbnails are disabled');
  if (!module.isSupportedImageType(row.mimeType, name) && !(vector && !row.thumbError?.startsWith('preview_unsupported'))) throw new StaffOperationError(400, 'Unsupported file type for thumbnail generation');
  const original = row.fileRecordId ? await (await import('../services/storage/CanonicalFileReadResolver')).canonicalFileReadResolver.resolveOriginal(row.fileRecordId) : null;
  const key = original?.objectKey ?? original?.localPathRef;
  const provider = original?.providerType === 'local_filesystem' ? 'local' : original?.providerType ?? row.storageProvider;
  if (!key || !provider || /^https?:\/\//i.test(key)) throw new StaffOperationError(400, 'Attachment missing required storage information');
  return { row, name, predicate, key, provider, module };
}
export const quoteThumbnail = defineStaffProtected({ id: 'documents.generateQuoteLineThumbnail', version: '1', input: thumbnailInput, description: 'Generate thumbnails for supported quote line artwork.',
  transports: [{ method: 'POST', path: '/api/quotes/:quoteId/line-items/:lineItemId/files/:fileId/generate-thumbnails' }], available: () => true, authorize: () => {}, effects: ['Mark the file pending and queue thumbnail generation after commit'],
  async preview(actor, i, tx) { const { row, name, key, provider } = await thumbnailTarget(actor, i, tx); const details = { ...i, fileName: name, fileRecordId: row.fileRecordId, status: row.thumbStatus };
    return { summary: `Generate thumbnails for ${name}`, details, revision: createHash('sha256').update(JSON.stringify([row, key, provider])).digest('hex') }; },
  async execute(actor, i, tx) { const t = await thumbnailTarget(actor, i, tx);
    await tx.update(quoteAttachments).set({ thumbStatus: 'thumb_pending', thumbError: null, updatedAt: new Date() }).where(t.predicate);
    afterOperationalCommit(async () => { void t.module.generateImageDerivatives(t.row.id, 'quote', t.key, t.row.mimeType, t.provider, actor.organizationId, t.name).catch(e => console.error('[QuoteArtwork] Thumbnail generation failed', e)); });
    return { attachmentId: t.row.id, queued: true }; },
});

const visibilityInput = fileInput.extend({ customerVisible: z.boolean(), portalFileCategory: z.string().trim().max(200).nullish(), portalDisplayName: z.string().trim().max(500).nullish(), portalDescription: z.string().trim().max(2000).nullish() });
function visibilityPatch(i: z.infer<typeof visibilityInput>) {
  return { customerVisible: i.customerVisible, portalFileCategory: i.customerVisible ? normalizePortalFileCategory(i.portalFileCategory) : i.portalFileCategory && isPortalFileCategory(i.portalFileCategory) ? i.portalFileCategory : null,
    portalDisplayName: i.portalDisplayName || null, portalDescription: i.portalDescription || null };
}
export async function applyQuoteVisibility(actor: StaffOperationActor, i: z.infer<typeof visibilityInput>, tx: StaffOperationTransaction) {
  const { row, predicate } = await scopedArtwork({ ...i, organizationId: actor.organizationId }, tx);
  const patch = visibilityPatch(i);
  const [updated] = await tx.update(quoteAttachments).set({ ...patch, portalVisibilityUpdatedAt: new Date(), portalVisibilityUpdatedBy: actor.userId, updatedAt: new Date() }).where(predicate).returning();
  await tx.insert(auditLogs).values({ organizationId: actor.organizationId, userId: actor.userId, userName: actor.email, actionType: 'portal_file_visibility.updated', entityType: 'quote_attachment', entityId: row.id, entityName: row.originalFilename || row.fileName,
    description: patch.customerVisible ? 'Quote attachment marked visible in the customer portal.' : 'Quote attachment hidden from the customer portal.',
    oldValues: { customerVisible: row.customerVisible, portalFileCategory: row.portalFileCategory, portalDisplayName: row.portalDisplayName, portalDescription: row.portalDescription }, newValues: patch, ipAddress: actor.ipAddress, userAgent: actor.userAgent });
  return updated;
}
export const quoteVisibility = defineStaffProtected({ id: 'documents.quoteAttachmentVisibility', version: '1', input: visibilityInput, description: 'Change visibility and display metadata of a quote-level attachment in the customer portal.',
  transports: [{ method: 'PATCH', path: '/api/quotes/:quoteId/attachments/:attachmentId/portal-visibility' }], available: () => true, authorize: () => {}, effects: ['Change customer portal visibility and record an audit entry'],
  async preview(actor, i, tx) { const { row } = await scopedArtwork({ ...i, organizationId: actor.organizationId }, tx); const details = { ...i, ...visibilityPatch(i), fileName: row.fileName, wasVisible: row.customerVisible };
    return { summary: `${i.customerVisible ? 'Show' : 'Hide'} ${row.fileName} in the customer portal`, details, revision: createHash('sha256').update(JSON.stringify(row)).digest('hex') }; },
  async execute(actor, i, tx) { const row = await applyQuoteVisibility(actor, i, tx); return { attachmentId: row.id, customerVisible: row.customerVisible }; },
});
export async function scopedArtwork(t: Target & { attachmentId: string }, tx?: StaffOperationTransaction, editable = false) {
  await quoteArtworkScope(t, tx, editable);
  const predicate = and(eq(quoteAttachments.organizationId, t.organizationId), eq(quoteAttachments.id, t.attachmentId),
    t.lineItemId ? or(isNull(quoteAttachments.quoteId), eq(quoteAttachments.quoteId, t.quoteId)) : eq(quoteAttachments.quoteId, t.quoteId),
    t.lineItemId ? eq(quoteAttachments.quoteLineItemId, t.lineItemId) : isNull(quoteAttachments.quoteLineItemId));
  const query = (tx ?? db).select().from(quoteAttachments).where(predicate).limit(1);
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw new StaffOperationError(404, 'Attachment not found');
  return { row, predicate };
}

export function removeQuoteArtwork(line: boolean, cleanup: (t: Target, row: ArtworkRow, pages: PageKeys[]) => Promise<unknown>) {
  return defineStaffProtected({ id: line ? 'documents.removeQuoteLineArtwork' : 'documents.removeQuoteAttachment', version: '1', description: 'Remove the selected quote attachment and clean up unreferenced storage.',
    input: line ? fileInput.extend({ lineItemId: id }) : fileInput,
    transports: line ? [{ method: 'DELETE', path: '/api/quotes/:quoteId/line-items/:lineItemId/files/:fileId' }] : [{ method: 'DELETE', path: '/api/quotes/:quoteId/attachments/:attachmentId' }, { method: 'DELETE', path: '/api/quotes/:id/files/:fileId' }],
    effects: ['Remove the native attachment link; perform guarded cleanup after commit'], available: () => true, authorize: () => {},
    async authorizeReceipt(actor, i, tx) { await quoteArtworkScope({ ...i, organizationId: actor.organizationId }, tx); },
    async preview(actor, i, tx) { const { row } = await scopedArtwork({ ...i, organizationId: actor.organizationId }, tx, true);
      const details = { ...i, fileRecordId: row.fileRecordId, fileName: row.fileName, sizeBytes: row.sizeBytes, checksum: row.checksum };
      return { summary: `Remove ${row.fileName} from quote ${i.quoteId}`, details, revision: createHash('sha256').update(JSON.stringify(row)).digest('hex') }; },
    async execute(actor, i, tx) { const target = { ...i, organizationId: actor.organizationId }; const { row, predicate } = await scopedArtwork(target, tx, true);
      const pages = (await import('../db')).hasQuoteAttachmentPagesTable() === true ? await tx.select({ thumbFileRecordId: quoteAttachmentPages.thumbFileRecordId, thumbKey: quoteAttachmentPages.thumbKey, previewFileRecordId: quoteAttachmentPages.previewFileRecordId, previewKey: quoteAttachmentPages.previewKey }).from(quoteAttachmentPages).where(and(eq(quoteAttachmentPages.organizationId, actor.organizationId), eq(quoteAttachmentPages.attachmentId, row.id))) : [];
      await tx.delete(quoteAttachments).where(predicate);
      if ('lineItemId' in i && typeof i.lineItemId === 'string' && quoteFileAccess(row).kind === 'external_link_only') {
        await tx.delete(assetLinks).where(and(eq(assetLinks.organizationId,actor.organizationId),eq(assetLinks.parentType,'quote_line_item'),eq(assetLinks.parentId,i.lineItemId),eq(assetLinks.assetId,row.id)));
        await tx.delete(assets).where(and(eq(assets.organizationId,actor.organizationId),eq(assets.id,row.id),isNull(assets.fileRecordId),isNull(assets.fileKey),notExists(tx.select({id:assetLinks.id}).from(assetLinks).where(eq(assetLinks.assetId,assets.id)))));
      }
      if (quoteFileAccess(row).kind !== 'external_link_only') afterOperationalCommit(async () => { await cleanup(target, row, pages); });
      return { attachmentId: row.id, removed: true }; },
  });
}
export async function listLineArtwork(t: Target & { lineItemId: string }) {
  await quoteArtworkScope(t);
  const files = await db.select().from(quoteAttachments).where(and(eq(quoteAttachments.organizationId, t.organizationId), eq(quoteAttachments.quoteLineItemId, t.lineItemId),
    or(eq(quoteAttachments.quoteId, t.quoteId), isNull(quoteAttachments.quoteId)))).orderBy(desc(quoteAttachments.createdAt));
  const { assetRepository } = await import('../services/assets/AssetRepository');
  const linked = await assetRepository.listAssetsForParent(t.organizationId, 'quote_line_item', t.lineItemId);
  return { files, linkedAssets: linked.filter(asset => asset.organizationId === t.organizationId) };
}
export const lineArtwork = defineStaffRead({ id: 'documents.quoteLineArtwork', description: 'List artwork on a quote line with its allocation and authenticated download and asset links.',
  input: lineInput, transports: [{ method: 'GET', path: '/api/quotes/:quoteId/line-items/:lineItemId/files' }], available: () => true, authorize: () => {},
  async read(actor, i) { const { files, linkedAssets } = await listLineArtwork({ ...i, organizationId: actor.organizationId });
    return { files: files.map(f => ({ attachmentId: f.id, fileName: f.fileName, mimeType: f.mimeType, role: f.productionRole, side: f.side, quantity: f.productionQuantity,
      groupId: f.productionGroupId, thumbStatus: f.thumbStatus, ...quoteDownloadAccess(f, quoteArtworkUrl(i.quoteId, i.lineItemId, f.id)),
      assetsUrl: f.fileRecordId ? `/api/quotes/${encodeURIComponent(i.quoteId)}/line-items/${encodeURIComponent(i.lineItemId)}/files/${encodeURIComponent(f.id)}/assets` : null })),
      assets: linkedAssets.map(f => ({ assetId: f.id, fileName: f.fileName, role: f.role, ...quoteDownloadAccess({fileRecordId:f.fileRecordId,fileUrl:files.find(row=>row.id===f.id)?.fileUrl ?? f.fileKey}, `/api/assets/${encodeURIComponent(f.id)}/download`) })) }; },
});

const allocationInput = lineInput.extend({ attachmentId: id, role: z.enum(['artwork', 'reference']), productionQuantity: z.number().int().positive().nullable(), productionGroupId: z.string().trim().min(1).max(200).nullable() });
async function allocationRow(actor: StaffOperationActor, i: z.infer<typeof allocationInput>, tx?: StaffOperationTransaction) {
  if (i.role === 'reference' && (i.productionQuantity !== null || i.productionGroupId !== null)) throw new StaffOperationError(400, 'Reference artwork cannot have a production allocation');
  await quoteArtworkScope({ ...i, organizationId: actor.organizationId }, tx, true);
  const predicate = and(eq(quoteAttachments.organizationId, actor.organizationId), eq(quoteAttachments.quoteId, i.quoteId), eq(quoteAttachments.quoteLineItemId, i.lineItemId), eq(quoteAttachments.id, i.attachmentId));
  const query = (tx ?? db).select().from(quoteAttachments).where(predicate).limit(1);
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw new StaffOperationError(404, 'Quote artwork attachment not found');
  return { row, predicate };
}
export async function allocateQuoteArtwork(tx: StaffOperationTransaction, actor: StaffOperationActor, i: z.infer<typeof allocationInput>) {
  const { predicate } = await allocationRow(actor, i, tx);
  const [row] = await tx.update(quoteAttachments).set({ productionRole: i.role, productionQuantity: i.productionQuantity, productionGroupId: i.productionGroupId, updatedAt: new Date() }).where(predicate).returning();
  return row;
}
export const allocateArtwork = defineStaffProtected({ id: 'documents.allocateQuoteArtwork', version: '1', input: allocationInput, description: 'Set the role, production quantity and group for quote line artwork.',
  transports: [{ method: 'PATCH', path: '/api/quotes/:quoteId/line-items/:lineItemId/attachments/:attachmentId/artwork-allocation' }], available: () => true, authorize: () => {}, effects: ['Update the line artwork allocation'],
  async preview(actor, i, tx) { const { row } = await allocationRow(actor, i, tx); const details = { ...i, fileName: row.fileName, previousRole: row.productionRole, previousQuantity: row.productionQuantity, previousGroup: row.productionGroupId, fileRecordId: row.fileRecordId, checksum: row.checksum };
    return { summary: `Set allocation for ${row.fileName}`, revision: JSON.stringify([row.updatedAt, details]), details }; },
  async execute(actor, i, tx) { const row = await allocateQuoteArtwork(tx, actor, i); return { attachmentId: row.id, ...quoteDownloadAccess(row,quoteArtworkUrl(i.quoteId, i.lineItemId, row.id)) }; },
});

async function reviewedOriginal(actor: StaffOperationActor, sourceId: string, tx?: StaffOperationTransaction) {
  if (!actor.sourceContext?.activeAttachmentIds.includes(sourceId)) throw new StaffOperationError(409, 'Select a current document');
  const { readCurrentDocumentOriginal } = await import('../services/purchasing/currentDocumentOriginal');
  const f = await readCurrentDocumentOriginal(actor, sourceId, tx);
  if (!('fileRecordId' in f) || typeof f.fileRecordId !== 'string') throw new StaffOperationError(409, 'Canonical original unavailable');
  if (!/^[^:/\\?#\x00-\x1f]{1,255}$/.test(f.fileName) || !f.bytes.length) throw new StaffOperationError(400, 'Invalid quote original');
  assertArtworkHeaderNotExecutable(f.fileName, f.mimeType, f.bytes);
  return { fileRecordId: f.fileRecordId, originalFilename: f.fileName, mimeType: f.mimeType, sizeBytes: f.bytes.length, checksum: f.sha256 };
}

// GO re-previews under lock and compares the persisted review before execute.
// Consume that transaction's exact source, rather than reading mutable object bytes a third time.
const approvedSource = new WeakMap<StaffOperationTransaction, { binding: string; source: Awaited<ReturnType<typeof reviewedOriginal>> }>();
const binding = (actor: StaffOperationActor, i: z.infer<typeof input>) => JSON.stringify([actor.organizationId, actor.userId, actor.sourceContext?.conversationId, i]);

export const attachQuoteArtwork = defineStaffProtected({ id: 'documents.attachQuoteArtwork', version: '1', description: 'Attach the selected original document to a quote or quote line item.', input,
  transports: [{ method: 'POST', path: '/api/quotes/:quoteId/attachments' }, { method: 'POST', path: '/api/quotes/:id/files' }, { method: 'POST', path: '/api/quotes/:quoteId/line-items/:lineItemId/files' }],
  effects: ['Link the reviewed original to the quote; line artwork also receives a primary asset link'], available: () => true,
  async authorize(actor, i, tx) { await quoteArtworkScope({ organizationId: actor.organizationId, ...i }, tx, true); },
  async authorizeReceipt(actor, i, tx) { await quoteArtworkScope({ organizationId: actor.organizationId, ...i }, tx); },
  async preview(actor, i, tx) { const source = await reviewedOriginal(actor, i.sourceId, tx); const details = { ...i, ...source, sha256: source.checksum };
    if (tx) approvedSource.set(tx, { binding: binding(actor, i), source });
    return { summary: `Attach ${source.originalFilename} to ${i.lineItemId ? 'quote line' : 'quote'} ${i.lineItemId ?? i.quoteId}`, revision: JSON.stringify(details), details }; },
  async execute(actor, i, tx) { const pinned = approvedSource.get(tx); approvedSource.delete(tx);
    if (!pinned || pinned.binding !== binding(actor, i)) throw new StaffOperationError(409, 'Review this original in the current transaction');
    const f = pinned.source;
    const row = await linkCanonicalQuoteArtwork(tx, { ...i, organizationId: actor.organizationId, userId: actor.userId, userName: actor.email }, f.fileRecordId, { ...f, storedFilename: null, extension: null, bucket: null });
    afterOperationalCommit(async () => { const { triggerThumbnailGenerationForAttachment } = await import('../workers/thumbnailWorker'); triggerThumbnailGenerationForAttachment({ attachmentType: 'quote', attachmentId: row.id, reason: 'quote-attachment-upload' }); });
    return { attachmentId: row.id, authenticatedUrl: quoteArtworkUrl(i.quoteId, i.lineItemId, row.id) }; },
});
