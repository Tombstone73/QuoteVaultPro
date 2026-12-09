import { and,eq,isNull,ne } from 'drizzle-orm';
import { z } from 'zod';
import { orders,orderAttachments,orderAuditLog,auditLogs } from '@shared/schema';
import { normalizePortalFileCategory,isPortalFileCategory } from '@shared/portalFileVisibility';
import { db } from '../db';
import { autoSyncCanonicalProofForLineItem } from '../services/proofingService';
import { afterOperationalCommit, withOperationalEventScope } from '../services/operationalDependencyEvents';
import { defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const target=z.object({orderId:z.string().uuid(),attachmentId:z.string().uuid()}).strict();
const roles=z.enum(['artwork','proof','reference','customer_po','setup','output','other']);
const sides=z.enum(['front','back','both','na']);
const metadata=target.extend({role:roles.optional(),side:sides.optional(),isPrimary:z.boolean().optional(),description:z.string().max(2000).nullish()});
const visibility=target.extend({customerVisible:z.boolean(),portalFileCategory:z.string().trim().max(200).nullish(),portalDisplayName:z.string().trim().max(500).nullish(),portalDescription:z.string().trim().max(2000).nullish()});
async function scoped(a:StaffOperationActor,i:z.infer<typeof target>,tx?:StaffOperationTransaction,orderOnly=false){
  const predicate=and(eq(orderAttachments.id,i.attachmentId),eq(orderAttachments.orderId,i.orderId),orderOnly?isNull(orderAttachments.orderLineItemId):undefined);
  const q=(tx??db).select({row:orderAttachments}).from(orderAttachments).innerJoin(orders,and(eq(orders.id,orderAttachments.orderId),eq(orders.organizationId,a.organizationId))).where(predicate).limit(1);
  const [result]=await(tx?q.for('update'):q);if(!result)throw new StaffOperationError(404,'Attachment not found');return {row:result.row,predicate};
}
const common={version:'1',available:(a:StaffOperationActor)=>a.permissions.includes('assistant.internal_staff'),authorize:async(a:StaffOperationActor,i:z.infer<typeof target>,tx?:StaffOperationTransaction)=>{await scoped(a,i,tx);}};
async function metadataState(a:StaffOperationActor,i:z.infer<typeof metadata>,tx?:StaffOperationTransaction){
  const {row,predicate}=await scoped(a,i,tx);
  const role=i.role??row.role,side=i.side??row.side;
  const displaced=and(eq(orderAttachments.orderId,i.orderId),ne(orderAttachments.id,row.id),eq(orderAttachments.isPrimary,true),role?eq(orderAttachments.role,role):isNull(orderAttachments.role),side?eq(orderAttachments.side,side):isNull(orderAttachments.side));
  const q=(tx??db).select({id:orderAttachments.id}).from(orderAttachments).where(displaced).orderBy(orderAttachments.id);
  const other=i.isPrimary?await(tx?q.for('update'):q):[];
  return {row,predicate,displaced,other};
}
export const updateOrderArtifact=defineStaffProtected({...common,id:'documents.updateOrderFile',description:'Change role, artwork side, primary designation or description of an order file.',input:metadata,
  transports:[{method:'PATCH',path:'/api/orders/:orderId/files/:fileId'}],effects:['Change metadata, displace matching primaries when requested, audit the change and resync line proof when applicable'],
  async preview(a,i,tx){const {row,other}=await metadataState(a,i,tx);return {summary:`Update ${row.fileName}`,details:{...i,fileName:row.fileName,wasPrimary:row.isPrimary,previousSide:row.side,previousRole:row.role,displacedIds:other.map(r=>r.id)},revision:fingerprint([row,other])};},
  async execute(a,i,tx){const {row,predicate,displaced}=await metadataState(a,i,tx);const {orderId,attachmentId,...changes}=i;
    if(i.isPrimary)await tx.update(orderAttachments).set({isPrimary:false}).where(displaced);
    await tx.update(orderAttachments).set({...changes,updatedAt:new Date()}).where(predicate);
    await tx.insert(orderAuditLog).values({orderId,userId:a.userId,userName:a.email,actionType:'file_updated',note:`File metadata updated: ${row.fileName}`,metadata:{fileId:attachmentId,updates:changes}});
    if(row.orderLineItemId)afterOperationalCommit(async()=>{try{await withOperationalEventScope(()=>db.transaction(t=>autoSyncCanonicalProofForLineItem(t,{organizationId:a.organizationId,lineItemId:row.orderLineItemId!,actorUserId:a.userId,reason:'artwork_saved'})));}catch{console.warn('[OrderFile] Proof sync not confirmed',{attachmentId});}});
    return {attachmentId};},
});
export const updateOrderVisibility=defineStaffProtected({...common,id:'documents.orderAttachmentVisibility',description:'Show or hide an order-level attachment in the customer portal.',input:visibility,
  transports:[{method:'PATCH',path:'/api/orders/:orderId/attachments/:attachmentId/portal-visibility'}],effects:['Change portal visibility and display metadata and write the native audit entry'],
  async preview(a,i,tx){const {row}=await scoped(a,i,tx,true);return {summary:`${i.customerVisible?'Show':'Hide'} ${row.fileName} in the customer portal`,details:{...i,fileName:row.fileName,wasVisible:row.customerVisible},revision:fingerprint(row)};},
  async execute(a,i,tx){const {row,predicate}=await scoped(a,i,tx,true);const patch={customerVisible:i.customerVisible,portalFileCategory:i.customerVisible?normalizePortalFileCategory(i.portalFileCategory):i.portalFileCategory&&isPortalFileCategory(i.portalFileCategory)?i.portalFileCategory:null,portalDisplayName:i.portalDisplayName||null,portalDescription:i.portalDescription||null};
    await tx.update(orderAttachments).set({...patch,updatedAt:new Date(),portalVisibilityUpdatedAt:new Date(),portalVisibilityUpdatedBy:a.userId}).where(predicate);
    await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'portal_file_visibility.updated',entityType:'order_attachment',entityId:row.id,entityName:row.fileName,description:patch.customerVisible?'Order attachment marked visible in the customer portal.':'Order attachment hidden from the customer portal.',oldValues:{customerVisible:row.customerVisible,portalFileCategory:row.portalFileCategory,portalDisplayName:row.portalDisplayName,portalDescription:row.portalDescription},newValues:patch,ipAddress:a.ipAddress,userAgent:a.userAgent});
    return {attachmentId:row.id,customerVisible:patch.customerVisible};},
});
