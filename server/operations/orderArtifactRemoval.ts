import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import { z } from 'zod';
import { assetLinks, assets, jobFiles, orderAttachments, orderAuditLog, orders } from '@shared/schema';
import { db } from '../db';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { reviewRemovalCleanup } from '../services/artwork/orderArtworkRemovalCleanup';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const input = z.object({ orderId: z.string().uuid(), attachmentId: z.string().uuid() }).strict();
type Input = z.infer<typeof input>;
async function scope(actor: StaffOperationActor, i: Input, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select({ id: orders.id }).from(orders).where(and(eq(orders.id,i.orderId),eq(orders.organizationId,actor.organizationId))).limit(1);
  if (!(await (tx ? q.for('update') : q)).length) throw new StaffOperationError(404,'Order not found');
}
async function removal(actor: StaffOperationActor, i: Input, unlinkAssets: boolean, tx?: StaffOperationTransaction) {
  const store = tx ?? db;
  const predicate = and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.id,i.attachmentId),isNull(orderAttachments.orderLineItemId));
  const q = store.select().from(orderAttachments).where(predicate).limit(1);
  const [row] = await (tx ? q.for('update') : q);
  if (!row) throw new StaffOperationError(404,'Order-level attachment not found');
  const file = row.fileRecordId;
  const duplicate = file && await store.select({id:orderAttachments.id}).from(orderAttachments).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.fileRecordId,file),ne(orderAttachments.id,row.id))).limit(1);
  // An order may have several attachments pointing at the same canonical original.
  const links = unlinkAssets && file && !duplicate?.length ? await store.select({id:assetLinks.id}).from(assetLinks)
    .innerJoin(assets,and(eq(assets.id,assetLinks.assetId),eq(assets.organizationId,actor.organizationId),eq(assets.fileRecordId,file)))
    .where(and(eq(assetLinks.organizationId,actor.organizationId),eq(assetLinks.parentType,'order'),eq(assetLinks.parentId,i.orderId),eq(assetLinks.role,'attachment'))).orderBy(assetLinks.id) : [];
  const linkIds = links.map(l=>l.id);
  const jobs = await store.select({ id: jobFiles.id, organizationId:jobFiles.organizationId, jobId:jobFiles.jobId }).from(jobFiles).where(eq(jobFiles.fileId,row.id)).orderBy(jobFiles.id);
  if (jobs.some(link => link.organizationId !== actor.organizationId)) throw new StaffOperationError(409,'Attachment relationships require staff reconciliation');
  const cleanup = file ? await reviewRemovalCleanup(actor.organizationId,file,linkIds,store) : null;
  const details = { ...i,fileName:row.fileName,fileRecordId:file,assetLinkIds:linkIds,jobLinkIds:jobs.map(link=>link.id),derivativeIds:cleanup?.derivativeIds ?? [],variantIds:cleanup?.variantIds ?? [] };
  return {predicate, row, details, cleanup, revision:fingerprint([row,details,cleanup?.revision])};
}
export function removeOrderArtifact(unlinkAssets:boolean) {
  return defineStaffProtected({ id: unlinkAssets ? 'documents.removeOrderAttachment' : 'documents.removeOrderFile', version:'1', input,
    description:'Remove an order-level file relationship. Retain shared or unverifiable storage.',
    transports:[{method:'DELETE',path:unlinkAssets?'/api/orders/:orderId/attachments/:attachmentId':'/api/orders/:orderId/files/:fileId'}],
    available:actor=>actor.permissions.includes('assistant.internal_staff'), authorize:scope,
    effects:['Remove the selected attachment and dependent job links; check canonical storage ownership after commit'],
    async preview(actor,i,tx){const t=await removal(actor,i,unlinkAssets,tx);return {summary:`Remove ${t.row.fileName} from the order`,details:t.details,revision:t.revision};},
    async execute(actor,i,tx){const t=await removal(actor,i,unlinkAssets,tx);
      if(t.details.assetLinkIds.length) await tx.delete(assetLinks).where(and(eq(assetLinks.organizationId,actor.organizationId),eq(assetLinks.parentId,i.orderId),inArray(assetLinks.id,t.details.assetLinkIds)));
      await tx.delete(orderAttachments).where(t.predicate);
      await tx.insert(orderAuditLog).values({orderId:i.orderId,userId:actor.userId,userName:actor.email,actionType:'file_deleted',note:`File removed: ${t.row.fileName}`,metadata:{fileId:t.row.id,fileName:t.row.fileName}});
      if(t.cleanup) afterOperationalCommit(t.cleanup.afterCommit);
      return {attachmentId:t.row.id,removed:true};
    },
  });
}
