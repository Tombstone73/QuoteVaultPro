import { and, eq, inArray, isNull } from "drizzle-orm";
import { createHash } from "node:crypto";
import { aiConversations, aiMessageAttachments, fileRecords, storagePlacements } from "@shared/schema";
import type { VendorDocumentTransaction } from "../../purchasing/vendorDocumentService";
import { readArtworkFileForOrganization } from "../../artwork/ArtworkFileAccessService";
import type { Scope } from "../historicalPurchasingProposal";

/** Hold the same source association through commit, then re-read the original
 * via the canonical file resolver. Database checksums are not always populated. */
export async function validateLockedPurchasingOriginal(tx:VendorDocumentTransaction,scope:Scope,original:{attachmentId:string;fileRecordId:string;fileName:string;mimeType:string;sha256:string},bytes:Buffer) {
  const [source] = await tx.select({id:fileRecords.id}).from(aiMessageAttachments)
    .innerJoin(aiConversations,eq(aiMessageAttachments.conversationId,aiConversations.id))
    .innerJoin(fileRecords,eq(aiMessageAttachments.fileRecordId,fileRecords.id))
    .innerJoin(storagePlacements,and(eq(storagePlacements.fileRecordId,fileRecords.id),eq(storagePlacements.placementState,"active")))
    .where(and(eq(aiConversations.orgId,scope.organizationId),eq(aiConversations.userId,scope.userId),eq(aiConversations.id,scope.conversationId),eq(aiConversations.status,"active"),
      eq(aiMessageAttachments.id,original.attachmentId),eq(aiMessageAttachments.orgId,scope.organizationId),eq(aiMessageAttachments.uploadedByUserId,scope.userId),isNull(aiMessageAttachments.removedAt),
      eq(aiMessageAttachments.originalFilename,original.fileName),eq(aiMessageAttachments.mimeType,original.mimeType),eq(aiMessageAttachments.sizeBytes,bytes.length),
      eq(fileRecords.id,original.fileRecordId),eq(fileRecords.organizationId,scope.organizationId),eq(fileRecords.sizeBytes,bytes.length),
      inArray(fileRecords.lifecycleState,["stored_hot","stored_warm","stored_cold"]),eq(storagePlacements.placementRole,"canonical"))).for("share");
  if (!source) throw new Error("The reviewed original is unavailable.");
  const current = await readArtworkFileForOrganization({organizationId:scope.organizationId,fileRecordId:source.id,variant:"original"});
  if (!current || !current.buffer.equals(bytes) || createHash("sha256").update(current.buffer).digest("hex") !== original.sha256) throw new Error("The reviewed original has changed.");
}
