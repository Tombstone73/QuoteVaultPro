import { and, asc, eq } from "drizzle-orm";
import { orders, proofVersionLineItems } from "@shared/schema";
import { readIssuedProofArtwork } from "@shared/issuedProofArtwork";
import { sanitizeFilename } from "../utils/fileStorage";
import { db } from "../db";

export async function loadIssuedProofDetails(organizationId: string, orderId: string, proofVersionId: string) {
  const [[order], members] = await Promise.all([
    db.select({ number: orders.orderNumber, displayNumber: orders.displayNumber }).from(orders)
      .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1),
    db.select({
      lineItemId: proofVersionLineItems.lineItemId, productName: proofVersionLineItems.lineItemLabelSnapshot,
      orderedSize: proofVersionLineItems.displaySizeSnapshot, quantity: proofVersionLineItems.quantitySnapshot,
    }).from(proofVersionLineItems).where(and(
      eq(proofVersionLineItems.organizationId, organizationId),
      eq(proofVersionLineItems.orderId, orderId),
      eq(proofVersionLineItems.proofVersionId, proofVersionId),
    )).orderBy(asc(proofVersionLineItems.sortOrder)),
  ]);
  const orderNumber = order?.displayNumber || order?.number || null;
  return {
    orderNumber,
    lineItems: members.map(item => ({
      ...item, quantity: item.quantity == null ? null : Number(item.quantity),
    })),
  };
}

function issuedProofFilename(orderNumber: string | null, versionNumber: number, mimeType: string | null, job?: string | null) {
  const order = orderNumber ? sanitizeFilename(orderNumber) : "";
  const label = job ? sanitizeFilename(job) : "";
  const extension = mimeType === "image/png" ? "png" : mimeType === "image/jpeg" ? "jpg" : mimeType === "application/pdf" ? "pdf" : "bin";
  return [order, label, "Proof-v" + versionNumber].filter(Boolean).join("-") + "." + extension;
}

export function issuedProofDocument(args: {
  orderNumber: string | null; versionNumber: number; mimeType: string | null;
  description: string | null; job?: string | null; originalFilename?: string | null;
}) {
  const mimeType = (!args.mimeType || args.mimeType === "application/octet-stream") && /\.pdf$/i.test(args.originalFilename ?? "")
    ? "application/pdf" : args.mimeType;
  return {
    filename: issuedProofFilename(args.orderNumber, args.versionNumber, mimeType, args.job),
    mimeType,
    artwork: readIssuedProofArtwork(args.description),
  };
}
