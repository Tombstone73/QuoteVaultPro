import { beforeAll, describe, expect, jest, test } from "@jest/globals";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { promises as fs } from "fs";
import path from "path";
import { Readable } from "stream";

jest.unstable_mockModule("../db", () => ({ db: {} }));
jest.unstable_mockModule("../services/artwork/ArtworkFileAccessService", () => ({ readArtworkFileForOrganization: jest.fn() }));
let inspect: typeof import("../services/artwork/ArtworkPdfSizeService").inspectArtworkPdfSize;
beforeAll(async () => { ({ inspectArtworkPdfSize: inspect } = await import("../services/artwork/ArtworkPdfSizeService")); });

// Set PH_TEST_EXIFTOOL=1 to exercise the installed binary with real uploads.
const rasterTest = process.env.PH_TEST_EXIFTOOL === "1" ? test : test.skip;
const raster = () => sharp({ create: { width: 600, height: 900, channels: 3, background: "#abc" } });

function addJfifDensity(jpeg: Buffer, unit: number) {
  const app0 = Buffer.from("ffe000104a46494600010100009600960000", "hex");
  app0[11] = unit;
  return Buffer.concat([jpeg.subarray(0, 2), app0, jpeg.subarray(2)]);
}

async function bytes() { const pdf = await PDFDocument.create(); pdf.addPage([162, 144]); return Buffer.from(await pdf.save()); }
function deps(buffer: Buffer) {
  return {
    loadUpload: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue({ uploadId: "up", organizationId: "tenant", createdByUserId: "staff", purpose: "order-attachment", status: "finalized", relativePath: "trusted.pdf", sizeBytes: buffer.length, originalFilename: "art.pdf", mimeType: "application/pdf", checksum: "sha", expiresAt: "2099-01-01T00:00:00Z" }),
    attachedFile: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue({ id: "canonical", originalFilename: "art.pdf", mimeType: "application/pdf", sizeBytes: buffer.length, checksum: "sha" }),
    readArtwork: jest.fn<(...args: any[]) => Promise<any>>().mockResolvedValue({ buffer, filename: "art.pdf", mimeType: "application/pdf" }),
    readLocal: jest.fn<(...args: any[]) => Promise<Buffer>>().mockResolvedValue(buffer),
  };
}
const args = { organizationId: "tenant", userId: "staff", source: { uploadId: "up" } };

