export const PORTAL_ARTWORK_DEFAULT_MAX_BYTES = 500 * 1024 * 1024;
export const PORTAL_ARTWORK_CHUNK_BYTES = 4 * 1024 * 1024;
export const PORTAL_ARTWORK_FORMATS = {
  'application/pdf': ['pdf'],
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/tiff': ['tif', 'tiff'],
} as const;

export type PortalArtworkMimeType = keyof typeof PORTAL_ARTWORK_FORMATS;

export function portalArtworkMimeType(fileName: string): PortalArtworkMimeType | undefined {
  const extension = fileName.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  return (Object.keys(PORTAL_ARTWORK_FORMATS) as PortalArtworkMimeType[]).find(mime =>
    PORTAL_ARTWORK_FORMATS[mime].some(supported => supported === extension));
}
