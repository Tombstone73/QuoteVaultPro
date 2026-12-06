import { createHash } from 'node:crypto';
import { z } from 'zod';
import { assetLinks, assets, fileRecords, quoteAttachments } from '@shared/schema';
import { and, eq } from 'drizzle-orm';
import { quoteFileAccess } from '@shared/quoteFileAccess';
import { exactLegacyOriginalId, ownedCanonicalPlacement } from '../services/storage/legacyOriginalLocation';
import { hasCurrentStaffMembership } from './currentStaffMembership';
import { isEpsArtwork } from '@shared/artworkPreview';
import { defaultNewProductionArtworkAllocation } from '@shared/artworkAllocation';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';
import { linkCanonicalQuoteArtwork, quoteArtworkScope } from './quoteArtwork';
import { db } from '../db';

const id = z.string().regex(/^[\w-]{1,200}$/);
const filename = z.string().min(1).max(255).regex(/^[^:/\\?#\x00-\x1f\x7f]+$/);
const metadata = z.object({ fileName: filename, originalFilename: filename.optional(), fileUrl: z.string().min(1).max(2048),
  mimeType: z.string().max(100).regex(/^[\w.+-]+\/[\w.+-]+$/).nullish(), fileSize: z.number().int().min(0).max(2147483647).nullish(), description: z.string().max(2000).nullish() }).strict();
const input = metadata.extend({ quoteId: id, lineItemId: id.optional() });
type Link = z.infer<typeof input>;

function validate(actor: StaffOperationActor, i: Link) {
  if (actor.sourceContext?.activeAttachmentIds.length) throw new StaffOperationError(409, 'A selected original cannot be replaced with a reference link');
  if (!quoteFileAccess(i).referenceUrl) {
    throw new StaffOperationError(400, 'Expected an external HTTP(S) reference link without credentials');
  }
  if (isEpsArtwork(i.fileName, i.mimeType) || isEpsArtwork(i.originalFilename, i.mimeType) || /\.eps$/i.test(new URL(i.fileUrl).pathname)) throw new StaffOperationError(400, 'EPS artwork requires a canonical upload for content validation');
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
  if (i.lineItemId) {
    // Pair metadata by attachment ID, not filename/URL. Two equal URLs remain independently removable.
    await tx.insert(assets).values({ id:row.id, organizationId:actor.organizationId, fileName:row.fileName, mimeType:row.mimeType, sizeBytes:row.fileSize,
      fileRecordId:null, fileKey:null, previewStatus:'failed', previewError:'External link only' });
    await tx.insert(assetLinks).values({ organizationId:actor.organizationId, assetId:row.id, parentId:i.lineItemId, parentType:'quote_line_item', role:'primary' });
  }
  return row;
}

export const quoteReferenceLink = defineStaffProtected({ id: 'documents.linkQuoteReference', version: '2', description: 'Record external link metadata on a quote or quote line. Does not upload, fetch, or verify any file bytes.', input,
  transports: [{ method: 'POST', path: '/api/quotes/:id/files' }, { method: 'POST', path: '/api/quotes/:quoteId/attachments' }, { method: 'POST', path: '/api/quotes/:quoteId/line-items/:lineItemId/files' }],
  available: () => true, authorize: () => {}, effects: ['Store the supplied link and descriptive metadata only. No canonical original, file digest or preview is created.'],
  async authorizeReceipt(actor, i, tx) { await quoteArtworkScope({ ...i, organizationId: actor.organizationId }, tx); },
  async preview(actor, i, tx) { const quote = await target(actor, i, tx); const details = { ...i, sourceKind: 'external_link_only', bytesVerified: false,
    ...(i.lineItemId && {productionRole:'artwork',productionQuantity:defaultNewProductionArtworkAllocation('artwork'),assetRole:'primary'}) };
    return { summary: `Record link only: ${i.fileName} on quote ${i.quoteId}`, details, revision: createHash('sha256').update(JSON.stringify([quote, details])).digest('hex') }; },
  execute: insert,
});

const storedInput = input.omit({fileUrl:true}).extend({originalId:id});
async function storedOriginal(actor:StaffOperationActor,i:z.infer<typeof storedInput>,tx?:StaffOperationTransaction) {
  if (actor.sourceContext?.activeAttachmentIds.length) throw new StaffOperationError(409,'Cannot substitute a stored original for the selected document');
  await quoteArtworkScope({...i,organizationId:actor.organizationId},tx,true);
  if (!await hasCurrentStaffMembership(actor,tx)) throw new StaffOperationError(403,'Current staff access required');
  const placement=await ownedCanonicalPlacement(actor.organizationId,{originalId:i.originalId},tx);
  if (!placement) throw new StaffOperationError(404,'No unique accessible canonical original');
  const query=(tx??db).select().from(fileRecords).where(and(eq(fileRecords.organizationId,actor.organizationId),eq(fileRecords.id,i.originalId))).limit(1);
  const [file]=await (tx?query.for('share'):query);
  if (!file || !['stored_hot','stored_warm','stored_cold'].includes(file.lifecycleState)) throw new StaffOperationError(404,'Original unavailable');
  if ((i.originalFilename??i.fileName)!==file.originalFilename || (i.fileSize!=null && i.fileSize!==file.sizeBytes) || (i.mimeType && i.mimeType!==file.mimeType) || isEpsArtwork(file.originalFilename,file.mimeType) || isEpsArtwork(i.fileName,i.mimeType)) throw new StaffOperationError(409,'Original metadata differs or requires validated upload');
  return {file, placementRevision:createHash('sha256').update(JSON.stringify(placement)).digest('hex')};
}
export const linkStoredQuoteOriginal=defineStaffProtected({id:'documents.linkStoredQuoteOriginal',version:'2',description:'Link an existing tenant-owned stored original by ID; no copy or external retrieval.',input:storedInput,
  available:()=>true,authorize:()=>{},transports:quoteReferenceLink.transports,effects:['Reuse the stored original. Line artwork receives quantity one and a primary asset relationship.'],
  async authorizeReceipt(actor,i,tx){await quoteArtworkScope({...i,organizationId:actor.organizationId},tx);},
  async preview(actor,i,tx){const {file:f,placementRevision}=await storedOriginal(actor,i,tx);const details={...i,sourceKind:'canonical',filename:f.originalFilename,mimeType:f.mimeType,sizeBytes:f.sizeBytes,storedChecksum:f.checksum,bytesVerified:false};return {summary:`Link stored ${f.originalFilename}`,details,revision:createHash('sha256').update(JSON.stringify([details,placementRevision])).digest('hex')};},
  async execute(actor,i,tx){const {file}=await storedOriginal(actor,i,tx);return linkCanonicalQuoteArtwork(tx,{...i,organizationId:actor.organizationId,userId:actor.userId,userName:actor.email},file.id,{...file,bucket:null,storedFilename:null,extension:null});},
});

// Parse the entire legacy body, not just selected fields: a link may never silently
// win over a buffer, upload session, selected document, target override, or file key.
export async function recordNativeQuoteLink(registry: StaffOperationRegistry, actor: StaffOperationActor, scope: { quoteId: string; lineItemId?: string }, body: unknown, tx: StaffOperationTransaction) {
  const parsed = metadata.extend({ fileName: filename.optional() }).safeParse(body);
  if (!parsed.success || !(parsed.data.fileName || parsed.data.originalFilename)) throw new StaffOperationError(400, 'Invalid or ambiguous quote link metadata');
  if (!/^[a-z]+:/i.test(parsed.data.fileUrl)) {
    if (actor.sourceContext?.activeAttachmentIds.length) throw new StaffOperationError(409,'Cannot substitute a stored key for the selected original');
    await quoteArtworkScope({...scope,organizationId:actor.organizationId},tx,true);
    const key = parsed.data.fileUrl.replace(/^\/objects\//,'');
    const id = await exactLegacyOriginalId(actor.organizationId,{key},tx);
    if (!id) throw new StaffOperationError(400,'No unique owned original; use a staged upload');
    const {fileUrl,...fields}=parsed.data;
    return registry.execute(linkStoredQuoteOriginal.id,actor,{...fields,fileName:fields.fileName??fields.originalFilename,...scope,originalId:id},tx) as Promise<typeof quoteAttachments.$inferSelect>;
  }
  return registry.execute(quoteReferenceLink.id, actor, { ...parsed.data, fileName: parsed.data.fileName ?? parsed.data.originalFilename, ...scope }, tx) as Promise<typeof quoteAttachments.$inferSelect>;
}
