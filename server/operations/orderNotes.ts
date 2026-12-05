import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { orders, orderLineItems, orderInternalNotes, users, insertOrderInternalNoteSchema, insertOrderLineItemNoteSchema, orderLineItemNoteCategorySchema, updateLineItemDesignBriefSchema } from '@shared/schema';
import { db } from '../db';
import { OrdersRepository } from '../storage/orders.repo';
import { addLineItemNote, addOrderInternalNote, deleteOrderInternalNote, listLineItemNotes, listOrderInternalNotes } from '../services/structuredOrderNotesService';
import { getLineItemDesignBriefDetail, upsertLineItemDesignBrief } from '../services/lineItemDesignBriefService';
import { defineStaffProtected, defineStaffRead, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { boundedStaffDocument } from './boundedStaffDocument';
import { fingerprint } from './readEvidence';

const id = z.string().min(1);
const order = z.object({ orderId: id }).strict();
const line = order.extend({ lineItemId: id });
const auditPath = '/api/orders/:id/audit';
const internalPath = '/api/orders/:orderId/internal-notes';
const linePath = '/api/orders/:orderId/line-items/:lineItemId/notes';
const briefPath = '/api/orders/:orderId/line-items/:lineItemId/design-brief';
type Target = { orderId: string; lineItemId?: string };
type Tx = StaffOperationTransaction;

function found<T>(value: T | null | undefined, message: string): T {
  if (value == null) throw new StaffOperationError(404, message);
  return value;
}
async function target(actor: StaffOperationActor, input: Target, tx?: Tx) {
  const exec = tx ?? db;
  const q = exec.select({ orderId: orders.id, number: orders.orderNumber, updatedAt: orders.updatedAt }).from(orders)
    .where(and(eq(orders.organizationId, actor.organizationId), eq(orders.id, input.orderId)));
  const parent = found((await (tx ? q.for('update') : q))[0], 'Order not found');
  if (!input.lineItemId) return parent;
  const child = exec.select({ lineItemId: orderLineItems.id, description: orderLineItems.description, lineUpdatedAt: orderLineItems.updatedAt }).from(orderLineItems)
    .where(and(eq(orderLineItems.orderId, parent.orderId), eq(orderLineItems.id, input.lineItemId)));
  return { ...parent, ...found((await (tx ? child.for('update') : child))[0], 'Order line item not found for this order') };
}
const access = { available: () => true, authorize: async (actor: StaffOperationActor, input: Target, tx?: Tx) => { await target(actor, input, tx); } };
const write = { ...access, version: '1' };
async function review(actor: StaffOperationActor, input: Target, tx: Tx | undefined, summary: string, changes: Record<string, unknown>) {
  const details = { ...await target(actor, input, tx), ...changes };
  return { summary: `${summary} (order ${details.number})`, details, revision: fingerprint(details) };
}
async function author(actor: StaffOperationActor, tx: Tx) {
  const [profile] = await tx.select({ first: users.firstName, last: users.lastName, email: users.email }).from(users).where(eq(users.id, actor.userId));
  return { userId: actor.userId, userName: [profile?.first, profile?.last].filter(Boolean).join(' ') || profile?.email || actor.email || null };
}
export const orderAuditRead = defineStaffRead({ ...access, id: 'orders.auditTrail', description: 'Read the order timeline, newest first.', input: order,
  transports: [{ method: 'GET', path: auditPath }], pureReadFields: {orderId:'uuid'},
  read: (_actor, {orderId}) => new OrdersRepository(db).getOrderAuditLog(orderId),
  // Historical metadata can contain provider payloads and signed file locations. Keep the raw field in the staff UI only.
  projectForDispatch: (_actor, data) => (data as Awaited<ReturnType<OrdersRepository['getOrderAuditLog']>>).map(({metadata, ...entry}) => {
    const visible = entry.actionType === 'inbound_record_attached' ? ['inboundRecordId','subject','senderEmail','receivedAt'] :
      entry.actionType === 'order.internal_note_added' ? ['noteId','appendOnly'] : entry.actionType === 'order.internal_note_deleted' ? ['noteId','deletedAt'] : [];
    return {...entry, metadata: metadata && Object.fromEntries(visible.filter(k=>typeof metadata[k]==='string'||typeof metadata[k]==='boolean').map(k=>[k,metadata[k]]))};
  }),
});
const auditInput = order.extend({actionType:z.string().max(100).nullish(), fromStatus:z.string().max(50).nullish(), toStatus:z.string().max(50).nullish(), note:z.string().nullish(), metadata:boundedStaffDocument(z.record(z.unknown())).nullish()});
function auditFields(i: z.infer<typeof auditInput>) {return {actionType:i.actionType || 'note_added',fromStatus:i.fromStatus || null,toStatus:i.toStatus || null,note:i.note || null,metadata:i.metadata || null};}
export const orderAuditAppend = defineStaffProtected({ ...write, id:'orders.appendAudit', description:'Append an attributed order timeline entry without changing order status.', input:auditInput,
  transports:[{method:'POST',path:auditPath}], effects:['Append one order audit entry under the current staff identity'],
  preview:(a,i,tx)=>review(a,i,tx,'Append timeline entry',auditFields(i)),
  async execute(a,i,tx){return new OrdersRepository(tx).createOrderAuditLog({orderId:i.orderId,...await author(a,tx),...auditFields(i)});},
});
export const internalNotesRead = defineStaffRead({ ...access,id:'orders.internalNotes',description:'Read internal order notes, including audience tags and authors, oldest first.',input:order,
  transports:[{method:'GET',path:internalPath}],pureReadFields:{orderId:'uuid'},read:async(a,i)=>found(await listOrderInternalNotes({...i,organizationId:a.organizationId}),'Order not found'),
});
export const internalNoteCreate = defineStaffProtected({...write,id:'orders.addInternalNote',description:'Add an attributed internal order note and timeline entry.',input:order.extend(insertOrderInternalNoteSchema.shape),
  transports:[{method:'POST',path:internalPath}],effects:['Create the internal note and append its text and note ID to the order timeline'],
  preview:(a,i,tx)=>review(a,i,tx,'Add internal note',{noteText:i.noteText,audienceTags:i.audienceTags??null}),
  async execute(a,i,tx){const note=found(await addOrderInternalNote({organizationId:a.organizationId,orderId:i.orderId,userId:a.userId,values:i,executor:tx}),'Order not found');
    await new OrdersRepository(tx).createOrderAuditLog({orderId:i.orderId,...await author(a,tx),actionType:'order.internal_note_added',note:i.noteText,metadata:{appendOnly:true,noteId:note.id}});return note;},
});
export const internalNoteDelete = defineStaffProtected({...write,id:'orders.deleteInternalNote',description:'Remove one exact internal order note, retaining its attributed deletion on the timeline.',input:order.extend({noteId:id}),
  transports:[{method:'DELETE',path:`${internalPath}/:noteId`}],effects:['Delete the reviewed note; append its text, ID and deletion time to the order timeline'],
  async preview(a,i,tx){const q=(tx??db).select().from(orderInternalNotes).where(and(eq(orderInternalNotes.organizationId,a.organizationId),eq(orderInternalNotes.orderId,i.orderId),eq(orderInternalNotes.id,i.noteId)));
    return review(a,i,tx,'Delete internal note',{note:found((await(tx?q.for('update'):q))[0],'Order internal note not found')});},
  async execute(a,i,tx){const note=found(await deleteOrderInternalNote({...i,organizationId:a.organizationId,executor:tx}),'Order internal note not found');
    await new OrdersRepository(tx).createOrderAuditLog({orderId:i.orderId,...await author(a,tx),actionType:'order.internal_note_deleted',note:note.noteText,metadata:{noteId:note.id,deletedAt:new Date().toISOString()}});return {id:note.id};},
});
export const lineNotesRead = defineStaffRead({...access,id:'orders.lineNotes',description:'Read attributed notes for one order line with an optional category filter.',input:line.extend({category:orderLineItemNoteCategorySchema.optional()}),
  transports:[{method:'GET',path:linePath}],pureReadFields:{orderId:'uuid',lineItemId:'uuid',category:orderLineItemNoteCategorySchema.options},read:async(a,i)=>found(await listLineItemNotes({...i,organizationId:a.organizationId}),'Order line item not found for this order'),
});
export const lineNoteCreate = defineStaffProtected({...write,id:'orders.addLineNote',description:'Add a categorized note to an exact order line.',input:line.extend(insertOrderLineItemNoteSchema.shape),
  transports:[{method:'POST',path:linePath}],effects:['Create one attributed line note in the reviewed category'],preview:(a,i,tx)=>review(a,i,tx,'Add line note',{category:i.category,noteText:i.noteText}),
  async execute(a,i,tx){return found(await addLineItemNote({...i,organizationId:a.organizationId,userId:a.userId,values:i,executor:tx}),'Order line item not found for this order');},
});
function brief(a:StaffOperationActor,i:z.infer<typeof line>,tx?:Tx){return getLineItemDesignBriefDetail({organizationId:a.organizationId,orderId:i.orderId,orderLineItemId:i.lineItemId,executor:tx});}
export const designBriefRead = defineStaffRead({...access,id:'orders.lineDesignBrief',description:'Read the staff design brief and derived requirement status for an order line.',input:line,transports:[{method:'GET',path:briefPath}],pureReadFields:{orderId:'uuid',lineItemId:'uuid'},read:async(a,i)=>found(await brief(a,i),'Order line item not found')});
export const designBriefReplace = defineStaffProtected({...write,id:'orders.replaceLineDesignBrief',description:'Replace the design brief on one order line; unspecified text fields are cleared.',input:line.extend(updateLineItemDesignBriefSchema.shape),
  transports:[{method:'PUT',path:briefPath}],effects:['Replace all seven design brief fields, record the editing staff user and recalculate brief status'],
  async preview(a,i,tx){const before=found(await brief(a,i,tx),'Order line item not found');
    const after=Object.fromEntries(updateLineItemDesignBriefSchema.keyof().options.map(k=>[k,i[k]||null]));return review(a,i,tx,'Replace design brief',{before,after});},
  async execute(a,i,tx){return found(await upsertLineItemDesignBrief({organizationId:a.organizationId,orderId:i.orderId,orderLineItemId:i.lineItemId,userId:a.userId,values:i,executor:tx}),'Order line item not found');},
});
