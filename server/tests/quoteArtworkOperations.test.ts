import { beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { createHash } from 'node:crypto';
import { StaffOperationRegistry } from '../operations';
import { withOperationalEventScope } from '../services/operationalDependencyEvents';

const select = jest.fn<(...args: any[]) => any>();
const current = jest.fn<(...args: any[]) => Promise<any>>();
const queue = jest.fn();
jest.unstable_mockModule('../db', () => ({ db: { select }, pool: {}, hasPageCountStatusColumn: () => true, hasQuoteAttachmentPagesTable: () => false }));
jest.unstable_mockModule('../services/purchasing/currentDocumentOriginal', () => ({ readCurrentDocumentOriginal: current }));
jest.unstable_mockModule('../workers/thumbnailWorker', () => ({ triggerThumbnailGenerationForAttachment: queue }));
jest.unstable_mockModule('../workers/assetPreviewWorker', () => ({ triggerAssetPreviewGeneration: jest.fn() }));
type Artwork = typeof import('../operations/quoteArtwork');
let attachQuoteArtwork: Artwork['attachQuoteArtwork'];
let removeLine: ReturnType<Artwork['removeQuoteArtwork']>;
const cleanup = jest.fn<() => Promise<void>>();
const ops = new StaffOperationRegistry();
beforeAll(async () => {
  const artwork = await import('../operations/quoteArtwork');
  attachQuoteArtwork = artwork.attachQuoteArtwork;
  removeLine = artwork.removeQuoteArtwork(true, cleanup);
  for (const op of [attachQuoteArtwork, artwork.allocateArtwork, removeLine, artwork.removeQuoteArtwork(false, cleanup), artwork.lineArtwork, artwork.quoteThumbnail, artwork.quoteVisibility, artwork.temporaryArtwork, artwork.quoteArtworkArchive, artwork.quoteFileLinks]) ops.register(op);
});
const sourceId = '00000000-0000-4000-b000-000000000001';
const actor = { userId: 'user', organizationId: 'org', organizationRole: 'employee', permissions: [], sourceContext: { conversationId: 'thread', activeAttachmentIds: [sourceId] } };
const i = { quoteId: 'q', lineItemId: 'line', sourceId };
function rows(value: unknown[]) {
  const terminal = Object.assign(Promise.resolve(value), { for: () => Promise.resolve(value) });
  const q = { from: () => q, where: () => q, limit: () => terminal, orderBy: () => terminal }; return q;
}
function original(text: string, fileName = 'proof.pdf') {
  const bytes = Buffer.from(text); return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), fileName, fileRecordId: 'canonical', mimeType: 'application/pdf' };
}
const add = jest.fn<(...args: any[]) => any>();
const tx: any = { select, insert: () => ({ values: add }), delete: () => ({ where: async () => undefined }) };
beforeEach(() => { jest.clearAllMocks(); select.mockReturnValue(rows([{ id: 'id', status: 'draft', quoteId: 'q' }])); add.mockReturnValue({ returning: async () => [{ id: 'new-row' }] }); });

