import { afterAll, beforeAll, beforeEach, expect, jest, test } from '@jest/globals';
import { mkdtemp, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const exists = jest.fn<(path: string) => Promise<{ data: boolean; error: { message: string } | null }>>();
const upload = jest.fn<(key: string, data: Blob, options: unknown) => Promise<{ data: { path: string }; error: null }>>();
const info = jest.fn<(key: string) => Promise<{ data: { size: number }; error: null }>>();
const remove = jest.fn(async (_keys: string[]) => ({ error: null }));
const from = jest.fn(() => ({ exists, upload, info, remove, getPublicUrl: () => ({ data: {} }) }));
jest.unstable_mockModule('@supabase/supabase-js', () => ({ createClient: () => ({ storage: { from } }) }));

const previousUrl = process.env.SUPABASE_URL;
const previousKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
let SupabaseStorageService: typeof import('../supabaseStorage').SupabaseStorageService;

beforeAll(async () => {
  process.env.SUPABASE_URL = 'https://storage.example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'synthetic-test-key';
  ({ SupabaseStorageService } = await import('../supabaseStorage'));
});
beforeEach(() => { exists.mockReset(); from.mockClear(); upload.mockReset(); info.mockReset(); remove.mockClear(); });
afterAll(() => {
  if (previousUrl === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = previousUrl;
  if (previousKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = previousKey;
});

test('verifies the exact private object key instead of searching a folder', async () => {
  exists.mockResolvedValue({ data: true, error: null });
  expect(await new SupabaseStorageService('private').fileExists('orders/art.png')).toBe(true);
  expect(from).toHaveBeenCalledWith('private');
  expect(exists).toHaveBeenCalledWith('orders/art.png');
});

test('reports a confirmed absent object and keeps provider failures distinct', async () => {
  exists.mockResolvedValueOnce({ data: false, error: { message: 'not found' } });
  expect(await new SupabaseStorageService('private').fileExists('orders/missing.png')).toBe(false);
  exists.mockResolvedValueOnce({ data: false, error: null });
  expect(await new SupabaseStorageService('private').fileExists('orders/missing.png')).toBe(false);
  exists.mockResolvedValueOnce({ data: true, error: { message: 'storage unavailable' } });
  await expect(new SupabaseStorageService('private').fileExists('orders/error.png')).rejects.toThrow('Failed to verify stored file');
});

test('sends staged files as a disk-backed Blob and rejects a mismatched stored size', async () => {
  const base = path.resolve(tmpdir());
  const folder = await mkdtemp(path.join(base, 'portal-staged-provider-'));
  const source = path.join(folder, 'sample.pdf');
  const content = '%PDF-1.7\nSynthetic test';
  const bytes = Buffer.byteLength(content);
  await writeFile(source, content);
  try {
    exists.mockResolvedValue({ data: true, error: null });
    upload.mockImplementation(async (key, body) => {
      expect(body).toBeInstanceOf(Blob);
      expect(body.size).toBe(bytes);
      expect(body.type).toBe('application/pdf');
      return { data: { path: key }, error: null };
    });
    info.mockResolvedValueOnce({ data: { size: bytes }, error: null }).mockResolvedValueOnce({ data: { size: 3 }, error: null });
    const service = new SupabaseStorageService('private');
    await expect(service.uploadStagedFile('orders/sample.pdf', source, 'application/pdf', bytes)).resolves.toMatchObject({ path: 'orders/sample.pdf' });
    await expect(service.uploadStagedFile('orders/incomplete.pdf', source, 'application/pdf', bytes)).rejects.toThrow('verify the original file size');
    expect(remove).toHaveBeenCalledWith(['orders/incomplete.pdf']);
  } finally {
    await rm(source, { force: true });
    await rmdir(folder);
  }
});
