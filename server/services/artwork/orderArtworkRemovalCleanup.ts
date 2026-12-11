import { and, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import { aiMessageAttachments, assetLinks, assets, assetVariants, fileDerivatives, fileRecords, inboundOrderFiles, lineItemArtwork, lineItemFiles, lineItemProofVersions, orderAttachments, orders, portalStorefrontCartFiles, portalStorefrontCarts, quoteAttachmentPages, quoteAttachments, storageJobs, storagePlacements, storageProviderConfigs } from '@shared/schema';
import { db } from '../../db';
import { fingerprint } from '../../operations/readEvidence';
import type { StaffOperationTransaction } from '../../operations';
import { countLiveStorageReferences, deleteStoredObjectKeysIfUnreferenced } from '../storage/storageReferenceGuard';

/** Private identities and keys never leave this module. The reviewed digest prevents
 * a replaced placement/derivative being substituted between GO and cleanup. */
export async function reviewRemovalCleanup(org: string, file: string, removedLinkIds: string[], store: Pick<typeof db,'select'> = db) {
  // A previous removal can leave an orphan asset while a second line still
  // owns the original. Include it when the last owner is removed, by canonical
  // identity only. Never exclude an asset with a surviving link from the guard.
  const rows = await store.select({id:assets.id,linkId:assetLinks.id}).from(assets)
    .leftJoin(assetLinks,eq(assetLinks.assetId,assets.id))
    .where(and(eq(assets.organizationId,org),eq(assets.fileRecordId,file))).orderBy(assets.id,assetLinks.id);
  const surviving = new Set(rows.filter(r=>r.linkId && !removedLinkIds.includes(r.linkId)).map(r=>r.id));
  const assetIds = Array.from(new Set(rows.filter(r=>!surviving.has(r.id)).map(r=>r.id)));
  const placements = await store.select({id:storagePlacements.id, provider:storageProviderConfigs.id, providerRevision:storageProviderConfigs.updatedAt, providerType:storageProviderConfigs.providerType, checksum:storagePlacements.checksum,key:storagePlacements.objectKey, path:storagePlacements.localPathRef, bucket:storagePlacements.bucket,role:storagePlacements.placementRole})
    .from(storagePlacements).innerJoin(fileRecords,and(eq(fileRecords.id,storagePlacements.fileRecordId),eq(fileRecords.organizationId,org)))
    .innerJoin(storageProviderConfigs,and(eq(storageProviderConfigs.id,storagePlacements.providerConfigId),eq(storageProviderConfigs.organizationId,org)))
    .where(and(eq(storagePlacements.fileRecordId,file),eq(storagePlacements.placementState,'active'))).orderBy(storagePlacements.id);
  const derivatives = await store.select({id:fileDerivatives.id, key:fileDerivatives.objectKey, placement:fileDerivatives.sourcePlacementId, bucket:fileDerivatives.bucket,state:fileDerivatives.state}).from(fileDerivatives)
    .where(and(eq(fileDerivatives.fileRecordId,file),ne(fileDerivatives.state,'deleted'))).orderBy(fileDerivatives.id);
  const variants = assetIds.length ? await store.select({id:assetVariants.id,key:assetVariants.key,status:assetVariants.status}).from(assetVariants)
    .where(and(eq(assetVariants.organizationId,org),inArray(assetVariants.assetId,assetIds))).orderBy(assetVariants.id) : [];
  const revision = fingerprint([placements, derivatives, variants, assetIds]);
  const placement = placements[0];
  const keys = Array.from(new Set([placement?.path || placement?.key,...derivatives.map(d=>d.key),...variants.map(v=>v.key)].filter((k):k is string=>!!k)));
  const supported = placements.length===1 && placement.role==='canonical' && (placement.providerType==='local_filesystem'?!!placement.path && (!placement.key||placement.key===placement.path):!!placement.key && !placement.path) &&
    variants.every(v=>v.status!=='pending') &&
    derivatives.every(d=>d.placement===placement.id && d.bucket===placement.bucket && !!d.key && d.state!=='pending') &&
    keys.every(k=>k===k.trim() && !/[\\:%?#\x00-\x1f]/.test(k) && !k.split('/').some(part=>!part||part==='.'||part==='..'));
  return {revision, assetIds, derivativeIds:derivatives.map(d=>d.id),variantIds:variants.map(v=>v.id),
    async afterCommit() {
      if(!supported)return;
      const args={organizationId:org,fileRecordId:file,sourcePlacementId:placement.id,keys,exclusions:{assetIds,derivativeIds:derivatives.map(d=>d.id)}};
      // Shared files usually stop here without acquiring cleanup locks.
      const [inboundOriginal] = await db.select({ id: inboundOrderFiles.id }).from(inboundOrderFiles)
        .where(eq(inboundOrderFiles.fileRecordId, file)).limit(1);
      if (inboundOriginal || (await countLiveStorageReferences(args)).totalLiveReferences) return;
      try { await db.transaction(async tx=>{
        // Legacy writers can insert a key-only alias without touching the canonical
        // row. Prevent phantom references during the last check and delete. Do not
        // wait on a busy writer: preserving bytes is always the safe fallback.
        await tx.execute(sql`lock table ${assets}, ${assetLinks}, ${assetVariants}, ${fileRecords}, ${storagePlacements}, ${storageProviderConfigs}, ${fileDerivatives}, ${lineItemArtwork}, ${lineItemFiles}, ${orderAttachments}, ${orders}, ${quoteAttachments}, ${quoteAttachmentPages}, ${inboundOrderFiles}, ${aiMessageAttachments}, ${portalStorefrontCarts}, ${portalStorefrontCartFiles}, ${lineItemProofVersions}, ${storageJobs} in share row exclusive mode nowait`);
        if((await reviewRemovalCleanup(org,file,[],tx)).revision!==revision)return;
        if(await otherOwners(tx))return;
        const result=await deleteStoredObjectKeysIfUnreferenced(args);
        if(result.skipped || result.failedKeys.length || !keys.every(k=>result.deletedKeys.includes(k)))return;
        if(derivatives.length)await tx.delete(fileDerivatives).where(and(eq(fileDerivatives.fileRecordId,file),inArray(fileDerivatives.id,args.exclusions.derivativeIds)));
        if(assetIds.length)await tx.delete(assets).where(and(eq(assets.organizationId,org),eq(assets.fileRecordId,file),inArray(assets.id,assetIds)));
        await tx.update(storagePlacements).set({placementState:'deleted'}).where(eq(storagePlacements.id,placement.id));
        await tx.update(fileRecords).set({lifecycleState:'deleted',updatedAt:new Date()}).where(and(eq(fileRecords.organizationId,org),eq(fileRecords.id,file)));
      }); }catch{console.warn('[OrderArtwork] Postcommit cleanup not confirmed',{organizationId:org,fileRecordId:file});}
    }};

  async function otherOwners(tx:StaffOperationTransaction){
    const aliases=keys.flatMap(k=>[k,'/'+k,'titan-private/'+k,'/titan-private/'+k]);
    // Unlike tenant-visible business reads, collision checks must also see other
    // tenants sharing a backend. No foreign rows are projected to the reviewer.
    const result=await tx.execute(sql`select 1 where exists(select 1 from ${lineItemArtwork} where ${lineItemArtwork.fileRecordId}=${file} and ${lineItemArtwork.status}='current')
      or exists(select 1 from ${inboundOrderFiles} where ${inboundOrderFiles.fileRecordId}=${file})
      or exists(select 1 from ${storageJobs} where (${storageJobs.fileRecordId}=${file} or ${storageJobs.sourcePlacementId}=${placement.id}) and ${storageJobs.state}::text in ('queued','running','retryable_failed'))
      or exists(select 1 from ${storagePlacements} where ${storagePlacements.id}<>${placement.id} and ${storagePlacements.placementState}<>'deleted' and ${or(eq(storagePlacements.fileRecordId,file),inArray(storagePlacements.objectKey,aliases),inArray(storagePlacements.localPathRef,aliases))})
      or exists(select 1 from ${fileDerivatives} where ${inArray(fileDerivatives.objectKey,aliases)} and ${fileDerivatives.state}<>'deleted' and ${derivatives.length?notInArray(fileDerivatives.id,derivatives.map(d=>d.id)):sql`true`})
      or exists(select 1 from ${assetVariants} where ${inArray(assetVariants.key,aliases)} and ${variants.length?notInArray(assetVariants.id,variants.map(v=>v.id)):sql`true`})
      or exists(select 1 from ${assetLinks} where ${assetIds.length?inArray(assetLinks.assetId,assetIds):sql`false`})
      or exists(select 1 from ${assets} where ${or(eq(assets.fileRecordId,file),inArray(assets.fileKey,aliases))} and ${assetIds.length?notInArray(assets.id,assetIds):sql`true`})
      or exists(select 1 from ${orderAttachments} where ${or(eq(orderAttachments.fileRecordId,file),...[orderAttachments.fileUrl,orderAttachments.relativePath,orderAttachments.thumbKey,orderAttachments.previewKey,orderAttachments.thumbnailRelativePath].map(col=>inArray(col,aliases)))})
      or exists(select 1 from ${quoteAttachments} where ${or(eq(quoteAttachments.fileRecordId,file),...[quoteAttachments.fileUrl,quoteAttachments.relativePath,quoteAttachments.thumbKey,quoteAttachments.previewKey].map(col=>inArray(col,aliases)))})
      or exists(select 1 from ${lineItemFiles} where ${lineItemFiles.status}='active' and ${or(eq(lineItemFiles.fileRecordId,file),inArray(lineItemFiles.storagePath,aliases),inArray(lineItemFiles.storageKey,aliases))})
      or exists(select 1 from ${quoteAttachmentPages} where ${or(inArray(quoteAttachmentPages.thumbKey,aliases),inArray(quoteAttachmentPages.previewKey,aliases))})`);
    return result.rows.length>0;
  }
}