test('only selected document handles, not authority, URLs, bytes or storage keys, are accepted', async () => {
  for (const field of ['fileBuffer', 'fileUrl', 'fileRecordId', 'organizationId', 'requestedTarget']) await expect(ops.preview(attachQuoteArtwork.id, actor, { ...i, [field]: 'forged' })).rejects.toMatchObject({ status: 400 });
  expect(select).not.toHaveBeenCalled();
  await expect(ops.preview(attachQuoteArtwork.id, { ...actor, sourceContext: undefined }, i)).rejects.toMatchObject({ status: 409 });
  expect(current).not.toHaveBeenCalled();
});
test('rejects locked quotes, wrong lines, and invalid EPS bytes before writes', async () => {
  select.mockReturnValueOnce(rows([{ status: 'active' }]));
  await expect(ops.preview(attachQuoteArtwork.id, actor, i)).rejects.toMatchObject({ status: 409 });
  select.mockReturnValueOnce(rows([{ status: 'draft' }])).mockReturnValueOnce(rows([]));
  await expect(ops.preview(attachQuoteArtwork.id, actor, i)).rejects.toMatchObject({ status: 404 });
  current.mockResolvedValueOnce(original('not-postscript', 'drawing.eps'));
  await expect(ops.preview(attachQuoteArtwork.id, actor, i)).rejects.toMatchObject({ code: 'INVALID_ARTWORK_CONTENT' });
  expect(add).not.toHaveBeenCalled();
});
test('same-size changed bytes invalidate review; confirmed writes use the pinned canonical record and primary line link', async () => {
  const first = original('DIFFERENT'), next = original('NEW-BYTES');
  current.mockResolvedValueOnce(first).mockResolvedValue(next);
  const before = await ops.preview(attachQuoteArtwork.id, actor, i);
  const after = await ops.preview(attachQuoteArtwork.id, actor, i, tx);
  expect(before.preview.details.sha256).toBe(first.sha256);
  expect(after.preview.details.sha256).toBe(next.sha256);
  expect(after.revision).not.toBe(before.revision);
  expect(JSON.stringify(after)).not.toContain('NEW-BYTES');
  expect(add).not.toHaveBeenCalled();
  await withOperationalEventScope(async () => {
    expect(await ops.execute(attachQuoteArtwork.id, actor, i, tx)).toEqual({ attachmentId: 'new-row', authenticatedUrl: '/api/quotes/q/line-items/line/files/new-row/download/proxy' });
    expect(queue).not.toHaveBeenCalled();
  });
  expect(current).toHaveBeenCalledTimes(2);
  expect(add.mock.calls.map(c => c[0])).toMatchObject([{ fileRecordId: 'canonical', checksum: next.sha256, productionQuantity: 1, quoteLineItemId: 'line' }, { fileRecordId: 'canonical' }, { parentType: 'quote_line_item', parentId: 'line', role: 'primary' }]);
  expect(queue).toHaveBeenCalledTimes(1);
  await expect(ops.execute(attachQuoteArtwork.id, actor, i, tx)).rejects.toMatchObject({ status: 409 });
});
test('a rolled-back unlink never attempts physical cleanup', async () => {
  await expect(withOperationalEventScope(async () => { await ops.execute(removeLine.id, actor, { quoteId: 'q', lineItemId: 'line', attachmentId: 'id' }, tx); throw Error('rollback'); })).rejects.toThrow('rollback');
  expect(cleanup).not.toHaveBeenCalled();
});

test('ordinary gateway dispatch prepares a review without writing files or releasing bytes', async () => {
  const { createCleanCapabilityGateway } = await import('../services/assistant/cleanCapabilityGateway');
  const gateway = createCleanCapabilityGateway({ staffOperations: ops, vision: false });
  const context: any = { scope: { organizationId: actor.organizationId, userId: actor.userId }, actor, permissions: ['assistant.internal_staff'], conversationId: 'thread', correlationId: 'turn', goal: 'Attach quote original', activeAttachmentIds: [sourceId], context: { route: '/' } };
  current.mockResolvedValue(original('EXACT-BINARY-FIXTURE'));
  const discovery = await gateway.execute({ toolName: 'application.discover', arguments: { query: attachQuoteArtwork.id }, context });
  expect(discovery.result?.data).toMatchObject({ operations: [{ name: attachQuoteArtwork.id }] });
  const observation = await gateway.execute({ toolName: 'application.dispatch', arguments: { operation: attachQuoteArtwork.id, arguments: i }, context });
  expect(JSON.stringify(observation)).toContain(original('EXACT-BINARY-FIXTURE').sha256);
  expect(JSON.stringify(observation)).not.toContain('EXACT-BINARY-FIXTURE');
  expect(add).not.toHaveBeenCalled();
});
