import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { quoteAttachments as a, quotes } from '@shared/schema';
import { db } from '../db';
import { quoteArtworkUrl } from './quoteArtwork';
import { quoteDownloadAccess } from '@shared/quoteFileAccess';
import { promoteCustomerUpload, reviewCustomerUpload } from '../services/customerUploadReview.service';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';

const target = z.object({ quoteId: z.string().regex(/^[\w-]{1,200}$/), attachmentId: z.string().regex(/^[\w-]{1,200}$/) }).strict();
export const customerUploadReviewSchema = z.object({ status: z.enum(['accepted', 'rejected']), reviewNote: z.string().trim().max(2000).nullish() });
export const customerUploadPromotionSchema = z.object({ promotion: z.literal('reference'), confirmPromotion: z.literal(true) });
type Target = z.infer<typeof target>;

export async function listQuoteAttachments(organizationId: string, quoteId: string, includeLineItems: boolean) {
  const [quote] = await db.select({ id: quotes.id }).from(quotes).where(and(eq(quotes.id, quoteId), eq(quotes.organizationId, organizationId))).limit(1);
  if (!quote) throw new StaffOperationError(404, 'Quote not found');
  return db.select().from(a).where(and(eq(a.quoteId, quoteId), eq(a.organizationId, organizationId), includeLineItems ? undefined : isNull(a.quoteLineItemId))).orderBy(desc(a.createdAt));
}
export const quoteDocuments = defineStaffRead({ id: 'documents.quoteAttachments', description: 'List current quote attachments, review state, and authenticated quote-level download handles.',
  transports: [{ method: 'GET', path: '/api/quotes/:quoteId/attachments' }, { method: 'GET', path: '/api/quotes/:id/files' }], input: target.pick({ quoteId: true }).extend({ includeLineItems: z.boolean().default(false) }),
  available: () => true, authorize: () => {}, async read(actor, { quoteId, includeLineItems }) {
    const files = await listQuoteAttachments(actor.organizationId, quoteId, includeLineItems);
    return files.map(f => ({ attachmentId: f.id, quoteLineItemId: f.quoteLineItemId, fileName: f.fileName, mimeType: f.mimeType,
      category: f.portalFileCategory, status: f.customerUploadReviewStatus, promotion: f.customerUploadPromotionType,
      ...quoteDownloadAccess(f, quoteArtworkUrl(quoteId, f.quoteLineItemId, f.id)) }));
  },
});

async function load(actor: StaffOperationActor, input: Target, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ attachmentId: a.id, quoteId: a.quoteId, fileRecordId: a.fileRecordId, fileName: a.fileName,
    updatedAt: a.updatedAt, status: a.customerUploadReviewStatus, promotion: a.customerUploadPromotionType }).from(a)
    .innerJoin(quotes, and(eq(quotes.id, a.quoteId), eq(quotes.organizationId, actor.organizationId)))
    .where(and(eq(a.organizationId, actor.organizationId), eq(a.quoteId, input.quoteId), eq(a.id, input.attachmentId),
      isNull(a.quoteLineItemId), eq(a.portalFileCategory, 'customer_upload'))).limit(1);
  const [row] = await (tx ? query.for('update', { of: a }) : query);
  if (!row) throw new StaffOperationError(404, 'Customer upload not found');
  return row;
}
const common = { available: () => true, authorize: async (actor: StaffOperationActor, input: Target, tx?: StaffOperationTransaction) => { await load(actor, input, tx); }, version: '1' };
function request(actor: StaffOperationActor, input: Target) {
  return { organizationId: actor.organizationId, entityType: 'quote' as const, entityId: input.quoteId, attachmentId: input.attachmentId,
    actorUserId: actor.userId, actorUserName: actor.email ?? null, ipAddress: actor.ipAddress, userAgent: actor.userAgent };
}
export const reviewQuoteUpload = defineStaffProtected({ ...common, id: 'documents.reviewQuoteUpload', description: 'Accept or reject a pending customer upload for a quote without promoting it.',
  transports: [{ method: 'POST', path: '/api/quotes/:quoteId/attachments/:attachmentId/customer-upload-review' }], input: target.extend(customerUploadReviewSchema.shape),
  effects: ['Record the upload review decision, reviewer and audit entry'],
  async preview(actor, input, tx) {
    const row = await load(actor, input, tx);
    if (row.status !== 'pending_review') throw new StaffOperationError(409, 'This upload is no longer pending review');
    return { summary: `Mark ${row.fileName} as ${input.status}`, revision: JSON.stringify(row), details: { ...row, nextStatus: input.status, reviewNote: input.reviewNote ?? null } };
  },
  async execute(actor, input, tx) {
    const row = await reviewCustomerUpload({ ...request(actor, input), status: input.status, reviewNote: input.reviewNote }, tx);
    return { attachmentId: row.id, status: row.customerUploadReviewStatus };
  },
});
export const promoteQuoteUpload = defineStaffProtected({ ...common, id: 'documents.promoteQuoteUpload', description: 'Promote an accepted quote upload to approved reference only.',
  transports: [{ method: 'POST', path: '/api/quotes/:quoteId/attachments/:attachmentId/customer-upload-promotion' }], input: target.extend(customerUploadPromotionSchema.shape),
  effects: ['Mark this upload as an approved reference and record the promotion'],
  async preview(actor, input, tx) {
    const row = await load(actor, input, tx);
    if (row.status !== 'accepted' || row.promotion) throw new StaffOperationError(409, 'Only accepted, unpromoted uploads can be promoted');
    return { summary: `Promote ${row.fileName} to approved reference`, revision: JSON.stringify(row), details: { ...row, nextPromotion: input.promotion } };
  },
  async execute(actor, input, tx) {
    const row = await promoteCustomerUpload({ ...request(actor, input), promotion: input.promotion }, tx);
    return { attachmentId: row.id, promotion: row.customerUploadPromotionType };
  },
});
