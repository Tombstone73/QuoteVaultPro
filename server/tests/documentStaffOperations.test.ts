import { expect, jest, test } from '@jest/globals';
import { StaffOperationRegistry } from '../operations';

const selects = jest.fn<(...args: any[]) => any>();
jest.unstable_mockModule('../db', () => ({ db: { select: selects } }));
jest.unstable_mockModule('../services/proofingService', () => ({ cancelProofVersion: jest.fn(), resolveLineItemProofingTruth: jest.fn(), createLineItemProofVersion: jest.fn(), prepareManualProofFile: jest.fn(),
  getProofVersionFile: jest.fn(), listProofingQueue: jest.fn(), markProofVersionSent: jest.fn(), recordProofResponse: jest.fn(), resendProofVersion: jest.fn() }));
jest.unstable_mockModule('../services/proofEmailDelivery', () => ({ claimProofEmailDelivery: jest.fn(), deliverQueuedStaffProof: jest.fn() }));
const { reviewQuoteUpload, promoteQuoteUpload, quoteDocuments } = await import('../operations/quoteUploads');
const { firstProofDraft, proofResponse, proofFile } = await import('../operations/proofing');
const { prepressNote } = await import('../operations/prepress');
const registry = new StaffOperationRegistry();
for (const op of [reviewQuoteUpload, promoteQuoteUpload, quoteDocuments, firstProofDraft, proofResponse, proofFile, prepressNote]) registry.register(op);
const staff = { organizationId: 'org', userId: 'staff', organizationRole: 'employee', permissions: [] };
const upload = { quoteId: 'quote', attachmentId: 'upload', status: 'accepted' };

test.each([
  [reviewQuoteUpload.id, { ...upload, fileUrl: 'https://untrusted.invalid' }],
  [promoteQuoteUpload.id, { quoteId: 'quote', attachmentId: 'upload', promotion: 'reference' }],
  [firstProofDraft.id, { lineItemId: 'line', attachmentId: 'data:application/pdf;base64,test' }],
  [proofResponse.id, { proofVersionId: 'proof', decision: 'approved', responderSource: 'customer' }],
  [prepressNote.id, { sessionId: 'session', organizationId: 'foreign', notesText: 'changed' }],
] as const)('%s denies forged inputs before loading a target', async (op, input) => {
  await expect(registry.preview(op, staff, input)).rejects.toMatchObject({ status: 400 });
  expect(selects).not.toHaveBeenCalled();
});

function rows(value: unknown[]) {
  const query = { from: () => query, innerJoin: () => query, where: () => query, limit: async () => value, orderBy: async () => value };
  return query;
}
test('absent upload, missing attachment provenance and completed sessions fail closed', async () => {
  selects.mockReturnValueOnce(rows([]));
  await expect(registry.preview(reviewQuoteUpload.id, staff, upload)).rejects.toMatchObject({ status: 404 });
  selects.mockReturnValueOnce(rows([]));
  await expect(registry.preview(firstProofDraft.id, staff, { lineItemId: 'line', attachmentId: 'file' })).rejects.toMatchObject({ status: 404 });
  selects.mockReturnValueOnce(rows([{ status: 'completed' }]));
  await expect(registry.preview(prepressNote.id, staff, { sessionId: 'session', notesText: 'change' })).rejects.toMatchObject({ statusCode: 409 });
});
test('upload review prepares a snapshot without mutating; approval and draft cannot be called as reads', async () => {
  selects.mockReturnValue(rows([{ quoteId: 'quote', attachmentId: 'upload', fileName: 'art.pdf', status: 'pending_review', updatedAt: new Date(0) }]));
  const snapshot = await registry.preview(reviewQuoteUpload.id, staff, upload);
  expect(snapshot.preview.details).toMatchObject({ attachmentId: 'upload', status: 'pending_review', nextStatus: 'accepted' });
  for (const op of [firstProofDraft, proofResponse, prepressNote, promoteQuoteUpload]) {
    await expect(registry.read(op.id, staff, {})).rejects.toMatchObject({ status: 400 });
  }
});

test('quote documents expose only stable authenticated handles, never stored URLs or bytes', async () => {
  selects.mockReturnValueOnce(rows([{ id: 'quote' }])).mockReturnValueOnce(rows([{ id: 'upload', fileRecordId:'owned-original', fileName: 'proof.pdf',
    fileUrl: 'private-storage-key', thumbnailUrl: 'signed-secret', bytes: 'base64-secret', customerUploadReviewStatus: 'pending_review' }]));
  const result = await registry.read(quoteDocuments.id, staff, { quoteId: 'quote' });
  expect(result).toMatchObject([{ attachmentId: 'upload', authenticatedUrl: '/api/quotes/quote/attachments/upload/download/proxy', status: 'pending_review' }]);
  expect(JSON.stringify(result)).not.toMatch(/secret|private-storage/);
});
