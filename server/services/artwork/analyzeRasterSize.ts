import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { InboundPdfSizeAnalysis } from "@shared/inboundPdfSizeAnalysis";
import { unavailablePdfAnalysis } from "./analyzePdfSize";

type RasterType = "JPEG" | "TIFF";
type Tags = Record<string, unknown>;
const MAX_CACHED_MEASUREMENTS = 64;
const measurements = new Map<string, Promise<InboundPdfSizeAnalysis>>();

function readTags(bytes: Uint8Array) {
  return new Promise<Tags>((resolve, reject) => {
    // Read only the original via stdin. Group and instance names retain competing metadata.
    const child = execFile("exiftool", [
      "-config", "", "-j", "-n", "-a", "-G1:4", "-FileType", "-ImageWidth", "-ImageHeight",
      "-XResolution", "-YResolution", "-ResolutionUnit", "-Orientation", "-Error", "-",
    ], { timeout: 8_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024, windowsHide: true }, (error, output) => {
      if (error) { reject(error); return; }
      try { resolve(JSON.parse(output)[0]); }
      catch (parseError) { reject(parseError); }
    });
    child.stdin?.on("error", () => {}); // execFile reports spawn and read failures.
    child.stdin?.end(bytes);
  });
}

function values(tags: Tags, group: string, name: string): unknown[] {
  return Object.entries(tags).filter(([key]) => {
    const parts = key.split(":");
    return parts[0] === group && parts.at(-1) === name;
  }).map(([, value]) => value);
}

// An absent tag is undefined. Repeated, conflicting or nonnumeric tags are invalid.
function numberTag(tags: Tags, group: string, name: string) {
  const entries = values(tags, group, name);
  if (!entries.length) return undefined;
  const first = entries[0];
  return typeof first === "number" && Number.isFinite(first) && entries.every(value => value === first) ? first : NaN;
}

function geometry(tags: Tags, type: RasterType) {
  const [fileType] = values(tags, "File", "FileType");
  if ((fileType !== type && !(type === "TIFF" && fileType === "BTF"))
    || Object.keys(tags).some(key => key.split(":").at(-1) === "Error")) return null;
  const primary = type === "JPEG" ? "File" : "IFD0";
  const pixelWidth = numberTag(tags, primary, "ImageWidth");
  const pixelHeight = numberTag(tags, primary, "ImageHeight");
  if (!pixelWidth || !pixelHeight || pixelWidth <= 0 || pixelHeight <= 0) return null;

  let density: [number, number] | undefined;
  for (const group of ["JFIF", "IFD0", "XMP-tiff", "Photoshop"]) {
    const x = numberTag(tags, group, "XResolution");
    const y = numberTag(tags, group, "YResolution");
    // Photoshop ResolutionInfo is stored in pixels per inch regardless of the display units.
    const inch = group === "JFIF" ? 1 : 2;
    const unit = group === "Photoshop" && (x !== undefined || y !== undefined) ? inch : numberTag(tags, group, "ResolutionUnit");
    if (unit === undefined || unit === inch - 1) continue;
    const factor = unit === inch ? 1 : unit === inch + 1 ? 2.54 : null;
    if (!factor || !x || !y || x <= 0 || y <= 0) return null;
    const candidate: [number, number] = [x * factor, y * factor];
    // Equivalent rational centimetre and inch tags may differ by rounding.
    if (density && (Math.abs(candidate[0] - density[0]) > 0.01 || Math.abs(candidate[1] - density[1]) > 0.01)) return null;
    density ??= candidate;
  }
  if (!density) return null;

  const exifOrientation = numberTag(tags, "IFD0", "Orientation");
  const xmpOrientation = numberTag(tags, "XMP-tiff", "Orientation");
  if (exifOrientation !== undefined && xmpOrientation !== undefined && exifOrientation !== xmpOrientation) return null;
  const orientation = exifOrientation ?? xmpOrientation ?? 1;
  if (!Number.isInteger(orientation) || orientation < 1 || orientation > 8) return null;

  const width = Math.round(pixelWidth / density[0] * 10_000) / 10_000;
  const height = Math.round(pixelHeight / density[1] * 10_000) / 10_000;
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return null;
  const rotation = orientation === 3 ? 180 : [5, 8].includes(orientation) ? 270 : [6, 7].includes(orientation) ? 90 : 0;
  return { widthInches: orientation >= 5 ? height : width, heightInches: orientation >= 5 ? width : height, rotation };
}

export async function analyzeRasterSize(bytes: Uint8Array, type: RasterType, organizationId: string, fileIdentity: string) {
  // Limit ExifTool to the expected raster formats even if the original name was mislabeled.
  const signature = Buffer.from(bytes.subarray(0, 4)).toString("hex");
  const matches = type === "JPEG" ? signature.startsWith("ffd8ff") : ["49492a00", "4d4d002a", "49492b00", "4d4d002b"].includes(signature);
  if (!matches) return unavailablePdfAnalysis("INVALID_GEOMETRY", fileIdentity);
  // Callers authorize access to the original first. Both views can reuse work for the same original bytes.
  const key = organizationId + ":" + type + ":" + createHash("sha256").update(bytes).digest("hex");
  let result = measurements.get(key);
  if (!result) {
    result = readTags(bytes).then(tags => {
      const size = tags && geometry(tags, type);
      if (!size) return unavailablePdfAnalysis("INVALID_GEOMETRY", null);
      return {
        status: "succeeded", analyzedAt: new Date().toISOString(), fileIdentity: null, pageCount: 1,
        pages: [{ pageNumber: 1, sourceBox: "ImageResolution", ...size }], uniformPageSize: true,
        effectiveWidthInches: size.widthInches, effectiveHeightInches: size.heightInches, units: "in", errorCode: null,
      } satisfies InboundPdfSizeAnalysis;
    }).catch((error: NodeJS.ErrnoException) => {
      if (measurements.get(key) === result) measurements.delete(key);
      return unavailablePdfAnalysis(error.code === "ENOENT" ? "UNAVAILABLE" : "READ_FAILED", null);
    });
    if (measurements.size >= MAX_CACHED_MEASUREMENTS) measurements.delete(measurements.keys().next().value!);
    measurements.set(key, result);
  }
  return { ...await result, fileIdentity };
}