describe("read-only artwork PDF size adapter", () => {
  test.each([
    { filename: "art.pdf", mimeType: "application/pdf", original: bytes, expected: { status: "succeeded", effectiveWidthInches: 2.25, effectiveHeightInches: 2, pages: [expect.objectContaining({ sourceBox: "MediaBox" })] } },
  ])("measures the original finalized upload $filename without altering it", checkUpload);

  rasterTest.each([
    { filename: "art.JPG", mimeType: "image/jpeg", original: () => raster().jpeg().withMetadata({ density: 300 }).toBuffer(), expected: { status: "succeeded", effectiveWidthInches: 2, effectiveHeightInches: 3 } },
    { filename: "rotated.tif", mimeType: "image/tiff", original: () => raster().withMetadata({ orientation: 6 }).tiff({ xres: 300 / 25.4, yres: 150 / 25.4, resolutionUnit: "inch" }).toBuffer(), expected: { status: "succeeded", effectiveWidthInches: 6, effectiveHeightInches: 2, pages: [expect.objectContaining({ sourceBox: "ImageResolution", rotation: 90 })] } },
    { filename: "metric.tiff", mimeType: "image/tiff", original: () => raster().tiff({ xres: 10, yres: 10, resolutionUnit: "cm" }).toBuffer(), expected: { status: "succeeded", effectiveWidthInches: 2.3622, effectiveHeightInches: 3.5433 } },
    { filename: "photoshop.jpg", mimeType: "image/jpeg", original: async () => {
      const jpeg = await raster().jpeg().toBuffer();
      // APP13 ResolutionInfo, 300 pixels per inch on each axis, with centimetre display units.
      const app13 = Buffer.from("ffed002c50686f746f73686f7020332e30003842494d03ed000000000010012c000000020002012c000000020002", "hex");
      return Buffer.concat([jpeg.subarray(0, 2), app13, jpeg.subarray(2)]);
    }, expected: { status: "succeeded", effectiveWidthInches: 2, effectiveHeightInches: 3 } },
    { filename: "no-density.jpeg", mimeType: "image/jpeg", original: () => raster().jpeg().toBuffer(), expected: { status: "failed", pages: [], errorCode: "INVALID_GEOMETRY" } },
    { filename: "unitless.jpg", mimeType: "image/jpeg", original: async () => addJfifDensity(await raster().jpeg().toBuffer(), 0), expected: { status: "failed", pages: [], errorCode: "INVALID_GEOMETRY" } },
    { filename: "conflicting.jpg", mimeType: "image/jpeg", original: async () => addJfifDensity(await raster().jpeg().withMetadata({ density: 300 }).toBuffer(), 1), expected: { status: "failed", pages: [], errorCode: "INVALID_GEOMETRY" } },
  ])("measures the original finalized upload $filename without altering it", checkUpload);

  async function checkUpload({ filename, mimeType, original, expected }: { filename: string; mimeType: string; original: () => Promise<Buffer>; expected: Record<string, unknown> }) {
    const root = await fs.mkdtemp(path.resolve("node_modules/.cache/pdf-size-upload-"));
    const previousRoot = process.env.FILE_STORAGE_ROOT; const previousTemp = process.env.FILE_UPLOAD_TEMP_ROOT;
    process.env.FILE_STORAGE_ROOT = root; process.env.FILE_UPLOAD_TEMP_ROOT = path.join(root, "temp");
    try {
      const uploads = await import("../services/chunkedUploads"); const buffer = await original();
      const upload = await uploads.createUploadSession({ organizationId: "tenant", createdByUserId: "staff", purpose: "order-attachment", filename, mimeType, sizeBytes: buffer.length });
      await uploads.writeUploadChunkFromStream({ uploadId: upload.uploadId, chunkIndex: 0, stream: Readable.from(buffer) });
      await uploads.finalizeUploadSession({ uploadId: upload.uploadId, organizationId: "tenant" });
      const before = await uploads.loadUploadSessionMeta(upload.uploadId);
      const result = await inspect({ ...args, source: { uploadId: upload.uploadId } });
      expect(result).toMatchObject(expected);
      expect(await uploads.loadUploadSessionMeta(upload.uploadId)).toEqual(before);
    } finally {
      if (previousRoot === undefined) delete process.env.FILE_STORAGE_ROOT; else process.env.FILE_STORAGE_ROOT = previousRoot;
      if (previousTemp === undefined) delete process.env.FILE_UPLOAD_TEMP_ROOT; else process.env.FILE_UPLOAD_TEMP_ROOT = previousTemp;
      await fs.rm(root, { recursive: true, force: true });
    }
  }
  test.each([{ organizationId: "other" }, { userId: "other" }])("rejects a different tenant or upload owner before reading bytes", async patch => {
    const dependency = deps(await bytes()); expect(await inspect({ ...args, ...patch }, dependency)).toBeNull(); expect(dependency.readLocal).not.toHaveBeenCalled();
  });
  test.each([{ status: "uploading" }, { linkedAt: "2026-01-01" }, { expiresAt: "2000-01-01" }, { mimeType: "text/plain", originalFilename: "art.txt" }, { sizeBytes: 30 * 1024 * 1024 }])("rejects unusable staged sources", async patch => {
    const dependency = deps(await bytes()); const current = await dependency.loadUpload(); dependency.loadUpload.mockResolvedValue({ ...current, ...patch });
    expect(await inspect(args, dependency)).toBeNull(); expect(dependency.readLocal).not.toHaveBeenCalled();
  });
  test("canonical reload uses original file resolution and retains its ID", async () => {
    const dependency = deps(await bytes());
    const result = await inspect({ ...args, source: { fileRecordId: "canonical" } }, dependency);
    expect(dependency.attachedFile).toHaveBeenCalledWith("tenant", "canonical");
    expect(dependency.readArtwork).toHaveBeenCalledWith({ organizationId: "tenant", fileRecordId: "canonical", variant: "original" });
    expect(result).toMatchObject({ status: "succeeded", fileIdentity: "canonical:sha" });
  });
  test("unlinked/quarantined or cross-tenant canonical records cannot be inspected", async () => {
    const dependency = deps(await bytes()); dependency.attachedFile.mockResolvedValue(null);
    expect(await inspect({ ...args, source: { fileRecordId: "quarantine" } }, dependency)).toBeNull(); expect(dependency.readArtwork).not.toHaveBeenCalled();
  });
  test("malformed PDF returns failed metadata and missing storage rejects safely", async () => {
    const dependency = deps(Buffer.from("bad")); expect(await inspect(args, dependency)).toMatchObject({ status: "failed", errorCode: "INVALID_PDF" });
    dependency.readLocal.mockRejectedValue(new Error("unavailable")); await expect(inspect(args, dependency)).rejects.toThrow("unavailable");
  });
});
