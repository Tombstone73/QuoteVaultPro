import { createHash } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { inboundOrderFiles } from '@shared/schema';
import { db } from '../../db';
import { StaffOperationError } from '../../operations';
import { fileRecordRepository } from '../../storage/fileRecord.repo';
import { getAssistantImageRows, type AssistantImageScope, AssistantImageError } from '../assistantImageAttachments';
import { ArtworkOriginalAccessError, readArtworkFileForOrganization } from '../artwork/ArtworkFileAccessService';
import { assertArtworkHeaderNotExecutable } from '../artworkUploadValidation';

export type ReviewedChatArtwork = Pick<AssistantImageScope, 'conversationId'> & {
  fileRecordId: string;
  sha256: string;
};

// Keep the chat original private. Only a confirmed order may copy these bytes into order storage.
export async function readChatOrderArtwork(scope: AssistantImageScope, attachmentId: string, lineNumber: number,
  role: 'artwork' | 'reference', reviewed?: ReviewedChatArtwork) {
  const [attachment] = await getAssistantImageRows(scope, [attachmentId]).catch(error => {
    if (error instanceof AssistantImageError) throw new StaffOperationError(404, `Line ${lineNumber}: attachment ${attachmentId} is unavailable in this chat.`);
    throw error;
  });
  if (!attachment) throw new StaffOperationError(404, `Line ${lineNumber}: attachment ${attachmentId} is unavailable in this chat.`);
  const filename = attachment.originalFilename;
  const reject = (reason: string, status = 409) => new StaffOperationError(status, `Line ${lineNumber}, "${filename}": ${reason}`);
  if (role === 'artwork' && attachment.mimeType !== 'application/pdf' && !attachment.mimeType.startsWith('image/')) {
    throw reject('Choose a PDF or image for artwork, or include this file as a reference.', 400);
  }
  const file = await fileRecordRepository.getByIdForOrganization(scope.organizationId, attachment.fileRecordId);
  if (!file || file.createdByUserId !== scope.userId || !['stored_hot', 'stored_warm', 'stored_cold'].includes(file.lifecycleState)) {
    throw reject('The original is unavailable for order artwork.');
  }
  const [blocked] = await db.select({ id: inboundOrderFiles.id }).from(inboundOrderFiles).where(and(
    eq(inboundOrderFiles.organizationId, scope.organizationId), eq(inboundOrderFiles.fileRecordId, file.id),
    inArray(inboundOrderFiles.status, ['quarantined', 'rejected']),
  )).limit(1);
  if (blocked) throw reject('This file is quarantined or has been rejected.');

  const original = await readArtworkFileForOrganization({
    organizationId: scope.organizationId, fileRecordId: file.id, variant: 'original',
  }).catch(error => {
    if (error instanceof ArtworkOriginalAccessError) throw reject('The original is unavailable for order artwork.', error.statusCode);
    throw error;
  });
  if (!original || original.buffer.length !== attachment.sizeBytes) throw reject('The original is unavailable or changed.');
  try { assertArtworkHeaderNotExecutable(filename, attachment.mimeType, original.buffer); }
  catch { throw reject('The file does not meet the existing artwork upload requirements.', 400); }

  const source = { conversationId: scope.conversationId, fileRecordId: file.id, sha256: createHash('sha256').update(original.buffer).digest('hex') };
  if (reviewed && (source.fileRecordId !== reviewed.fileRecordId || source.sha256 !== reviewed.sha256)) {
    throw reject('The original changed. Review it again before adding it to the order.');
  }
  return { source, filename, mimeType: attachment.mimeType, buffer: original.buffer };
}
