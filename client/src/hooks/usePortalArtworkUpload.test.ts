import { jest, test, expect, beforeEach } from '@jest/globals';
import { uploadPortalArtwork } from './usePortal';

const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ success: true, data }) }) as Response;
const file = () => new File([new Uint8Array([1, 2, 3, 4, 5, 6, 7])], 'artwork.pdf', { type: 'application/pdf' });
const destination = { kind: 'cart', id: 'synthetic-cart-line' } as const;

const fetch = jest.fn<typeof globalThis.fetch>();
beforeEach(() => { fetch.mockReset(); Object.assign(globalThis, { fetch }); });

test('resumes accepted chunks and reports progress only for acknowledged bytes', async () => {
  fetch.mockResolvedValueOnce(reply({ uploadId: 'session-a', chunkSizeBytes: 3, totalChunks: 3, receivedChunks: [0] }))
    .mockResolvedValueOnce(reply({ received: true })).mockResolvedValueOnce(reply({ received: true }))
    .mockResolvedValueOnce(reply({ id: 'file-a' }));
  const onProgress = jest.fn();
  await expect(uploadPortalArtwork({ destination, file: file(), uploadId: 'session-a', onProgress })).resolves.toEqual({ id: 'file-a' });
  expect(fetch.mock.calls.map(([url]) => String(url).split('/').slice(-2).join('/'))).toEqual([
    'uploads/session-a', 'chunks/1', 'chunks/2', 'session-a/complete',
  ]);
  expect(fetch.mock.calls[1][1]?.body).toMatchObject({ size: 3 });
  expect(fetch.mock.calls[2][1]?.body).toMatchObject({ size: 1 });
  expect(onProgress.mock.calls.map(([event]) => event)).toEqual([
    { percent: 42, saving: false }, { percent: 85, saving: false }, { percent: 99, saving: false }, { percent: 99, saving: true },
  ]);
});

test('recovers an already saved attachment after losing the final response', async () => {
  fetch.mockResolvedValueOnce(reply({ completed: { id: 'file-a' } }));
  await expect(uploadPortalArtwork({ destination, file: file(), uploadId: 'session-a' })).resolves.toEqual({ id: 'file-a' });
  expect(fetch).toHaveBeenCalledTimes(1);
});
