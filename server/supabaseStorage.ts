/**
 * Supabase Storage Service
 * 
 * Handles file uploads and downloads using Supabase Storage.
 * This replaces the Replit-specific ObjectStorageService when running locally
 * or when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are configured.
 */
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { randomUUID } from 'crypto';
import { openAsBlob } from 'node:fs';

// Environment variables
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SUPABASE_BUCKET = process.env.SUPABASE_BUCKET || 'titan-private';

// Check if Supabase is configured
export function isSupabaseConfigured(): boolean {
  return !!(SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY);
}

// Lazy-initialized Supabase client
let supabaseClient: SupabaseClient | null = null;

function getSupabaseClient(): SupabaseClient {
  if (!supabaseClient) {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error(
        'Supabase not configured. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY environment variables.'
      );
    }
    supabaseClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }
  return supabaseClient;
}

export class SupabaseStorageService {
  private bucket: string;

  constructor(bucket?: string) {
    this.bucket = bucket || SUPABASE_BUCKET;
  }

  get bucketName(): string { return this.bucket; }

  private normalizeObjectPath(inputPath: string): string {
    let p = (inputPath || '').toString().trim();

    // Handle accidental full URLs (public or signed) by extracting the object key.
    // Examples:
    // - https://<host>/storage/v1/object/public/<bucket>/<path>
    // - https://<host>/storage/v1/object/sign/<bucket>/<path>?token=...
    try {
      if (p.startsWith('http://') || p.startsWith('https://')) {
        const url = new URL(p);
        const markerPublic = `/storage/v1/object/public/${this.bucket}/`;
        const markerSign = `/storage/v1/object/sign/${this.bucket}/`;
        const markerUploadSign = `/storage/v1/object/upload/sign/${this.bucket}/`;
        if (url.pathname.includes(markerPublic)) {
          p = url.pathname.split(markerPublic)[1] || '';
        } else if (url.pathname.includes(markerSign)) {
          p = url.pathname.split(markerSign)[1] || '';
        } else if (url.pathname.includes(markerUploadSign)) {
          p = url.pathname.split(markerUploadSign)[1] || '';
        }
      }
    } catch {
      // ignore parse errors and treat as raw path
    }

    // Trim leading slashes
    p = p.replace(/^\/+/, '');

    // If the stored key accidentally includes bucket prefix, strip it.
    // e.g. "titan-private/uploads/abc" -> "uploads/abc"
    const bucketPrefix = `${this.bucket}/`;
    if (p.startsWith(bucketPrefix)) {
      p = p.slice(bucketPrefix.length);
    }

    return p;
  }

  /**
   * Generate a signed upload URL for client-side uploads
   * @param options Upload options
   * @returns Signed URL and path information
   */
  async getSignedUploadUrl(options?: {
    folder?: string;
    filename?: string;
    expiresIn?: number; // seconds, default 900 (15 min)
  }): Promise<{
    url: string;
    path: string;
    token: string;
  }> {
    const client = getSupabaseClient();
    const folder = options?.folder || 'uploads';
    const filename = options?.filename || randomUUID();
    const expiresIn = options?.expiresIn || 900;

    const objectPath = `${folder}/${filename}`;

    const { data, error } = await client.storage
      .from(this.bucket)
      .createSignedUploadUrl(objectPath);

    if (error) {
      console.error('Supabase signed URL error:', error);
      throw new Error(`Failed to create signed upload URL: ${error.message}`);
    }

    return {
      url: data.signedUrl,
      path: objectPath,
      token: data.token,
    };
  }

  /**
   * Get a signed download URL for a file
   * @param path File path in the bucket
   * @param expiresIn Expiry time in seconds (default 3600 = 1 hour)
   */
  async getSignedDownloadUrl(path: string, expiresIn = 3600): Promise<string> {
    const client = getSupabaseClient();

    const normalizedPath = this.normalizeObjectPath(path);

    const { data, error } = await client.storage
      .from(this.bucket)
      .createSignedUrl(normalizedPath, expiresIn);

    if (error) {
      throw new Error(`Failed to create signed download URL: ${error.message}`);
    }

    return data.signedUrl;
  }

  async downloadFile(path: string): Promise<Buffer> {
    const client = getSupabaseClient();
    const normalizedPath = this.normalizeObjectPath(path);

    const { data, error } = await client.storage
      .from(this.bucket)
      .download(normalizedPath);

    if (error) {
      throw new Error(`Failed to download file: ${error.message}`);
    }
    if (!data) {
      throw new Error("Failed to download file: empty response");
    }

    return Buffer.from(await data.arrayBuffer());
  }

