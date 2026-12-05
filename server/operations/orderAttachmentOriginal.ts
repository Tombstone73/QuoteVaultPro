import { and,eq,or } from 'drizzle-orm';
import { z } from 'zod';
import { assets,assetLinks,fileRecords,lineItemArtwork,lineItemFiles,lineItemProofVersions,orderAttachments,orderAuditLog,orderLineItems,orders,storagePlacements } from '@shared/schema';
import { defaultNewProductionArtworkAllocation } from '@shared/artworkAllocation';
import { canonicalArtworkWriteService } from '../services/artwork/CanonicalArtworkWriteService';
import { autoSyncCanonicalProofForLineItem } from '../services/proofingService';
import { db } from '../db';
import { assertArtworkHeaderNotExecutable } from '../services/artworkUploadValidation';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const target=z.object({orderId:z.string().uuid(),sourceId:z.string().uuid(),source:z.enum(['current_document','order_attachment']).default('current_document'),description:z.string().trim().max(2000).nullish()}).strict();
type Stored={fileRecordId:string;fileName:string;mimeType:string;sizeBytes:number;checksum:string|null;storedFilename?:string|null;extension?:string|null};
const fileFields={orderLineItemId:z.string().uuid().nullish(),role:z.enum(['artwork','proof','reference','customer_po','setup','output','other']).optional(),side:z.enum(['front','back','both','na']).optional(),isPrimary:z.boolean().optional(),productionQuantity:z.number().int().positive().nullish(),replacesArtworkId:z.string().uuid().nullish(),proofingEdit:z.boolean().optional()};
type Options={role?:typeof orderAttachments.$inferSelect.role;side?:typeof orderAttachments.$inferSelect.side;isPrimary?:boolean;description?:string|null;userId:string|null;userName?:string|null;orderId:string;organizationId:string;quoteId?:string|null;orderLineItemId?:string|null;productionQuantity?:number|null;productionGroupId?:string|null;replacesArtworkId?:string|null;proofingEdit?:boolean;fileUpload?:boolean;mirrorProof?:boolean;assetLink?:boolean};
async function orderScope(org:string,id:string,tx?:StaffOperationTransaction){
  const q=(tx??db).select({id:orders.id,number:orders.orderNumber,quoteId:orders.quoteId}).from(orders).where(and(eq(orders.organizationId,org),eq(orders.id,id))).limit(1);
  const [order]=await(tx?q.for('update'):q);if(!order)throw new StaffOperationError(404,'Order not found');return order;
}
async function lineScope(org:string,orderId:string,lineId:string,tx?:StaffOperationTransaction){
  const r=tx??db,q=r.select().from(orderLineItems).where(and(eq(orderLineItems.id,lineId),eq(orderLineItems.orderId,orderId))).limit(1);
  const [line]=await(tx?q.for('update'):q);if(!line)throw new StaffOperationError(404,'Order line not found');
  const proofs=await r.select().from(lineItemProofVersions).where(and(eq(lineItemProofVersions.organizationId,org),eq(lineItemProofVersions.lineItemId,lineId))).orderBy(lineItemProofVersions.id);
  const artwork=await r.select().from(lineItemArtwork).where(and(eq(lineItemArtwork.organizationId,org),eq(lineItemArtwork.lineItemId,lineId))).orderBy(lineItemArtwork.id);
  return fingerprint([line,proofs,artwork]);
}
async function fileEffects(tx:StaffOperationTransaction,i:Options,row:typeof orderAttachments.$inferSelect,path:string|null){
  if(i.assetLink){const [asset]=await tx.insert(assets).values({organizationId:i.organizationId,fileRecordId:row.fileRecordId,fileKey:row.fileRecordId?null:row.fileUrl,fileName:row.fileName,mimeType:row.mimeType,sizeBytes:row.fileSize}).returning({id:assets.id});await tx.insert(assetLinks).values({organizationId:i.organizationId,assetId:asset.id,parentType:'order',parentId:i.orderId,role:'attachment'});}
  if(!i.fileUpload)return;
  if(!i.userId)throw new StaffOperationError(403,'Staff actor required');
  if(i.orderLineItemId && (row.role!=='proof'||i.mirrorProof)){
    if(!path)throw new StaffOperationError(409,'Original placement unavailable');
    await tx.insert(lineItemFiles).values({organizationId:i.organizationId,orderId:i.orderId,lineItemId:i.orderLineItemId,role:'original',status:'active',fileRecordId:row.fileRecordId,sourceOrderAttachmentId:row.id,storagePath:path,storageKey:path,originalFilename:row.fileName,mimeType:row.mimeType||'application/octet-stream',sizeBytes:row.sizeBytes??row.fileSize??0,createdByUserId:i.userId});
    await autoSyncCanonicalProofForLineItem(tx,{organizationId:i.organizationId,lineItemId:i.orderLineItemId,actorUserId:i.userId,reason:'artwork_saved'});
  }
  await tx.insert(orderAuditLog).values({orderId:i.orderId,userId:i.userId,userName:i.userName,actionType:'file_uploaded',note:`File attached: ${row.fileName} (${row.role})`,metadata:{fileId:row.id,fileName:row.fileName,role:row.role,side:row.side}});
}
// Both finalized browser uploads and reviewed canonical documents link here.
// This writer never accepts an external URL, provider key, or client-selected tenant.
export async function linkOrderOriginal(tx:StaffOperationTransaction,i:Options,f:Stored){
  const order=await orderScope(i.organizationId,i.orderId,tx);
  if(i.orderLineItemId)await lineScope(i.organizationId,i.orderId,i.orderLineItemId,tx);
  const [record]=await tx.select({id:fileRecords.id}).from(fileRecords).where(and(eq(fileRecords.id,f.fileRecordId),eq(fileRecords.organizationId,i.organizationId))).limit(1).for('share');
  if(!record)throw new StaffOperationError(404,'Original file unavailable');
  const quantity=i.orderLineItemId&&(i.role==='artwork'||i.role==='output')?i.productionQuantity??defaultNewProductionArtworkAllocation(i.role):null;
  if(i.orderLineItemId&&i.role==='artwork')await canonicalArtworkWriteService.attachSourceArtwork({tx,organizationId:i.organizationId,orderId:i.orderId,lineItemId:i.orderLineItemId,fileRecordId:f.fileRecordId,side:i.side,allocationQuantity:quantity,allocationGroupId:i.productionGroupId??null,actorUserId:i.userId,replacesArtworkId:i.replacesArtworkId,proofingEdit:i.proofingEdit});
  const [row]=await tx.insert(orderAttachments).values({orderId:i.orderId,quoteId:order.quoteId,orderLineItemId:i.orderLineItemId??null,fileRecordId:f.fileRecordId,uploadedByUserId:i.userId,uploadedByName:i.userName,productionQuantity:quantity,productionGroupId:i.productionGroupId??null,
    fileName:f.fileName,originalFilename:f.fileName,mimeType:f.mimeType,fileSize:f.sizeBytes,sizeBytes:f.sizeBytes,checksum:f.checksum,storedFilename:f.storedFilename,extension:f.extension,storageProvider:null,
    description:i.description||null,role:i.role??'other',side:i.side??'na',isPrimary:i.isPrimary??false,thumbStatus:/pdf/i.test(f.mimeType)||/\.pdf$/i.test(f.fileName)?'thumb_pending':'uploaded'}).returning();
  const [p]=i.orderLineItemId?await tx.select().from(storagePlacements).where(and(eq(storagePlacements.fileRecordId,f.fileRecordId),eq(storagePlacements.placementState,'active'),eq(storagePlacements.placementRole,'canonical'))).limit(1):[];
  await fileEffects(tx,i,row,p?.objectKey||p?.localPathRef||null);return row;
}
async function current(actor:StaffOperationActor,sourceId:string,tx?:StaffOperationTransaction):Promise<Stored>{
  if(!actor.sourceContext?.activeAttachmentIds.includes(sourceId))throw new StaffOperationError(409,'Select the current original document');
  const f=await (await import('../services/purchasing/currentDocumentOriginal')).readCurrentDocumentOriginal(actor,sourceId,tx);
  if(!('fileRecordId' in f)||typeof f.fileRecordId!=='string'||!f.bytes.length||!/^[^:/\\?#\x00-\x1f]{1,255}$/.test(f.fileName))throw new StaffOperationError(409,'Canonical original unavailable');
  assertArtworkHeaderNotExecutable(f.fileName,f.mimeType,f.bytes);
  return {fileRecordId:f.fileRecordId,fileName:f.fileName,mimeType:f.mimeType,sizeBytes:f.bytes.length,checksum:f.sha256};
}
export async function scopedOrderKey(org:string,key:string){
  const rows=await db.select({fileRecordId:fileRecords.id}).from(storagePlacements).innerJoin(fileRecords,and(eq(fileRecords.id,storagePlacements.fileRecordId),eq(fileRecords.organizationId,org))).where(and(eq(storagePlacements.placementRole,'canonical'),eq(storagePlacements.placementState,'active'),or(eq(storagePlacements.objectKey,key),eq(storagePlacements.localPathRef,key)))).limit(2);
  if(rows.length!==1)throw new StaffOperationError(404,'Scoped stored original not found');return rows[0].fileRecordId;
}
async function attachedSource(actor:StaffOperationActor,i:{orderId:string;sourceId:string},tx?:StaffOperationTransaction):Promise<Stored>{
  if(actor.sourceContext?.activeAttachmentIds.length)throw new StaffOperationError(409,'Use the selected current document');
  const q=(tx??db).select({file:fileRecords}).from(orderAttachments).innerJoin(fileRecords,and(eq(fileRecords.id,orderAttachments.fileRecordId),eq(fileRecords.organizationId,actor.organizationId))).where(and(eq(orderAttachments.orderId,i.orderId),eq(orderAttachments.id,i.sourceId))).limit(1);
  const [source]=await(tx?q.for('share'):q);if(!source)throw new StaffOperationError(404,'Original not attached to order');
  const {readArtworkFileForOrganization}=await import('../services/artwork/ArtworkFileAccessService');const f=source.file,raw=await readArtworkFileForOrganization({organizationId:actor.organizationId,fileRecordId:f.id,variant:'original'});if(!raw||!raw.buffer.length||!/^[^:/\\?#\x00-\x1f]{1,255}$/.test(f.originalFilename))throw new StaffOperationError(409,'Original unavailable');assertArtworkHeaderNotExecutable(f.originalFilename,f.mimeType,raw.buffer);
  const {createHash}=await import('node:crypto');return {fileRecordId:f.id,fileName:f.originalFilename,mimeType:f.mimeType,sizeBytes:raw.buffer.length,checksum:createHash('sha256').update(raw.buffer).digest('hex')};
}
export function attachOriginal(meta:boolean, followUp:(org:string,row:typeof orderAttachments.$inferSelect)=>Promise<void>){
  const input=meta?target.extend(fileFields):target;
  const pins=new WeakMap<StaffOperationTransaction,{binding:string;file:Stored}>();
  const bind=(a:StaffOperationActor,i:unknown)=>fingerprint([a.organizationId,a.userId,a.sourceContext?.conversationId,i]);
  return defineStaffProtected({id:meta?'documents.attachOrderFile':'documents.attachOrderAttachment',version:'2',input,description:'Attach the selected current original to this order or exact order line.',
    transports:[{method:'POST',path:meta?'/api/orders/:id/files':'/api/orders/:orderId/attachments'}],available:a=>a.permissions.includes('assistant.internal_staff'),
    authorize:async(a,i,tx)=>{await orderScope(a.organizationId,i.orderId,tx);},effects:meta?['Link the canonical original, apply line artwork role, create its original mirror and synchronize proof for non-proof line uploads, record upload, schedule thumbnail after commit']:['Attach the reviewed canonical original and schedule thumbnail after commit'],
    async preview(a,i,tx){const opts=i as Partial<Options>;const order=await orderScope(a.organizationId,i.orderId,tx);const rev=opts.orderLineItemId?await lineScope(a.organizationId,i.orderId,opts.orderLineItemId,tx):null;if((opts.replacesArtworkId||opts.proofingEdit)&&(!opts.orderLineItemId||opts.role!=='artwork'))throw new StaffOperationError(400,'Replacement requires line artwork');const file=i.source==='order_attachment'?await attachedSource(a,i,tx):await current(a,i.sourceId,tx);const details={...i,...file,orderNumber:order.number,quoteId:order.quoteId};if(tx)pins.set(tx,{binding:bind(a,i),file});return {summary:`Attach ${file.fileName} to order ${order.number}`,details,revision:fingerprint([details,rev])};},
    async execute(a,i,tx){const pin=pins.get(tx);pins.delete(tx);if(!pin||pin.binding!==bind(a,i))throw new StaffOperationError(409,'Review this exact original before attaching');const order=await orderScope(a.organizationId,i.orderId,tx);
       const row=await linkOrderOriginal(tx,{...i,fileUpload:meta,quoteId:order.quoteId,organizationId:a.organizationId,userId:a.userId,userName:a.email},pin.file);
      afterOperationalCommit(()=>followUp(a.organizationId,row));return {attachmentId:row.id,fileName:row.fileName};},
  });
}

const link=z.string().max(2048).url().refine(s=>{try{const u=new URL(s);return ['http:','https:'].includes(u.protocol)&&!u.username&&!u.password&&!/[\s\\]/.test(s);}catch{return false;}},'Expected an HTTP(S) reference');
export function attachOrderLink(meta:boolean){
  const base=z.object({orderId:z.string().uuid(),fileName:z.string().regex(/^[^:/\\?#\x00-\x1f]{1,255}$/),fileUrl:link,fileSize:z.number().int().nonnegative().nullish(),mimeType:z.string().max(255).nullish(),description:z.string().max(2000).nullish()}).strict();
  const input=meta?base.extend({orderLineItemId:fileFields.orderLineItemId,role:fileFields.role,side:fileFields.side,isPrimary:fileFields.isPrimary,thumbnailUrl:link.nullish()}):base;
  return defineStaffProtected({id:meta?'documents.linkOrderFile':'documents.linkOrderAttachment',version:'1',input,description:'Record an HTTP(S) reference as a noncanonical attachment. Does not download, validate bytes or generate previews.',transports:[{method:'POST',path:meta?'/api/orders/:id/files':'/api/orders/:orderId/attachments'}],available:a=>a.permissions.includes('assistant.internal_staff'),authorize:async(a,i,tx)=>{await orderScope(a.organizationId,i.orderId,tx);},effects:meta?['Record link and audit; for a line target also create an original mirror and synchronize proof']:['Record link attachment, asset and order asset link'],
    async preview(a,i,tx){const opts=i as typeof i & Partial<Options>;const rev=opts.orderLineItemId?await lineScope(a.organizationId,i.orderId,opts.orderLineItemId,tx):null;return {summary:`Attach external reference ${i.fileName} (no download)`,details:{...i,canonical:false},revision:fingerprint([i,rev])};},
    async execute(a,input,tx){const i=input as typeof input & Partial<Options> & {thumbnailUrl?:string|null};const order=await orderScope(a.organizationId,i.orderId,tx);if(i.orderLineItemId)await lineScope(a.organizationId,i.orderId,i.orderLineItemId,tx);
      const [row]=await tx.insert(orderAttachments).values({orderId:order.id,quoteId:order.quoteId,orderLineItemId:i.orderLineItemId??null,fileRecordId:null,fileUrl:i.fileUrl,fileName:i.fileName,originalFilename:meta?null:i.fileName,description:i.description,fileSize:i.fileSize,mimeType:i.mimeType,uploadedByUserId:a.userId,uploadedByName:a.email,role:i.role??'other',side:i.side??'na',isPrimary:i.isPrimary??false,thumbnailUrl:i.thumbnailUrl,productionQuantity:i.orderLineItemId&&(i.role==='artwork'||i.role==='output')?defaultNewProductionArtworkAllocation(i.role):null}).returning();
      await fileEffects(tx,{...i,organizationId:a.organizationId,userId:a.userId,userName:a.email,fileUpload:meta,assetLink:!meta,mirrorProof:true},row,i.fileUrl);return {attachmentId:row.id,fileName:row.fileName};}});
}
