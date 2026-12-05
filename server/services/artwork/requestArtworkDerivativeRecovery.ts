import { and, eq, lte, or } from 'drizzle-orm';
import { isEpsArtwork, isVectorArtwork } from '@shared/artworkPreview';
import { fileRecords, orderAttachments, orders, quoteAttachments, storagePlacements, storageProviderConfigs } from '@shared/schema';
import { db } from '../../db';
import { StaffOperationError, type StaffOperationTransaction } from '../../operations';
import { fingerprint } from '../../operations/readEvidence';
import { fileDerivativeRepository } from '../../storage/fileDerivative.repo';
import { storageRegistry } from '../storage/StorageRegistry';
import { isSupportedImageType, isThumbnailGenerationEnabled } from '../thumbnailGenerator';
import { THUMBNAIL_PENDING_RETRY_MS, triggerThumbnailGenerationForAuthorizedRead } from '../../workers/thumbnailWorker';
import type { ArtworkAccessVariant } from './ArtworkFileAccessService';

export const THUMBNAIL_UPLOADED_RECOVERY_AGE_MS = 5 * 60 * 1000;
type Selection = { organizationId:string; fileRecordId:string; variant:ArtworkAccessVariant };
type Recovery = Selection & {variant:'thumbnail'|'preview'};

/** Selection describes catalogued state; it does not fetch bytes or dispatch jobs. */
export async function selectArtworkContent(args:Selection, tx?:StaffOperationTransaction) {
  const store=tx??db;
  const [record]=await store.select().from(fileRecords).where(and(eq(fileRecords.organizationId,args.organizationId),eq(fileRecords.id,args.fileRecordId))).limit(1);
  if(!record || record.lifecycleState==='deleted') throw new StaffOperationError(404,'Artwork file is unavailable.');
  const derivative=args.variant==='original'?null:await fileDerivativeRepository.getPreferredByFileRecordIdAndType(record.id,args.variant,store);
  const status=args.variant==='original'?record.lifecycleState:derivative?.state??'missing';
  return {fileRecordId:record.id,variant:args.variant,status,
    authenticatedUrl:`/api/artwork/file-records/${encodeURIComponent(record.id)}/content?variant=${args.variant}`};
}

/** Check both canonical placement and physical presence. No retries or repairs here. */
export async function reviewArtworkRecovery(args:Recovery,tx?:StaffOperationTransaction) {
  const store=tx??db;
  const selected=await selectArtworkContent(args,tx);
  if(!isThumbnailGenerationEnabled() || !['missing','pending'].includes(selected.status))throw new StaffOperationError(409,'Derivative is not eligible for automatic generation.');
  const sources=await store.select({file:fileRecords,placement:storagePlacements,provider:storageProviderConfigs}).from(fileRecords)
    .innerJoin(storagePlacements,and(eq(storagePlacements.fileRecordId,fileRecords.id),eq(storagePlacements.placementRole,'canonical'),eq(storagePlacements.placementState,'active')))
    .innerJoin(storageProviderConfigs,and(eq(storageProviderConfigs.id,storagePlacements.providerConfigId),eq(storageProviderConfigs.organizationId,args.organizationId)))
    .where(and(eq(fileRecords.organizationId,args.organizationId),eq(fileRecords.id,args.fileRecordId))).limit(2);
  if(sources.length!==1)throw new StaffOperationError(409,'Original has no unique active canonical placement.');
  const {file,placement,provider}=sources[0];
  if(!['stored_hot','stored_warm','stored_cold'].includes(file.lifecycleState)||!(placement.objectKey||placement.localPathRef))throw new StaffOperationError(409,'Original is unavailable.');
  if(isEpsArtwork(file.originalFilename,file.mimeType)||(!isSupportedImageType(file.mimeType,file.originalFilename)&&!isVectorArtwork(file.originalFilename,file.mimeType)))throw new StaffOperationError(409,'Unsupported artwork type.');
  const recoverable=(t:typeof quoteAttachments|typeof orderAttachments)=>or(and(eq(t.thumbStatus,'uploaded'),lte(t.updatedAt,new Date(Date.now()-THUMBNAIL_UPLOADED_RECOVERY_AGE_MS))),and(eq(t.thumbStatus,'thumb_pending'),lte(t.updatedAt,new Date(Date.now()-THUMBNAIL_PENDING_RETRY_MS))));
  const [quote]=await store.select({id:quoteAttachments.id,updatedAt:quoteAttachments.updatedAt,status:quoteAttachments.thumbStatus}).from(quoteAttachments).where(and(eq(quoteAttachments.organizationId,args.organizationId),eq(quoteAttachments.fileRecordId,file.id),recoverable(quoteAttachments))).orderBy(quoteAttachments.id).limit(1);
  const [order]=quote?[]:await store.select({id:orderAttachments.id,updatedAt:orderAttachments.updatedAt,status:orderAttachments.thumbStatus}).from(orderAttachments).innerJoin(orders,and(eq(orders.id,orderAttachments.orderId),eq(orders.organizationId,args.organizationId))).where(and(eq(orderAttachments.fileRecordId,file.id),recoverable(orderAttachments))).orderBy(orderAttachments.id).limit(1);
  const target=quote??order;
  if(!target)throw new StaffOperationError(409,'No stale, eligible attachment for this original.');
  let exists:boolean;
  try {exists=(await storageRegistry.getAdapter(provider.providerType).verifyObject({providerConfig:provider,objectKey:placement.objectKey,localPathRef:placement.localPathRef})).exists;}
  catch {throw new StaffOperationError(503,'Original storage could not be verified.');}
  if(!exists)throw new StaffOperationError(409,'Original is missing; upload it again before recovery.');
  const derivative=await fileDerivativeRepository.getPreferredByFileRecordIdAndType(file.id,args.variant,store);
  if((derivative?.state??'missing')!==selected.status)throw new StaffOperationError(409,'Derivative state changed.');
  const details={fileRecordId:file.id,variant:args.variant,derivativeStatus:selected.status,originalVerified:true,attachmentType:quote?'quote' as const:'order' as const,attachmentId:target.id,attachmentStatus:target.status};
  return {summary:`Retry ${args.variant} generation for the verified original`,details,revision:fingerprint([details,target.updatedAt,file.updatedAt,file.checksum,placement,provider.updatedAt,derivative])};
}

export async function requestArtworkDerivativeRecovery(args:Recovery,revision:string) {
  // A queued read must not switch to a different original or newly selected attachment.
  const live=await reviewArtworkRecovery(args);
  if(live.revision!==revision)return;
  triggerThumbnailGenerationForAuthorizedRead({attachmentType:live.details.attachmentType,attachmentId:live.details.attachmentId,organizationId:args.organizationId,fileRecordId:args.fileRecordId});
}
