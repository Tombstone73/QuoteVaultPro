import { describe, expect, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { parseVendorDocumentUpload } from '../services/purchasing/vendorDocumentUpload';

const review = {vendorId: 'vendor', invoiceRef: 'INV-001', target: {kind: 'existing', purchaseOrderId: 'po', expectedVersion: 0}};
const bytes = Buffer.from([0, 127, 128, 255]);
function upload(data: unknown, originals = [bytes]) {
  const boundary = 'native-purchasing-test-boundary';
  const parts = [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="review"\r\n\r\n${JSON.stringify(data)}\r\n`)];
  for (const original of originals) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="vendor.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`), original, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return parseVendorDocumentUpload(Object.assign(Readable.from(parts), {headers: {'content-type': `multipart/form-data; boundary=${boundary}`}}) as unknown as IncomingMessage);
}

describe('native purchasing upload boundary', () => {
  test('preserves exact binary original, computes the digest and allocates a fresh upload identity', async () => {
    const first = await upload(review), second = await upload(review);
    expect(first).toMatchObject({...review, original: {bytes, fileName: 'vendor.bin', sha256: createHash('sha256').update(bytes).digest('hex')}});
    expect(first.original.attachmentId).not.toBe(second.original.attachmentId);
    expect(first.original.sha256).toBe(second.original.sha256);
  });
  test.each([{...review, organizationId: 'foreign'}, {...review, original: {attachmentId: 'chat-upload'}}, {...review, target: {kind: 'existing', purchaseOrderId: 'po'}}, {...review, target: null}])('rejects untrusted scope, source or incomplete target', async input => {
    await expect(upload(input)).rejects.toThrow();
  });
  test('requires exactly one original', async () => {
    await expect(upload(review, [])).rejects.toThrow();
    await expect(upload(review, [bytes, bytes])).rejects.toThrow();
  });
});
