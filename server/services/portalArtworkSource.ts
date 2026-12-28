import type { ArtworkUploadSource } from './storage/StorageApplicationService';

export type StagedPortalArtwork = {
  uploadId: string;
  fileName: string;
  mimeType: string;
  note: string | null;
  source: Extract<ArtworkUploadSource, { kind: 'upload-session' }>;
};
