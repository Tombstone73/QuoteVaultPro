import type { IncomingMessage } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import Busboy from 'busboy';
import { z } from 'zod';
import { vendorDocumentDraftSchema } from '@shared/schema';
import { reviewedPurchaseMaterialSchema } from '@shared/vendorDocumentReview';
import type { VendorDocumentInput } from './vendorDocumentService';

const reviewSchema = z.object({vendorId: z.string().min(1), invoiceRef: z.string().trim().min(1).max(200).nullable(), separateDraftConfirmed: z.boolean().optional(),
  reviewedMaterials: z.array(reviewedPurchaseMaterialSchema).max(500).default([]),
  documentType: z.enum(['estimate','order_confirmation','final']).optional(), documentDate: z.string().date().nullish(), target: z.discriminatedUnion('kind', [
  z.object({kind: z.literal('existing'), purchaseOrderId: z.string().min(1), expectedVersion: z.number().int().nonnegative()}).strict(),
  z.object({kind: z.literal('draft'), data: vendorDocumentDraftSchema}).strict(),
])}).strict();

// A fresh staff upload cannot assert an existing chat attachment's identity.
// The hash still detects identical bytes across both entry points.
export function parseVendorDocumentUpload(req: IncomingMessage): Promise<Omit<VendorDocumentInput, 'organizationId'|'userId'>> {
  return new Promise((resolve, reject) => {
    const fail = (statusCode = 400) => reject(Object.assign(new Error('Provide one original file (up to 10 MB) and one review JSON field.'), {statusCode}));
    let parser: ReturnType<typeof Busboy>;
    try { parser = Busboy({headers: req.headers, limits: {fileSize: 10485761, files: 1, fields: 1, fieldSize: 512 * 1024, parts: 3}}); }
    catch { fail(); return; }
    let review: unknown;
    let file: {fileName: string; mimeType: string} | undefined;
    const chunks: Buffer[] = [];
    parser.on('file', (name, stream, info) => {
      stream.on('error', () => fail());
      if (name !== 'file' || !info.filename) { stream.resume(); fail(); return; }
      file = {fileName: info.filename, mimeType: info.mimeType};
      stream.on('data', (chunk: Buffer) => chunks.push(chunk));
      stream.on('limit', () => fail(413));
    });
    parser.on('field', (name, value, info) => {
      if (name !== 'review' || info.valueTruncated) { fail(); return; }
      try { review = JSON.parse(value); } catch { fail(); }
    });
    parser.on('fieldsLimit', () => fail()).on('filesLimit', () => fail()).on('partsLimit', () => fail());
    parser.on('error', () => fail());
    req.once('aborted', () => parser.destroy(new Error('Upload aborted.')));
    parser.on('close', () => {
      if (!file || !chunks.length) { fail(); return; }
      const parsed = reviewSchema.safeParse(review);
      if (!parsed.success) { reject(parsed.error); return; }
      const bytes = Buffer.concat(chunks);
      resolve({...parsed.data, original: {...file, bytes, attachmentId: randomUUID(), sha256: createHash('sha256').update(bytes).digest('hex')}});
    });
    req.pipe(parser);
  });
}