  /**
   * Upload a file directly from the server
   * @param path File path in the bucket
   * @param buffer File buffer
   * @param contentType MIME type
   */
  async uploadFile(
    path: string,
    buffer: Buffer | Blob,
    contentType: string
  ): Promise<{
    path: string;
    publicUrl: string | null;
  }> {
    const client = getSupabaseClient();

    const normalizedPath = this.normalizeObjectPath(path);

    const { data, error } = await client.storage
      .from(this.bucket)
      .upload(normalizedPath, buffer, {
        contentType,
        upsert: true,
      });

    if (error) {
      if ('statusCode' in error && Number(error.statusCode) === 413) {
        throw Object.assign(new Error('The shop’s storage provider rejected this file size. Contact the shop for its current upload limit.'), { statusCode: 413 });
      }
      throw new Error(`Failed to upload file: ${error.message}`);
    }

    // Get public URL if bucket is public
    const { data: urlData } = client.storage
      .from(this.bucket)
      .getPublicUrl(data.path);

    // Best-effort self-check: confirm object exists at expected bucket/path
    // (Do not throw; uploads must remain fail-soft.)
    try {
      const exists = await this.fileExists(data.path);
      if (!exists) {
        console.warn('[SupabaseStorage] Upload self-check failed (object missing):', {
          bucket: this.bucket,
          path: data.path,
        });
      }
    } catch {
      // ignore
    }

    return {
      path: data.path,
      publicUrl: urlData?.publicUrl || null,
    };
  }

  /** Node's disk-backed Blob streams through fetch without loading the original into heap. */
  async uploadStagedFile(path: string, absolutePath: string, contentType: string, sizeBytes: number) {
    const source = await openAsBlob(absolutePath, { type: contentType });
    if (source.size !== sizeBytes) throw new Error('Staged artwork size changed before storage.');
    const upload = await this.uploadFile(path, source, contentType);
    try {
      const { data, error } = await getSupabaseClient().storage.from(this.bucket).info(this.normalizeObjectPath(upload.path));
      if (error || Number(data?.size ?? data?.metadata?.size) !== sizeBytes) throw new Error('Storage could not verify the original file size.');
      return upload;
    } catch (error) {
      await this.deleteFile(upload.path).catch(() => false);
      throw error;
    }
  }

  /**
   * Copy an object within the same bucket.
   *
   * Notes:
   * - This does NOT delete the source.
   * - Callers should typically check destination existence first for idempotency.
   */
  async copyFile(fromPath: string, toPath: string): Promise<boolean> {
    const client = getSupabaseClient();

    const from = this.normalizeObjectPath(fromPath);
    const to = this.normalizeObjectPath(toPath);

    if (!from || !to) return false;
    if (from === to) return true;

    const { error } = await client.storage.from(this.bucket).copy(from, to);
    if (error) {
      const msg = (error as any)?.message ? String((error as any).message) : String(error);

      // Idempotency: if destination already exists, treat as success.
      if (/already exists/i.test(msg) || /resource already exists/i.test(msg)) {
        return true;
      }

      console.error('[SupabaseStorage] Failed to copy file:', {
        bucket: this.bucket,
        from,
        to,
        error: msg,
      });
      return false;
    }

    return true;
  }

  /**
   * Delete a file from storage
   * @param path File path in the bucket
   */
  async deleteFile(path: string): Promise<boolean> {
    const client = getSupabaseClient();

    const normalizedPath = this.normalizeObjectPath(path);

    const { error } = await client.storage
      .from(this.bucket)
      .remove([normalizedPath]);

    if (error) {
      console.error('Failed to delete file:', error);
      return false;
    }

    return true;
  }

  /**
   * List files in a folder
   * @param folder Folder path
   */
  async listFiles(folder: string): Promise<Array<{
    name: string;
    id: string;
    createdAt: string;
    metadata: Record<string, any>;
  }>> {
    const client = getSupabaseClient();

    const normalizedFolder = this.normalizeObjectPath(folder);

    const { data, error } = await client.storage
      .from(this.bucket)
      .list(normalizedFolder);

    if (error) {
      throw new Error(`Failed to list files: ${error.message}`);
    }

    return data.map((file) => ({
      name: file.name,
      id: file.id,
      createdAt: file.created_at,
      metadata: file.metadata || {},
    }));
  }

  /**
   * Check if a file exists
   * @param path File path in the bucket
   */
  async fileExists(path: string): Promise<boolean> {
    const client = getSupabaseClient();
    const normalizedPath = this.normalizeObjectPath(path);
    const { data, error } = await client.storage.from(this.bucket).exists(normalizedPath);
    if (error && data !== false) {
      throw new Error(`Failed to verify stored file: ${error.message}`);
    }
    return data === true;
  }

  /**
   * Get public URL for a file (only works if bucket is public)
   * @param path File path in the bucket
   */
  getPublicUrl(path: string): string {
    const client = getSupabaseClient();
    const normalizedPath = this.normalizeObjectPath(path);
    const { data } = client.storage.from(this.bucket).getPublicUrl(normalizedPath);
    return data.publicUrl;
  }
}
