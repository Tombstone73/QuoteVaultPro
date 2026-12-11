import { promises as fs } from "fs";
import { and, eq } from "drizzle-orm";
import { db } from "../../db";
import { orderAttachments, orders, quoteAttachments } from "@shared/schema";
import { artworkMeasurementType, type InboundPdfSizeAnalysis } from "@shared/inboundPdfSizeAnalysis";
import { loadUploadSessionMeta } from "../chunkedUploads";
import { resolveLocalStoragePath } from "../localStoragePath";
import { fileRecordRepository } from "../../storage/fileRecord.repo";
import { readArtworkFileForOrganization } from "./ArtworkFileAccessService";
import { analyzeRasterSize } from "./analyzeRasterSize";
import { analyzePdfBytes, unavailablePdfAnalysis, withAnalysisTimeout } from "./analyzePdfSize";
import type { AssistantImageScope } from "../assistantImageAttachments";

export async function inspectConversationPdf(scope: AssistantImageScope, attachmentId: string,
  read = async (owner: AssistantImageScope, id: string) => (await import("../assistantImageAttachments")).readAssistantOriginal(owner, id)) {
  try {
    const file = await read(scope, attachmentId);
    const type = artworkMeasurementType({ mimeType: file.mimeType, sourceFilename: file.fileName });
    if (!type) return unavailablePdfAnalysis("NOT_PDF", null);
    if (file.buffer.length > MAX_BYTES) return unavailablePdfAnalysis("SIZE_LIMIT", null);
    return type === "PDF" ? await analyzePdfBytes(file.buffer, attachmentId) : await analyzeRasterSize(file.buffer, type, scope.organizationId, attachmentId);
  } catch (error) {
    return unavailablePdfAnalysis((error as {statusCode?:number})?.statusCode === 404 ? "UNAVAILABLE" : "READ_FAILED", null);
  }
}

const MAX_BYTES = 25 * 1024 * 1024;
export type ArtworkPdfSource = { uploadId: string } | { fileRecordId: string };

async function attachedFile(organizationId: string, fileRecordId: string) {
  // A bare canonical ID must not expose quarantined, unlinked inbound evidence.
  const [orderLinks, quoteLinks] = await Promise.all([
    db.select({ id: orderAttachments.id }).from(orderAttachments).innerJoin(orders, eq(orderAttachments.orderId, orders.id)).where(and(eq(orders.organizationId, organizationId), eq(orderAttachments.fileRecordId, fileRecordId))).limit(1),
    db.select({ id: quoteAttachments.id }).from(quoteAttachments).where(and(eq(quoteAttachments.organizationId, organizationId), eq(quoteAttachments.fileRecordId, fileRecordId))).limit(1),
  ]);
  if (!orderLinks.length && !quoteLinks.length) return null;
  return fileRecordRepository.getByIdForOrganization(organizationId, fileRecordId);
}

const defaultDependencies = {
  loadUpload: loadUploadSessionMeta,
  attachedFile,
  readArtwork: readArtworkFileForOrganization,
  readLocal: async (relativePath: string) => {
    const absolutePath = resolveLocalStoragePath(relativePath);
    if ((await fs.stat(absolutePath)).size > MAX_BYTES) throw new Error("Artwork measurement size limit");
    return fs.readFile(absolutePath);
  },
};

/** Measure the authorized original. PDF inspection also serves inbound intake. */
export async function inspectArtworkPdfSize(
  args: { organizationId: string; userId: string; source: ArtworkPdfSource },
  dependencies = defaultDependencies,
): Promise<InboundPdfSizeAnalysis | null> {
  return withAnalysisTimeout((async () => {
    let bytes: Uint8Array;
    let identity: string;
    let type: ReturnType<typeof artworkMeasurementType>;
    if ("uploadId" in args.source) {
      const upload = await dependencies.loadUpload(args.source.uploadId);
      if (upload.organizationId !== args.organizationId || upload.createdByUserId !== args.userId
        || upload.purpose !== "order-attachment" || upload.status !== "finalized" || !upload.relativePath
        || upload.linkedAt || Date.parse(upload.expiresAt) <= Date.now()
        || upload.sizeBytes > MAX_BYTES) return null;
      type = artworkMeasurementType({ mimeType: upload.mimeType, sourceFilename: upload.originalFilename });
      if (!type) return null;
      bytes = await dependencies.readLocal(upload.relativePath);
      identity = `upload:${upload.uploadId}:${upload.checksum ?? ""}`;
    } else {
      const file = await dependencies.attachedFile(args.organizationId, args.source.fileRecordId);
      if (!file || Number(file.sizeBytes) > MAX_BYTES) return null;
      type = artworkMeasurementType({ mimeType: file.mimeType, sourceFilename: file.originalFilename });
      if (!type) return null;
      const artwork = await dependencies.readArtwork({ organizationId: args.organizationId, fileRecordId: file.id, variant: "original" });
      if (!artwork) return null;
      bytes = artwork.buffer;
      identity = `${file.id}:${file.checksum ?? ""}`;
    }
    if (bytes.byteLength > MAX_BYTES) return null;
    return type === "PDF" ? analyzePdfBytes(bytes, identity) : analyzeRasterSize(bytes, type, args.organizationId, identity);
  })());
}
