import { and,eq } from 'drizzle-orm';
import { z } from 'zod';
import { fileRecords,orderAttachments,orders } from '@shared/schema';
import { db } from '../db';
import { assertArtworkHeaderNotExecutable } from '../services/artworkUploadValidation';
import { afterOperationalCommit } from '../services/operationalDependencyEvents';
import { defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const target=z.object({orderId:z.string().uuid(),sourceId:z.string().uuid(),description:z.string().trim().max(2000).nullish()}).strict();
type Stored={fileRecordId:string;fileName:string;mimeType:string;sizeBytes:number;checksum:string|null;storedFilename?:string|null;extension?:string|null};
type Options={role?:typeof orderAttachments.$inferSelect.role;side?:typeof orderAttachments.$inferSelect.side;isPrimary?:boolean;description?:string|null;userId:string|null;userName?:string|null;orderId:string;organizationId:string;quoteId?:string|null};
async function orderScope(org:string,id:string,tx?:StaffOperationTransaction){
  const q=(tx??db).select({id:orders.id,number:orders.orderNumber,quoteId:orders.quoteId}).from(orders).where(and(eq(orders.organizationId,org),eq(orders.id,id))).limit(1);
  const [order]=await(tx?q.for('update'):q);if(!order)throw new StaffOperationError(404,'Order not found');return order;
}
// Both finalized browser uploads and reviewed canonical documents link here.
// This writer never accepts an external URL, provider key, or client-selected tenant.
export async function linkOrderOriginal(tx:StaffOperationTransaction,i:Options,f:Stored){
  await orderScope(i.organizationId,i.orderId,tx);
  const [record]=await tx.select({id:fileRecords.id}).from(fileRecords).where(and(eq(fileRecords.id,f.fileRecordId),eq(fileRecords.organizationId,i.organizationId))).limit(1).for('share');
  if(!record)throw new StaffOperationError(404,'Original file unavailable');
  const [row]=await tx.insert(orderAttachments).values({orderId:i.orderId,quoteId:i.quoteId,orderLineItemId:null,fileRecordId:f.fileRecordId,uploadedByUserId:i.userId,uploadedByName:i.userName,
    fileName:f.fileName,originalFilename:f.fileName,mimeType:f.mimeType,fileSize:f.sizeBytes,sizeBytes:f.sizeBytes,checksum:f.checksum,storedFilename:f.storedFilename,extension:f.extension,storageProvider:null,
    description:i.description||null,role:i.role??'other',side:i.side??'na',isPrimary:i.isPrimary??false,thumbStatus:/pdf/i.test(f.mimeType)||/\.pdf$/i.test(f.fileName)?'thumb_pending':'uploaded'}).returning();
  return row;
}
async function current(actor:StaffOperationActor,sourceId:string,tx?:StaffOperationTransaction):Promise<Stored>{
  if(!actor.sourceContext?.activeAttachmentIds.includes(sourceId))throw new StaffOperationError(409,'Select the current original document');
  const f=await (await import('../services/purchasing/currentDocumentOriginal')).readCurrentDocumentOriginal(actor,sourceId,tx);
  if(!('fileRecordId' in f)||typeof f.fileRecordId!=='string'||!f.bytes.length||!/^[^:/\\?#\x00-\x1f]{1,255}$/.test(f.fileName))throw new StaffOperationError(409,'Canonical original unavailable');
  assertArtworkHeaderNotExecutable(f.fileName,f.mimeType,f.bytes);
  return {fileRecordId:f.fileRecordId,fileName:f.fileName,mimeType:f.mimeType,sizeBytes:f.bytes.length,checksum:f.sha256};
}
export function attachOriginal(meta:boolean, followUp:(org:string,row:typeof orderAttachments.$inferSelect)=>Promise<void>){
  const input=meta?target.extend({role:z.enum(['artwork','proof','reference','customer_po','setup','output','other']).optional(),side:z.enum(['front','back','both','na']).optional(),isPrimary:z.boolean().optional()}):target;
  const pins=new WeakMap<StaffOperationTransaction,{binding:string;file:Stored}>();
  const bind=(a:StaffOperationActor,i:unknown)=>fingerprint([a.organizationId,a.userId,a.sourceContext?.conversationId,i]);
  return defineStaffProtected({id:meta?'documents.attachOrderFile':'documents.attachOrderAttachment',version:'1',input,description:'Attach a reviewed current original to an order without accepting storage keys or URLs.',
    transports:[{method:'POST',path:meta?'/api/orders/:id/files':'/api/orders/:orderId/attachments'}],available:a=>a.permissions.includes('assistant.internal_staff'),
    authorize:async(a,i,tx)=>{await orderScope(a.organizationId,i.orderId,tx);},effects:['Link the exact selected canonical original at order level and schedule native thumbnail processing after commit'],
    async preview(a,i,tx){const file=await current(a,i.sourceId,tx);const order=await orderScope(a.organizationId,i.orderId,tx);const details={...i,...file,orderNumber:order.number,quoteId:order.quoteId};if(tx)pins.set(tx,{binding:bind(a,i),file});return {summary:`Attach ${file.fileName} to order ${order.number}`,details,revision:fingerprint(details)};},
    async execute(a,i,tx){const pin=pins.get(tx);pins.delete(tx);if(!pin||pin.binding!==bind(a,i))throw new StaffOperationError(409,'Review this exact original before attaching');const order=await orderScope(a.organizationId,i.orderId,tx);
      const row=await linkOrderOriginal(tx,{...i,quoteId:order.quoteId,organizationId:a.organizationId,userId:a.userId,userName:a.email},pin.file);
      afterOperationalCommit(()=>followUp(a.organizationId,row));return {attachmentId:row.id,fileName:row.fileName};},
  });
}
