import crypto from "crypto";
import { createReadStream } from 'node:fs';
import fs from "fs/promises";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { StorageProviderConfig } from "@shared/schema";
import { normalizeS3CompatibleStorageProviderConfig } from "@shared/storageSettings";
import {
  computeChecksum,
  generateRelativePath,
  generateStoredFilename,
  getFileExtension,
} from "../../../utils/fileStorage";
import { resolveLocalStoragePath } from "../../localStoragePath";
import type {
  StorageProviderAdapter,
  StorageResourceContext,
  StoredObjectDescriptor,
} from "./StorageProviderAdapter";
import { normalizeRequestedStorageTarget } from "./StorageProviderAdapter";

function trimSlashes(value?: string | null): string {
  return (value || "").trim().replace(/^\/+|\/+$/g, "");
}

function buildRelativePath(resource: StorageResourceContext, storedFilename: string, pathPrefix?: string | null): string {
  const base = generateRelativePath({
    organizationId: resource.organizationId,
    resourceType: resource.resourceType,
    resourceId: resource.resourceId,
    orderNumber: resource.orderNumber ?? undefined,
    lineItemId: resource.lineItemId ?? undefined,
    storedFilename,
  });

  const prefix = trimSlashes(pathPrefix);
  return prefix ? `${prefix}/${base}` : base;
}

function buildDirectUploadKey(organizationId: string, fileName?: string | null, pathPrefix?: string | null): string {
  const prefix = trimSlashes(pathPrefix) || "uploads";
  const rawName = (fileName || "upload.bin").trim() || "upload.bin";
  const sanitizedName = rawName.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").slice(-120) || "upload.bin";
  return `${prefix}/${organizationId}/${crypto.randomUUID()}-${sanitizedName}`;
}

export class S3CompatibleStorageAdapter implements StorageProviderAdapter {
  readonly providerType: StorageProviderConfig["providerType"] = "s3";

  private createClient(config: StorageProviderConfig, streaming = false): { client: S3Client; normalized: ReturnType<typeof normalizeS3CompatibleStorageProviderConfig> } {
    const normalized = normalizeS3CompatibleStorageProviderConfig(config.configJson);
    if (!normalized.bucketName.trim()) {
      throw new Error("Bucket name is required.");
    }
    if (!normalized.region.trim()) {
      throw new Error("Region is required.");
    }
    if (!normalized.endpoint.trim()) {
      throw new Error("Endpoint is required.");
    }
    if (!normalized.accessKeyId.trim()) {
      throw new Error("Access key ID is required.");
    }
    if (!normalized.secretAccessKeyConfigured || !normalized.secretAccessKey) {
      throw new Error("Secret access key is required.");
    }

    return {
      normalized,
      client: new S3Client({
        region: normalized.region,
        endpoint: normalized.endpoint,
        forcePathStyle: normalized.forcePathStyle,
        ...(streaming ? { requestChecksumCalculation: 'WHEN_REQUIRED' as const } : {}),
        credentials: {
          accessKeyId: normalized.accessKeyId,
          secretAccessKey: normalized.secretAccessKey,
        },
      }),
    };
  }

  async validateConfig(config: StorageProviderConfig): Promise<{ valid: boolean; error: string | null; validatedAt: Date }> {
    try {
      const { client, normalized } = this.createClient(config);
      await client.send(new HeadBucketCommand({ Bucket: normalized.bucketName }));
      return { valid: true, error: null, validatedAt: new Date() };
    } catch (error: any) {
      return {
        valid: false,
        error: error?.message || "Failed to validate S3-compatible provider configuration.",
        validatedAt: new Date(),
      };
    }
  }

  async initiateUpload(input: {
    organizationId: string;
    fileName?: string | null;
    fileSizeBytes: number;
    requestedTarget?: string | null;
    providerConfig: StorageProviderConfig;
  }): Promise<{
    storageTarget: "supabase" | "local_dev" | "s3";
    maxCloudBytes: number;
    method: "PUT" | "ATOMIC";
    url?: string;
    path?: string;
    token?: string;
    message?: string;
  }> {
    const { client, normalized } = this.createClient(input.providerConfig);
    const key = buildDirectUploadKey(input.organizationId, input.fileName, normalized.pathPrefix);
    const url = await getSignedUrl(
      client,
      new PutObjectCommand({
        Bucket: normalized.bucketName,
        Key: key,
      }),
      { expiresIn: 900 },
    );

    return {
      storageTarget: "s3",
      maxCloudBytes: Number.MAX_SAFE_INTEGER,
      method: "PUT",
      url,
      path: key,
    };
  }

