import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { aiConversations, aiMessages, aiMessageAttachments as uploads, fileRecords, storagePlacements } from '@shared/schema';
import { db } from '../../db';
import { StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { readArtworkFileForOrganization } from '../artwork/ArtworkFileAccessService';
import { readProcurementOriginal } from './vendorDocumentStage';

type SourceContext={conversationId:string;activeAttachmentIds:readonly string[]};
type SelectionOptions={allowPendingSelection?:boolean};
const stale=()=>new StaffOperationError(409,'The selected original is no longer current or available.');
export async function currentDocumentMetadata(actor:StaffOperationActor & {sourceContext?:SourceContext},id:string,tx?:StaffOperationTransaction,options:SelectionOptions={}) {
  const ctx=actor.sourceContext;
  // A turn with an explicit selected document cannot substitute a different staged original.
   if(!ctx?.activeAttachmentIds.length) throw stale();
  if(!ctx.activeAttachmentIds.includes(id)) throw stale();
  const q=tx??db;
  if(tx) await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ctx.conversationId}))`);
  const where=and(eq(uploads.orgId,actor.organizationId),eq(uploads.uploadedByUserId,actor.userId),eq(uploads.conversationId,ctx.conversationId));
  const query=q.select({attachment:uploads,file:fileRecords}).from(uploads).innerJoin(aiConversations,and(eq(aiConversations.id,uploads.conversationId),eq(aiConversations.orgId,actor.organizationId),eq(aiConversations.userId,actor.userId),eq(aiConversations.status,'active')))
    .innerJoin(fileRecords,and(eq(fileRecords.id,uploads.fileRecordId),eq(fileRecords.organizationId,actor.organizationId),inArray(fileRecords.lifecycleState,['stored_hot','stored_warm','stored_cold'])))
    .innerJoin(storagePlacements,and(eq(storagePlacements.fileRecordId,fileRecords.id),eq(storagePlacements.placementRole,'canonical'),eq(storagePlacements.placementState,'active')))
    .where(and(where,eq(uploads.id,id),isNull(uploads.removedAt))).limit(1);
  const [row]=await (tx?query.for('share'):query);
  if(!row||row.file.mimeType!==row.attachment.mimeType||row.file.sizeBytes!==row.attachment.sizeBytes||row.file.originalFilename!==row.attachment.originalFilename||row.file.sizeBytes>10485760) throw stale();
  // On a new turn the attachment is still pending; on GO it must already be bound
  // to the latest upload-bearing user message. Removal must not uncover an older file.
  if((tx && !options.allowPendingSelection) || row.attachment.messageId){
    const [latest]=await q.select({id:aiMessages.id}).from(uploads).innerJoin(aiMessages,eq(aiMessages.id,uploads.messageId)).where(and(where,eq(aiMessages.orgId,actor.organizationId),eq(aiMessages.conversationId,ctx.conversationId),eq(aiMessages.role,'user'))).orderBy(desc(aiMessages.sequence)).limit(1);
    if(!latest || row.attachment.messageId!==latest.id) throw stale();
  }
   return row;
}
export async function readCurrentDocumentOriginal(actor:StaffOperationActor & {sourceContext?:SourceContext},id:string,tx?:StaffOperationTransaction,options?:SelectionOptions) {
   if(!actor.sourceContext?.activeAttachmentIds.length) return readProcurementOriginal(actor,id,tx);
   const row=await currentDocumentMetadata(actor,id,tx,options);
   const raw=await readArtworkFileForOrganization({organizationId:actor.organizationId,fileRecordId:row.file.id,variant:'original'});
  if(!raw || raw.mimeType!==row.file.mimeType || raw.filename!==row.file.originalFilename || raw.buffer.length!==row.file.sizeBytes) throw stale();
  const sha256=createHash('sha256').update(raw.buffer).digest('hex');
  if(row.file.checksum && row.file.checksum!==sha256) throw stale();
  return {attachmentId:id,fileRecordId:row.file.id,fileName:raw.filename,mimeType:raw.mimeType,sha256,bytes:raw.buffer};
}
