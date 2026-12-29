import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { jobs, jobFiles, orderAttachments, orderLineItems, orders, assets, assetLinks } from '@shared/schema';
import { db } from '../db';
import { storage } from '../storage';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';
import { mcpPage } from '../services/mcp/readPage';

const id = z.string().uuid();
const orderInput = z.object({ orderId: id }).strict();
const jobInput = z.object({ jobId: id }).strict();
const available = (actor: StaffOperationActor) => actor.permissions.includes('assistant.internal_staff');
async function orderScope(actor: StaffOperationActor, { orderId }: { orderId: string }) {
  const [row] = await db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, orderId), eq(orders.organizationId, actor.organizationId))).limit(1);
  if (!row) throw new StaffOperationError(404, 'Order not found');
}

export const artworkSummary = defineStaffRead({ id: 'documents.orderArtworkSummary', description: 'Inspect primary front and back artwork and other order artwork.',
  mcpRead: { project(result) {
    const { front, back, other } = result as { front: unknown; back: unknown; other: unknown[] };
    return { front, back, other: other.slice(0, 50), otherCount: other.length };
  } },
  transports: [{ method: 'GET', path: '/api/orders/:id/artwork-summary' }], input: orderInput, available, authorize: orderScope, pureReadFields: { orderId: 'uuid' },
  read: (_actor, i) => storage.getOrderArtworkSummary(i.orderId),
  projectForDispatch(_actor, result) {
    type Summary = Awaited<ReturnType<typeof storage.getOrderArtworkSummary>>;
    const { front, back, other } = result as Summary;
    const project = (row: Summary['front']) => row ? { attachmentId: row.id, orderId: row.orderId, fileName: row.fileName, mimeType: row.mimeType, side: row.side, isPrimary: row.isPrimary } : null;
    return { front: project(front), back: project(back), other: other.map(project) };
  },
});
export const orderArchive = defineStaffRead({ id: 'documents.orderAttachmentsArchive', description: 'Open the authenticated order attachment ZIP.',
  transports: [{ method: 'GET', path: '/api/orders/:orderId/attachments.zip' }], input: orderInput, available, authorize: orderScope, pureReadFields: { orderId: 'uuid' },
  async read(actor, { orderId }) {
    const [order] = await db.select({ number: orders.orderNumber }).from(orders).where(and(eq(orders.id, orderId), eq(orders.organizationId, actor.organizationId))).limit(1);
    if (!order) throw new StaffOperationError(404, 'Order not found');
    const attachments = await db.select({ id: orderAttachments.id, fileRecordId: orderAttachments.fileRecordId, filename: orderAttachments.fileName, original: orderAttachments.originalFilename }).from(orderAttachments).where(eq(orderAttachments.orderId, orderId)).orderBy(orderAttachments.createdAt, orderAttachments.id);
    const linked = await db.selectDistinct({ id: assets.id, fileRecordId: assets.fileRecordId, filename: assets.fileName }).from(assetLinks)
      .innerJoin(orderLineItems, and(eq(orderLineItems.id, assetLinks.parentId), eq(orderLineItems.orderId, orderId)))
      .innerJoin(assets, and(eq(assets.id, assetLinks.assetId), eq(assets.organizationId, actor.organizationId)))
      .where(and(eq(assetLinks.organizationId, actor.organizationId), eq(assetLinks.parentType, 'order_line_item'))).orderBy(assets.id);
    const files = [...attachments.map(r => ({ ...r, filename: r.original || r.filename })), ...linked].map(r => {
      if (!r.fileRecordId) throw new StaffOperationError(409, 'An archive member has no canonical file record');
      return { id: r.id, fileRecordId: r.fileRecordId, filename: r.filename };
    });
    return { downloadName: `Order-${order.number || orderId}-attachments.zip`, files, authenticatedUrl: `/api/orders/${orderId}/attachments.zip` };
  },
});