  async putObject(input: {
    buffer: Buffer;
    originalFilename: string;
    mimeType: string;
    requestedTarget?: string | null;
    providerConfig: StorageProviderConfig;
    resource: StorageResourceContext;
  }): Promise<StoredObjectDescriptor> {
    const { client, normalized } = this.createClient(input.providerConfig);
    const requestedTarget = normalizeRequestedStorageTarget(input.requestedTarget);
    const storedFilename = requestedTarget ? requestedTarget.split("/").pop() ?? input.originalFilename : generateStoredFilename(input.originalFilename);
    const objectKey = requestedTarget ?? buildRelativePath(input.resource, storedFilename, normalized.pathPrefix);
    const checksum = computeChecksum(input.buffer);
    const extension = getFileExtension(input.originalFilename);

    await client.send(new PutObjectCommand({
      Bucket: normalized.bucketName,
      Key: objectKey,
      Body: input.buffer,
      ContentType: input.mimeType || "application/octet-stream",
    }));

    return {
      providerType: this.providerType,
      storageTarget: "s3",
      bucket: normalized.bucketName,
      objectKey,
      localPathRef: null,
      checksum,
      sizeBytes: input.buffer.length,
      mimeType: input.mimeType,
      originalFilename: input.originalFilename,
      storedFilename,
      extension,
      persistenceConfirmed: true,
    };
  }

  async readObject(input: {
    providerConfig: StorageProviderConfig;
    objectKey?: string | null;
    localPathRef?: string | null;
  }): Promise<Buffer> {
    if (!input.objectKey) {
      throw new Error("Missing object key for S3-compatible read.");
    }
    const { client, normalized } = this.createClient(input.providerConfig);
    const response = await client.send(new GetObjectCommand({
      Bucket: normalized.bucketName,
      Key: input.objectKey,
    }));
    const body: any = response.Body;
    if (!body?.transformToByteArray) {
      throw new Error("S3-compatible read returned an unsupported body.");
    }
    return Buffer.from(await body.transformToByteArray());
  }

  async copyObjectWithinProvider(input: {
    providerConfig: StorageProviderConfig;
    sourceObjectKey?: string | null;
    sourceLocalPathRef?: string | null;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
    checksum?: string | null;
    requestedTarget?: string | null;
    resource: StorageResourceContext;
  }): Promise<StoredObjectDescriptor> {
    if (!input.sourceObjectKey) {
      throw new Error("Missing object key for S3-compatible copy.");
    }
    const { client, normalized } = this.createClient(input.providerConfig);
    const requestedTarget = normalizeRequestedStorageTarget(input.requestedTarget);
    const storedFilename = requestedTarget ? requestedTarget.split("/").pop() ?? input.originalFilename : generateStoredFilename(input.originalFilename);
    const objectKey = requestedTarget ?? buildRelativePath(input.resource, storedFilename, normalized.pathPrefix);
    await client.send(new CopyObjectCommand({
      Bucket: normalized.bucketName,
      Key: objectKey,
      CopySource: `${encodeURIComponent(normalized.bucketName)}/${input.sourceObjectKey.split("/").map(encodeURIComponent).join("/")}`,
      ContentType: input.mimeType || "application/octet-stream",
      MetadataDirective: "COPY",
    }));

    return {
      providerType: this.providerType,
      storageTarget: "s3",
      bucket: normalized.bucketName,
      objectKey,
      localPathRef: null,
      checksum: input.checksum ?? null,
      sizeBytes: Math.max(0, Number(input.sizeBytes || 0)),
      mimeType: input.mimeType || "application/octet-stream",
      originalFilename: input.originalFilename,
      storedFilename,
      extension: getFileExtension(input.originalFilename),
      persistenceConfirmed: true,
    };
  }

