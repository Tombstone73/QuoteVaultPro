import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { z } from 'zod';
import { assets, fileRecords, orderAttachments, orders, quoteAttachments, quoteLineItems, quotes } from '@shared/schema';
import { db } from '../db';
import { defineStaffRead, StaffOperationError, type StaffOperationActor } from './index';
import { createHmac, timingSafeEqual } from 'node:crypto';

// Replicas must share SESSION_SECRET, just as they do for browser sessions.
export function transferDigest(value: unknown) {
  const secret = process.env.SESSION_SECRET;
  if (!secret?.trim()) throw new StaffOperationError(503, 'File transfer signing unavailable');
  return createHmac('sha256', secret).update('staff-file-transfer:v1\0').update(JSON.stringify(value)).digest('hex');
}
export function validTransferDigest(actual: unknown, expected: string) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

const id = z.string().regex(/^[\w-]{1,128}$/);
const selection = z.object({ parentType: z.enum(['order', 'quote']), parentId: id, attachmentIds: z.array(id).min(1).max(100).optional() }).strict();
const unavailable = () => new StaffOperationError(404, 'Attachment selection unavailable');
const available = (actor: StaffOperationActor) => actor.permissions.includes('assistant.internal_staff');
export type ArchiveManifest = { files: Array<{ id:string; fileRecordId:string; filename:string }>; downloadName: string; selection: z.infer<typeof selection> };
export type AssetManifest = { asset: Pick<typeof assets.$inferSelect, 'id'|'fileRecordId'|'fileName'|'mimeType'>; authenticatedUrl: string };

export const selectedOriginals = defineStaffRead({ id: 'documents.selectedOriginals', description: 'Download the selected original attachments, or all attachments, of a single quote or order.', input: selection,
  transports: [{ method: 'POST', path: '/api/attachments/zip' }, { method: 'GET', path: '/api/attachments/zip/:handle' }], available, authorize: () => {},
  async read(actor, input) {
    const parent = input.parentType === 'order' ? orders : quotes;
    const [owner] = await db.select({ id: parent.id }).from(parent).where(and(eq(parent.id, input.parentId), eq(parent.organizationId, actor.organizationId))).limit(1);
    if (!owner) throw unavailable();
    const table = input.parentType === 'order' ? orderAttachments : quoteAttachments;
    const scope = input.parentType === 'order' ? eq(orderAttachments.orderId, input.parentId) : and(eq(quoteAttachments.organizationId, actor.organizationId),
      or(eq(quoteAttachments.quoteId, input.parentId), and(isNull(quoteAttachments.quoteId), inArray(quoteAttachments.quoteLineItemId,
        db.select({id:quoteLineItems.id}).from(quoteLineItems).where(eq(quoteLineItems.quoteId,input.parentId))))));
    const rows = await db.select({ id: table.id, fileRecordId: table.fileRecordId, filename: table.fileName, original: table.originalFilename }).from(table)
      .where(and(scope, input.attachmentIds ? inArray(table.id, input.attachmentIds) : undefined)).orderBy(table.createdAt, table.id);
    if (!rows.length || (input.attachmentIds && rows.length !== input.attachmentIds.length)) throw unavailable();
    const files = rows.map(r => {
      if (!r.fileRecordId) throw new StaffOperationError(409, 'An attachment has no canonical original');
      return { id: r.id, fileRecordId: r.fileRecordId, filename: r.original || r.filename };
    });
    return { files, downloadName: `${input.parentType}-${input.parentId}-attachments.zip`, selection: input };
  },
  projectForDispatch(actor, result) {
    const { selection: scope, files } = result as ArchiveManifest;
    const expires = Date.now() + 300_000;
    const revision = transferDigest(files);
    const handle = Buffer.from(JSON.stringify({ scope, expires, revision, signature: selectionSignature(actor, scope, revision, expires) })).toString('base64url');
    return { authenticatedUrl: `/api/attachments/zip/${handle}`, count: files.length };
  },
});

function selectionSignature(actor: StaffOperationActor, scope: z.infer<typeof selection>, files: unknown, expires: number) {
  return transferDigest(['selected-originals', actor.organizationId, actor.userId, scope, files, expires]);
}
export function decodeSelection(actor: StaffOperationActor, handle: string) {
  try {
    if (handle.length > 20000 || !/^[A-Za-z0-9_-]+$/.test(handle)) throw unavailable();
    const payload = Buffer.from(handle, 'base64url');
    if (payload.toString('base64url') !== handle) throw unavailable();
    const digest = z.string().regex(/^[a-f0-9]{64}$/);
    const parsed = z.object({ scope: selection, expires: z.number().int(), revision: digest, signature: digest }).strict().parse(JSON.parse(payload.toString()));
    if (JSON.stringify(parsed) !== payload.toString()) throw unavailable();
    if (parsed.expires <= Date.now() || !validTransferDigest(parsed.signature, selectionSignature(actor, parsed.scope, parsed.revision, parsed.expires))) throw unavailable();
    return parsed;
  } catch { throw unavailable(); }
}

export function assetTicket(actor: StaffOperationActor, asset: AssetManifest['asset'], variant: 'download'|'thumb', expires: number) {
  return transferDigest(['asset-transfer', actor.organizationId, actor.userId, asset.id, asset.fileRecordId, variant, expires]);
}
export const assetTransfer = defineStaffRead({ id: 'documents.assetTransfer', description: 'Open the authenticated original or thumbnail of a tenant asset by asset ID.',
  input: z.object({ assetId: id, variant: z.enum(['download','thumb']) }).strict(), available, authorize: () => {},
  transports: [{ method: 'GET', path: '/api/assets/:id/download' }, { method: 'GET', path: '/api/assets/:id/thumb' }, { method: 'GET', path: '/api/objects/download' }],
  async read(actor, { assetId, variant }) {
    const [asset] = await db.select({ id: assets.id, fileRecordId: assets.fileRecordId, fileName: assets.fileName, mimeType: assets.mimeType }).from(assets)
      .innerJoin(fileRecords, and(eq(fileRecords.id, assets.fileRecordId), eq(fileRecords.organizationId, actor.organizationId)))
      .where(and(eq(assets.id, assetId), eq(assets.organizationId, actor.organizationId))).limit(1);
    if (!asset?.fileRecordId) throw new StaffOperationError(404, 'Asset unavailable');
    const expires = Date.now() + 300_000;
    const params = new URLSearchParams({ assetId, variant, expires: String(expires), handle: assetTicket(actor, asset, variant, expires) });
    return { asset, authenticatedUrl: `/api/objects/download?${params}` };
  }, projectForDispatch(_actor, result) { const { authenticatedUrl } = result as { authenticatedUrl: string }; return { authenticatedUrl }; },
});