async function jobScope(actor: StaffOperationActor, { jobId }: { jobId: string }, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select({ orderId: orders.id, legacyOrderId: jobs.orderId }).from(jobs)
    .innerJoin(orderLineItems, eq(orderLineItems.id, jobs.orderLineItemId))
    .innerJoin(orders, and(eq(orders.id, orderLineItems.orderId), eq(orders.organizationId, actor.organizationId)))
    .where(and(eq(jobs.id, jobId), eq(jobs.organizationId, actor.organizationId))).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row || (row.legacyOrderId && row.legacyOrderId !== row.orderId)) throw new StaffOperationError(404, 'Job not found');
  return row.orderId;
}
export const jobFileList = defineStaffRead({ id: 'documents.jobFiles', description: 'List order files attached to a job, including their attachment and link identifiers.',
  mcpRead: mcpPage(jobInput, result => result as unknown[]),
  transports: [{ method: 'GET', path: '/api/jobs/:id/files' }], input: jobInput, available, authorize: () => {}, pureReadFields: { jobId: 'uuid' },
  async read(actor, i) {
    const orderId = await jobScope(actor, i);
    const rows = await db.select({ link: jobFiles, file: orderAttachments }).from(jobFiles)
      .innerJoin(orderAttachments, and(eq(orderAttachments.id, jobFiles.fileId), eq(orderAttachments.orderId, orderId)))
      .where(and(eq(jobFiles.organizationId, actor.organizationId), eq(jobFiles.jobId, i.jobId))).orderBy(desc(jobFiles.createdAt), jobFiles.id);
    return rows.map(({ link, file }) => ({ ...link, file }));
  },
  projectForDispatch(_actor, result) { return (result as (typeof jobFiles.$inferSelect & { file: typeof orderAttachments.$inferSelect })[]).map(r => ({ linkId: r.id, jobId: r.jobId, attachmentId: r.fileId, role: r.role, fileName: r.file.fileName })); },
});

const attach = jobInput.extend({ attachmentId: id, role: z.enum(['artwork', 'proof', 'reference', 'customer_po', 'setup', 'output', 'other']).default('artwork') });
async function attachmentTarget(actor: StaffOperationActor, i: z.infer<typeof attach>, tx?: StaffOperationTransaction) {
  const orderId = await jobScope(actor, i, tx);
  const q = (tx ?? db).select().from(orderAttachments).where(and(eq(orderAttachments.id, i.attachmentId), eq(orderAttachments.orderId, orderId))).limit(1);
  const [file] = await (tx ? q.for('share') : q);
  if (!file) throw new StaffOperationError(404, 'Order attachment not found');
  return file;
}
const authorizeJob = async (a: StaffOperationActor, i: { jobId: string }, tx?: StaffOperationTransaction) => { await jobScope(a, i, tx); };
export const attachJobFile = defineStaffProtected({ id: 'documents.attachJobFile', version: '1', description: 'Attach an existing file from the job\'s own order.',
  transports: [{ method: 'POST', path: '/api/jobs/:id/files' }], input: attach, available, authorize: authorizeJob, effects: ['Create a job file link without copying file bytes'],
  async preview(actor, i, tx) { const file = await attachmentTarget(actor, i, tx); return { summary: `Attach ${file.fileName} as ${i.role}`, details: { ...i, orderId: file.orderId, fileName: file.fileName }, revision: fingerprint(file) }; },
  async execute(actor, i, tx) { const file = await attachmentTarget(actor, i, tx); const [link] = await tx.insert(jobFiles).values({ organizationId: actor.organizationId, attachedByUserId: actor.userId, orderId: file.orderId, jobId: i.jobId, fileId: file.id, role: i.role }).returning(); return link; },
});
const detach = jobInput.extend({ linkId: id });
async function linkTarget(actor: StaffOperationActor, i: z.infer<typeof detach>, tx?: StaffOperationTransaction) {
  const orderId = await jobScope(actor, i, tx);
  const predicate = and(eq(jobFiles.id, i.linkId), eq(jobFiles.jobId, i.jobId), eq(jobFiles.organizationId, actor.organizationId));
  const q = (tx ?? db).select({ link: jobFiles, fileName: orderAttachments.fileName }).from(jobFiles)
    .innerJoin(orderAttachments, and(eq(orderAttachments.id, jobFiles.fileId), eq(orderAttachments.orderId, orderId))).where(predicate).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row) throw new StaffOperationError(404, 'Job file link not found');
  return { row, predicate };
}
export const detachJobFile = defineStaffProtected({ id: 'documents.detachJobFile', version: '1', description: 'Detach an order file from one job, retaining its stored contents.',
  transports: [{ method: 'DELETE', path: '/api/jobs/:jobId/files/:fileId' }], input: detach, available, authorize: authorizeJob, effects: ['Remove only the selected job file link'],
  async preview(actor, i, tx) { const { row } = await linkTarget(actor, i, tx); return { summary: `Detach ${row.fileName} from job`, details: { ...i, fileName: row.fileName, attachmentId: row.link.fileId, role: row.link.role }, revision: fingerprint(row) }; },
  async execute(actor, i, tx) { const { predicate } = await linkTarget(actor, i, tx); await tx.delete(jobFiles).where(predicate); return { linkId: i.linkId, detached: true }; },
});