  async finalizeUpload(input: {
    sourceRelativePath: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
    checksum?: string | null;
    extension?: string | null;
    storedFilename?: string | null;
    requestedTarget?: string | null;
    providerConfig: StorageProviderConfig;
    resource: StorageResourceContext;
  }): Promise<StoredObjectDescriptor> {
    const absolutePath = resolveLocalStoragePath(input.sourceRelativePath);
    if ((await fs.stat(absolutePath)).size !== input.sizeBytes) throw new Error('Staged artwork size changed before storage.');
    const { client, normalized } = this.createClient(input.providerConfig, true);
    const target = normalizeRequestedStorageTarget(input.requestedTarget);
    const storedFilename = input.storedFilename ?? (target?.split('/').pop() || generateStoredFilename(input.originalFilename));
    const objectKey = target ?? buildRelativePath(input.resource, storedFilename, normalized.pathPrefix);
    const Bucket = normalized.bucketName;
    const source = createReadStream(absolutePath);
    try {
      await client.send(new PutObjectCommand({ Bucket, Key: objectKey, Body: source,
        ContentLength: input.sizeBytes, ContentType: input.mimeType || 'application/octet-stream' }));
      const verified = await client.send(new HeadObjectCommand({ Bucket, Key: objectKey }));
      if (verified.ContentLength !== input.sizeBytes) throw new Error('Storage could not verify the original file size.');
    } catch (error) {
      if (!target) await client.send(new DeleteObjectCommand({ Bucket, Key: objectKey })).catch(() => undefined);
      throw error;
    } finally { source.destroy(); }

    return {
      providerType: this.providerType, storageTarget: 's3', bucket: Bucket, objectKey, localPathRef: null,
      checksum: input.checksum ?? null,
      sizeBytes: input.sizeBytes,
      originalFilename: input.originalFilename, mimeType: input.mimeType, storedFilename,
      extension: input.extension ?? getFileExtension(input.originalFilename), persistenceConfirmed: true,
    };
  }

  async getDownloadHandle(input: {
    providerConfig: StorageProviderConfig;
    objectKey?: string | null;
    localPathRef?: string | null;
  }): Promise<{ kind: "signed_url" | "local_path"; value: string }> {
    if (!input.objectKey) {
      throw new Error("Missing object key for S3-compatible download.");
    }
    const { client, normalized } = this.createClient(input.providerConfig);
    const signedUrl = await getSignedUrl(
      client,
      new GetObjectCommand({
        Bucket: normalized.bucketName,
        Key: input.objectKey,
      }),
      { expiresIn: 3600 },
    );
    return { kind: "signed_url", value: signedUrl };
  }

  async deleteObject(input: {
    providerConfig: StorageProviderConfig;
    objectKey?: string | null;
    localPathRef?: string | null;
  }): Promise<boolean> {
    if (!input.objectKey) {
      return false;
    }
    const { client, normalized } = this.createClient(input.providerConfig);
    await client.send(new DeleteObjectCommand({
      Bucket: normalized.bucketName,
      Key: input.objectKey,
    }));
    return true;
  }

  async objectExists(input: {
    providerConfig: StorageProviderConfig;
    objectKey?: string | null;
    localPathRef?: string | null;
  }): Promise<boolean> {
    if (!input.objectKey) {
      return false;
    }
    try {
      const { client, normalized } = this.createClient(input.providerConfig);
      await client.send(new HeadObjectCommand({
        Bucket: normalized.bucketName,
        Key: input.objectKey,
      }));
      return true;
    } catch (error: any) {
      const status = error?.$metadata?.httpStatusCode;
      const code = error?.name || error?.Code;
      if (status === 404 || code === "NotFound" || code === "NoSuchKey") {
        return false;
      }
      throw error;
    }
  }

  async verifyObject(input: {
    providerConfig: StorageProviderConfig;
    objectKey?: string | null;
    localPathRef?: string | null;
  }): Promise<{ exists: boolean; verifiedAt: Date }> {
    return {
      exists: await this.objectExists(input),
      verifiedAt: new Date(),
    };
  }
}

export const s3CompatibleStorageAdapter = new S3CompatibleStorageAdapter();
