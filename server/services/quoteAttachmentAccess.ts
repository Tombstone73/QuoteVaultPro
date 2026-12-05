import { quoteFileAccess } from '@shared/quoteFileAccess';
import { enrichAttachmentWithUrls, resolveOriginalFileAccess } from '../lib/supabaseObjectHelpers';

export async function enrichQuoteAttachment(row: Parameters<typeof enrichAttachmentWithUrls>[0], options?: Parameters<typeof enrichAttachmentWithUrls>[1]) {
  const access = quoteFileAccess(row);
  if (access.kind === 'canonical') return enrichAttachmentWithUrls({ ...row,fileUrl:null,fileKey:null }, options);
  return { ...row, fileUrl:access.referenceUrl, sourceKind:access.kind, referenceUrl:access.referenceUrl, originalUrl:access.referenceUrl, downloadUrl:access.referenceUrl,
    thumbUrl:null,previewUrl:null,pages:[],objectPath:null,availabilityStatus:access.referenceUrl?'available':'missing' };
}

export async function quoteOriginalAccess(row: Parameters<typeof resolveOriginalFileAccess>[0]) {
  const access=quoteFileAccess(row);
  if (access.kind==='canonical') return resolveOriginalFileAccess({...row,fileUrl:null,fileKey:null});
  return { downloadUrl:access.referenceUrl, displayFilename:row.originalFilename || row.fileName || 'Attachment', availabilityStatus:access.referenceUrl?'available':'missing' };
}
