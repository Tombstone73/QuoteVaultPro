import { z } from 'zod';
import { createHash } from 'node:crypto';
import { cancelOrderRequestSchema } from '@shared/orderCancellation';
import {fingerprint, listReadEvidence} from './readEvidence';
import { and, eq } from 'drizzle-orm';
import { orderListNotes, orders, users, orderAuditLog, orderLineItems, orderLineItemComponents } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole, hasOwnerOnlyAdminToolsRole } from '@shared/roleAccess';
import { getOrderReconciliationDiagnostic } from '../services/orderReconciliationDiagnostic';
import { getOrderUpsPayerView } from '../services/ups/upsPayers';
import { db } from '../db';
import { storage } from '../storage';
import { readOrderBillingDecision } from '../services/orderBillingService';
import { projectOrderCreditHolds } from '../services/orderCreditHoldService';
import { projectOrderShipmentTracking } from '../services/shipmentTrackingService';
import { assessOrderCancellationEligibility } from '../services/orderCancellationService';
import { listOrderDesignBillingVisibility } from '../services/designCostSummaryService';
import { getOrganizationTimezone } from '../services/orderDueDateService';
import { defineStaffRead, defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationRegistry, type StaffOperationTransaction } from './index';

const target = z.object({ orderId: z.string().min(1) }).strict();
const staff = { available: () => true, authorize: () => {} }; // Every query is scoped by the authenticated organization.

export const cancelStaffOrder=defineStaffProtected({...staff,id:'orders.cancel',version:'1',description:'Cancel an eligible order using the native invoice, production, proof and fulfillment rules.',
  available:actor=>hasAdminOrOwnerOperationalRole(actor.organizationRole),input:cancelOrderRequestSchema.extend({orderId:z.string().min(1)}).strict(),transports:[{method:'POST',path:'/api/orders/:id/cancel'}],
  effects:['Cancel the listed order, active lines and production jobs; interrupt running timers','Void the listed unpaid invoices and retire their payment sessions','Void pending fulfillment, cancel active proofs and revoke their access, release reservations','Record the reason and apply the configured cancellation status pill after commit'],
  authorizeReceipt:async({organizationId},{orderId},tx)=>{await labelTarget(organizationId,orderId,tx);},
  async preview(actor,input,tx){const {reviewOrderCancellation}=await import('../services/orderCancellationService');const details=await reviewOrderCancellation({...input,organizationId:actor.organizationId,actorUserId:actor.userId},tx);
    return {summary:`Cancel order ${details.number}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};},
  async execute(actor,input,tx){const {cancelOrder}=await import('../services/orderCancellationService');const result=await cancelOrder({...input,organizationId:actor.organizationId,actorUserId:actor.userId,ipAddress:actor.ipAddress,userAgent:actor.userAgent},tx);
    return {...result,order:projectStaffOrder(result.order)};}
});

export const reopenStaffOrder = defineStaffProtected({ ...staff,id:'orders.reopen',version:'1',description:'Reopen a closed order with a documented reason.',
  transports:[{method:'POST',path:'/api/orders/:orderId/reopen'}],input:target.extend({reason:z.string().trim().min(1).max(2000),targetState:z.enum(['open','production_complete']).optional()}),
  effects:['Change the order lifecycle state and its corresponding legacy status','Record the reopening reason on the order timeline'],
  authorizeReceipt:async({organizationId},{orderId},tx)=>{await labelTarget(organizationId,orderId,tx);},
  async preview({organizationId},input,tx){
    const query=(tx??db).select({id:orders.id,number:orders.orderNumber,state:orders.state,status:orders.status,closedAt:orders.closedAt,updatedAt:orders.updatedAt}).from(orders).where(and(eq(orders.organizationId,organizationId),eq(orders.id,input.orderId))).limit(1);
    const [row]=await(tx?query.for('update'):query);
    if(!row||row.state!=='closed') throw new StaffOperationError(400,row?'Order must be closed to reopen.':'Order not found');
    return {summary:`Reopen order ${row.number}`,details:{orderId:row.id,number:row.number,from:row.state,to:input.targetState??'production_complete',reason:input.reason},revision:JSON.stringify(row)};
  },
  async execute(actor,input,tx){const {reopenOrder}=await import('../services/orderStateService');
    const [profile]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,actor.userId)).limit(1);
    const saved=await reopenOrder({...input,organizationId:actor.organizationId,actorUserId:actor.userId,actorUserName:[profile?.first,profile?.last].filter(Boolean).join(' ')||actor.email||undefined},tx);
    return {success:true,data:projectStaffOrder(saved),message:'Order reopened.'};
  },
});

export const closeStaffOrder=defineStaffProtected({...staff,id:'orders.close',version:'1',description:'Close an operationally complete order with settled invoices.',
  input:target.extend({notes:z.string().trim().max(2000).optional()}),transports:[{method:'POST',path:'/api/orders/:orderId/close'}],
  effects:['Reconcile completed fulfillment using existing line quantities','Close the order and record its manual-close timeline event; no invoice is created or paid'],
  authorizeReceipt:async({organizationId},{orderId},tx)=>{await labelTarget(organizationId,orderId,tx);},
  async preview({organizationId},input,tx){const {reconcileOrderAutoClose}=await import('../services/orderAutoCloseService');const row=await labelTarget(organizationId,input.orderId,tx);
    const details:Record<string,unknown>={orderNumber:row.displayNumber||row.orderNumber,notes:input.notes??null};
    const result=await reconcileOrderAutoClose({organizationId,orderId:input.orderId,source:'manual_close'},tx,facts=>Object.assign(details,facts));
    if(result.action!=='closed') throw new StaffOperationError(409,`Order cannot close: ${result.reason}`);
    return {summary:`Close order ${details.orderNumber}`,details,revision:createHash('sha256').update(JSON.stringify(details)).digest('hex')};},
  async execute(actor,input,tx){const {reconcileOrderAutoClose}=await import('../services/orderAutoCloseService');
    const [row]=await tx.select({state:orders.state}).from(orders).where(and(eq(orders.organizationId,actor.organizationId),eq(orders.id,input.orderId))).limit(1).for('update');
    if(!row) throw new StaffOperationError(404,'Order not found');
    if(row.state==='closed'||row.state==='canceled')return {action:'noop',reason:'TERMINAL_STATE'};
    const [u]=await tx.select({first:users.firstName,last:users.lastName}).from(users).where(eq(users.id,actor.userId)).limit(1);
    return reconcileOrderAutoClose({organizationId:actor.organizationId,orderId:input.orderId,actorUserId:actor.userId,actorUserName:[u?.first,u?.last].filter(Boolean).join(' ')||actor.email,source:'manual_close',metadata:{notes:input.notes??null}},tx);}
});

const text = z.string().optional();
export const orderListInput = z.object({ search: text, status: text, state: text, priority: text, customerId: text,
  view:z.literal('summary').optional(),
  startDate: text, endDate: text, statusPillId: text, statusPillIds: z.array(z.string()).optional(), statusPillSelection: z.array(z.string()).optional(), sortBy: text,
  sortDir: z.enum(['asc','desc']).optional(), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(),
  due: z.enum(['today','tomorrow','overdue']).optional(), invoice: z.enum(['no_invoice','has_invoice']).optional(),
}).strict();

export function orderListContract(read: (organizationId: string, input: z.infer<typeof orderListInput>, includeThumbnails?:boolean, onlyIds?:string[]) => Promise<unknown>) {
  const row=z.object({id:z.string(),orderNumber:z.string(),displayNumber:z.string().nullish(),state:z.string(),status:z.string().nullish(),statusPillValue:z.string().nullish(),dueDate:z.union([z.date(),z.string()]).nullish(),customerId:z.string().nullish(),customerName:z.string().nullish(),priority:z.string().nullish()});
  const rankedRow = row.extend({total:z.union([z.string(),z.number()]).nullish()});
  const summary=(item:unknown, ranked:boolean)=>{const r=(ranked?rankedRow:row).parse(item);return {...r,sourceLink:{entityType:'order',entityId:r.id,label:`Order ${r.displayNumber??r.orderNumber}`,href:`/orders/${encodeURIComponent(r.id)}`}};};
  const fullEvidence=listReadEvidence((a,ids,view)=>read(a.organizationId,view===1?{page:1,pageSize:Math.max(1,ids.length)}:{},false,ids));
  const evidenceForSummary=(ranked:boolean)=>listReadEvidence(async (a,ids)=>{
    const page=await read(a.organizationId,{page:1,pageSize:Math.max(1,ids.length)},false,ids) as {items:unknown[]};
    return {items:page.items.map(item=>summary(item,ranked))};
  },data=>({view:ranked?4:2,rows:z.object({items:z.array(z.record(z.unknown())).max(20)}).parse(data).items}),true);
  const summaryEvidence=evidenceForSummary(false), rankedEvidence=evidenceForSummary(true);
  return defineStaffRead({ ...staff, id: 'orders.list', description: 'List staff orders with native filters and pagination. Full rows include statusPillValue (shop order status) and productionSummary (production state, counts, and assigned station); summary view omits productionSummary. Use statusPillId for shop status, not lifecycle state. For stored order total (not billable Work Value), use view summary, sortBy total, sortDir desc and pageSize; the summary then includes the stored total.',
    mcpRead: { input: orderListInput.extend({ view: z.literal('summary').default('summary') }) },
    inputGuidance:{state:'Lifecycle bucket; use open for the native Open Orders queue. Shop status is a separate filter.',pageSize:'Maximum rows per page; the summary view caps this at 20.'},
    evidence:{version:1,capture(data,input){const args=orderListInput.parse(input);return (args.view==='summary'?(args.sortBy==='total'?rankedEvidence:summaryEvidence):fullEvidence).capture(data,input);},
      reauthorize:(actor,receipt)=>(receipt.view===4?rankedEvidence:receipt.view===2?summaryEvidence:fullEvidence).reauthorize(actor,receipt)},
    transports: [{ method: 'GET', path: '/api/orders' }], input: orderListInput, async read(a,i){if(!i.view)return read(a.organizationId,i);
      const result=await read(a.organizationId,{...i,page:i.page??1,pageSize:Math.min(20,i.pageSize??20)},false) as {items:unknown[]};
      return {...result,items:result.items.map(item=>summary(item,i.sortBy==='total'))};},
    sourceLinks:(data,input)=>input.view?(data as {items:{sourceLink:{entityId:string;label:string;href:string}}[]}).items.map(r=>r.sourceLink):[]});
}

import { projectStaffOrder } from '../services/orders/projectStaffOrder';
import { getOrderLinePrinterViews } from '../services/orderLinePrinterService';
import {buildOrderReadinessLights,orderActionNeededLines} from '@shared/orderReadinessLights';
export { projectStaffOrder };

export const orderDetail = defineStaffRead({ ...staff, id: 'orders.detail', description: 'Read order detail, current billing eligibility, credit holds and shipment tracking.',
  mcpRead: { input: target.extend({ view: z.enum(['summary','readiness']).default('summary') }) },
  pureReadFields:{orderId:'uuid',view:['summary','readiness']},
  transports: [{ method: 'GET', path: '/api/orders/:id' }], input: target.extend({view:z.enum(['summary','readiness']).optional()}),
  async read(actor, { orderId,view }) {
    const { organizationId } = actor;
    const order = await storage.getOrderById(organizationId, orderId);
    if (!order) throw new StaffOperationError(404, 'Order not found');
    const orderNumber=order.displayNumber??order.orderNumber;
    const sourceLink={entityId:order.id,entityType:'order',label:`Order ${orderNumber}`,href:`/orders/${encodeURIComponent(order.id)}`};
    if(view==='readiness') {
      const summary=buildOrderReadinessLights(order);
      const actionLines=orderActionNeededLines(order.lineItems).slice(0,25).map(({line,state})=>({lineItemId:line.id,state}));
      return {orderNumber,summary,actionLines,omittedActionLines:summary.actionNeededCount-actionLines.length,proofSource:'proofStatus' in order && order.proofStatus && 'proofStatusLabel' in order && order.proofStatusLabel?'native':'ui_fallback',sourceLink,
        proofNavigation:summary.proof.openProofingAvailable && summary.proof.lineItemId?`/production/proofing?${new URLSearchParams({lineItemId:summary.proof.lineItemId,slice:'all'})}`:null};
    }
    const billing = await readOrderBillingDecision({ organizationId, orderId });
    const detail = { ...order, billingStatus: billing?.target ?? order.billingStatus };
    if(view==='summary')return {id:order.id,orderNumber,state:order.state,statusPillValue:order.statusPillValue,customerId:order.customerId,dueDate:order.dueDate,billingStatus:detail.billingStatus,total:order.total,sourceLink};
    const printers = await getOrderLinePrinterViews(actor, orderId);
    const withPrinters = { ...detail, lineItems: detail.lineItems.map(line => ({
      ...line, printerAssignment: printers.get(line.id) ?? null,
    })) };
    return projectStaffOrder((await projectOrderShipmentTracking(organizationId, await projectOrderCreditHolds(organizationId, [withPrinters]), true))[0]);
  },
  sourceLinks:(data,i)=>i.view?[(data as {sourceLink:{entityId:string;label:string;href:string}}).sourceLink]:[],
});

export function registerCurrentOrderStatus(ops: StaffOperationRegistry) {
  const status = z.object({orderNumber:z.string(),state:z.string(),statusPillValue:z.string().nullable()});
  const view = status.extend({ orderId: z.string() }).strict();
  const detailFields = status.extend({ id:z.string(),displayNumber:z.string().nullish() });
  const load = async (actor: StaffOperationActor, orderId: string) => {
    let detail: z.infer<typeof detailFields>;
    try { detail = detailFields.parse(await ops.read(orderDetail.id, actor, { orderId })); }
    catch (error) { if (error instanceof StaffOperationError && error.status === 404) return null; throw error; }
    if (detail.id !== orderId) throw new StaffOperationError(404, 'Order not found');
    return view.parse({ orderId, orderNumber: detail.displayNumber ?? detail.orderNumber, state: detail.state, statusPillValue: detail.statusPillValue });
  };
  ops.registerComposedRead({ ...staff, id: 'orders.current_status', transports: [], input: z.object({}).strict(),
    description: 'Read the saved workflow state and assigned status pill of the open order. If no order is open, ask which order is meant.',
    available: () => ops.implementsRead(orderDetail),
    retainProjection: true, evidence: {
      version: 1, capture(data,_input,actor) { return {view:0,rows:actor?.currentOrderId ? [{ref:actor.currentOrderId,fingerprint:fingerprint(data)}] : []}; },
      async reauthorize(actor,{view,rows}) { return view===0 && (rows.length===0 || (rows.length===1 && fingerprint(await load(actor,rows[0].ref))===rows[0].fingerprint)); },
    },
    recordLink(data) { const {orderId, orderNumber} = view.parse(data); return { entityType:'order' as const, entityId: orderId, label: `Order ${orderNumber}`, href: `/orders/${encodeURIComponent(orderId)}` }; },
    read: actor => actor.currentOrderId ? load(actor, actor.currentOrderId) : null,
  });
}

export const orderDeadline = defineStaffRead({ ...staff, id: 'orders.deadlineContext', mcpRead: true, description: 'Read the organization timezone for order deadlines.',
  pureReadFields:{},
  transports: [{ method: 'GET', path: '/api/orders/deadline-context' }], input: z.object({}).strict(),
  async read({ organizationId }) { return { timezone: await getOrganizationTimezone(organizationId) }; },
});

export const orderUpsPayer = defineStaffRead({ ...staff, id: 'orders.upsPayer', mcpRead: true, description: 'Read the masked UPS transportation payer for this order.',
  transports: [{ method: 'GET', path: '/api/orders/:id/ups-payer' }], input: target,
  read: ({ organizationId }, { orderId }) => getOrderUpsPayerView(organizationId, orderId),
});

export const orderPayerHandoff=defineStaffRead({...staff,id:'orders.openPayerEditor',description:'Open the authenticated order editor for private payer entry. Do not send account credentials to the assistant.',transports:[{method:'GET',path:'/api/orders/:id/payer-editor'}],input:target,
  async read({organizationId},{orderId}){await labelTarget(organizationId,orderId);return {href:`/orders/${encodeURIComponent(orderId)}/edit`,instructions:'Enter the payer in the shipping section of the authenticated order form.'};}});

export const orderDiagnostic = defineStaffRead({ ...staff, id: 'orders.reconciliationDiagnostic', description: 'Inspect a redacted, read-only snapshot of historical order reconciliation evidence.',
  available: actor => hasOwnerOnlyAdminToolsRole({ orgRole: actor.organizationRole }),
  transports: [{ method: 'GET', path: '/api/orders/:orderId/reconciliation-diagnostic' }],
  input: z.object({ orderId: z.string().uuid(), expectedOrderNumber: z.string().trim().min(1).max(64).optional(), expectedPoNumber: z.string().trim().min(1).max(64).optional() }).strict(),
  read: ({ organizationId }, input) => getOrderReconciliationDiagnostic({ organizationId, ...input }),
});

export const orderCancellationEligibility = defineStaffRead({ ...staff, id: 'orders.cancellationEligibility', mcpRead: true, description: 'Check order cancellation eligibility without canceling the order.',
  pureReadFields:{orderId:'uuid'},
  transports: [{ method: 'GET', path: '/api/orders/:id/cancellation-eligibility' }], input: target,
  read: ({ organizationId }, { orderId }) => assessOrderCancellationEligibility({ organizationId, orderId }),
});

export const orderDesignBilling = defineStaffRead({ ...staff, id: 'orders.designBillingVisibility', mcpRead: true, description: 'Inspect design billing for this order.',
  pureReadFields:{orderId:'uuid'},
  transports: [{ method: 'GET', path: '/api/orders/:id/design-billing-visibility' }], input: target,
  read: ({ organizationId }, { orderId }) => listOrderDesignBillingVisibility({ organizationId, orderId }),
});

async function listNote(organizationId: string, orderId: string, runner: typeof db | StaffOperationTransaction = db) {
  const [note] = await runner.select({ listLabel: orderListNotes.listLabel, updatedAt: orderListNotes.updatedAt }).from(orderListNotes)
    .where(and(eq(orderListNotes.organizationId, organizationId), eq(orderListNotes.orderId, orderId))).limit(1);
  return note;
}
export const orderListNote = defineStaffRead({ ...staff, id: 'orders.listNote', mcpRead: true, description: 'Read the order list label.',
  transports: [{ method: 'GET', path: '/api/orders/:id/list-note' }], input: target,
  async read({ organizationId }, { orderId }) { return { listLabel: (await listNote(organizationId, orderId))?.listLabel || null }; },
});

async function labelTarget(organizationId: string, orderId: string, tx?: StaffOperationTransaction) {
  const q = (tx ?? db).select({ id: orders.id, displayNumber: orders.displayNumber, orderNumber: orders.orderNumber }).from(orders)
    .where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
  const [order] = await (tx ? q.for('update') : q);
  if (!order) throw new StaffOperationError(404, 'Order not found');
  return order;
}

export const setOrderListNote = defineStaffProtected({ ...staff, id: 'orders.setListNote', version: '1', description: 'Set or clear the order list label.',
  authorizeReceipt: async ({ organizationId }, { orderId }, tx) => { await labelTarget(organizationId, orderId, tx); },
  transports: [{ method: 'PUT', path: '/api/orders/:id/list-note' }], input: target.extend({ listLabel: z.string().nullable() }).strict(),
  effects: ['Set the selected order list label', 'Record the field change in the order timeline if the label changes'],
  async preview({ organizationId }, { orderId, listLabel }, tx) {
    const order = await labelTarget(organizationId, orderId, tx);
    const previous = await listNote(organizationId, orderId, tx);
    const details = { orderId, orderNumber: order.displayNumber || order.orderNumber, previous: previous?.listLabel ?? null, next: listLabel || null };
    return { summary: `Set list label for order ${details.orderNumber}`, details, revision: JSON.stringify([details.orderId, details.orderNumber, details.previous, previous?.updatedAt ?? null]) };
  },
  async execute({ organizationId, userId, email }, { orderId, listLabel }, tx) {
    const order = await labelTarget(organizationId, orderId, tx);
    const previous = await listNote(organizationId, orderId, tx);
    const value = listLabel || null;
    await tx.insert(orderListNotes).values({ organizationId, orderId, listLabel: value, updatedByUserId: userId }).onConflictDoUpdate({ target: [orderListNotes.organizationId, orderListNotes.orderId], set: { listLabel: value, updatedByUserId: userId, updatedAt: new Date() } });
    if ((previous?.listLabel ?? null) !== value) {
      const [profile] = await tx.select({ first: users.firstName, last: users.lastName }).from(users).where(eq(users.id, userId)).limit(1);
      await tx.insert(orderAuditLog).values({ orderId, userId, userName: [profile?.first, profile?.last].filter(Boolean).join(' ') || email,
        actionType: 'order.field_changed', metadata: { structuredEvent: { eventType: 'order.field_changed', entityType: 'order', entityId: orderId,
          displayLabel: `Order ${order.displayNumber || order.orderNumber}`, fieldKey: 'flags', fromValue: previous?.listLabel ?? '', toValue: value ?? '', actorUserId: userId, createdAt: new Date().toISOString() } } });
    }
    return { success: true, listLabel: value };
  },
});

const reorderInput = target.extend({ items: z.array(z.object({ id: z.string().min(1), sortOrder: z.number().int().min(0) }).strict()).min(1) });
async function reorderTarget(organizationId: string, { orderId, items }: z.infer<typeof reorderInput>, tx?: StaffOperationTransaction) {
  const ids = new Set(items.map(item => item.id));
  if (ids.size !== items.length) throw new StaffOperationError(400, 'Line item order contains duplicate IDs.');
  const order = await labelTarget(organizationId, orderId, tx);
  // The parent lock also serializes inserts which reference this order. Lock children in stable order.
  const query = (tx ?? db).select({ id: orderLineItems.id, description: orderLineItems.description, sortOrder: orderLineItems.sortOrder, status: orderLineItems.status })
    .from(orderLineItems).where(eq(orderLineItems.orderId, orderId)).orderBy(orderLineItems.id);
  const rows = (await (tx ? query.for('update') : query)).filter(row => row.status?.toLowerCase() !== 'canceled');
  if (rows.length !== ids.size || rows.some(row => !ids.has(row.id))) throw new StaffOperationError(409, 'Line items changed while reordering. Refresh and try again.');
  return { orderNumber: order.displayNumber || order.orderNumber, rows };
}

export const reorderOrderLines = defineStaffProtected({ ...staff, id: 'orders.reorderLines', version: '1', description: 'Reorder active lines of one order.',
  authorizeReceipt: async ({ organizationId }, { orderId }, tx) => { await labelTarget(organizationId, orderId, tx); },
  transports: [{ method: 'PATCH', path: '/api/orders/:orderId/line-items/reorder' }], input: reorderInput,
  effects: ['Set the sort positions and update timestamps for all specified active order lines'],
  async preview({ organizationId }, input, tx) {
    const { orderNumber, rows } = await reorderTarget(organizationId, input, tx);
    return { summary: `Reorder ${rows.length} lines on order ${orderNumber}`, details: { orderId: input.orderId, orderNumber, previous: rows, next: input.items }, revision: JSON.stringify([input.orderId, orderNumber, rows]) };
  },
  async execute({ organizationId }, input, tx) {
    await reorderTarget(organizationId, input, tx);
    for (const item of input.items) await tx.update(orderLineItems).set({ sortOrder: item.sortOrder, updatedAt: new Date() })
      .where(and(eq(orderLineItems.id, item.id), eq(orderLineItems.orderId, input.orderId)));
    return { success: true, items: input.items };
  },
});

async function componentTarget(organizationId: string, componentId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select().from(orderLineItemComponents).where(and(eq(orderLineItemComponents.organizationId, organizationId), eq(orderLineItemComponents.id, componentId))).limit(1);
  const [component] = await (tx ? query.for('update') : query);
  if (!component) throw new StaffOperationError(404, 'Component not found');
  return component;
}

export const voidOrderComponent = defineStaffProtected({ ...staff, id: 'orders.voidComponent', version: '1', description: 'Void a persisted order line component.',
  available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole),
  authorizeReceipt: async ({ organizationId }, { componentId }, tx) => { await componentTarget(organizationId, componentId, tx); },
  transports: [{ method: 'PATCH', path: '/api/order-line-item-components/:componentId/void' }], input: z.object({ componentId: z.string().min(1) }).strict(),
  effects: ['Set this component status to VOIDED and refresh its update timestamp'],
  async preview({ organizationId }, { componentId }, tx) {
    const row = await componentTarget(organizationId, componentId, tx);
    return { summary: `Void ${row.title} on order ${row.orderId}`, details: { orderId: row.orderId, lineItemId: row.orderLineItemId, componentId, title: row.title, qty: row.qty, amountCents: row.amountCents, previous: row.status, next: 'VOIDED' }, revision: JSON.stringify([row.id, row.updatedAt, row.status]) };
  },
  async execute({ organizationId }, { componentId }, tx) {
    const [updated] = await tx.update(orderLineItemComponents).set({ status: 'VOIDED', updatedAt: new Date() })
      .where(and(eq(orderLineItemComponents.id, componentId), eq(orderLineItemComponents.organizationId, organizationId))).returning();
    if (!updated) throw new StaffOperationError(404, 'Component not found');
    return { success: true, data: updated };
  },
});

const headerFields = z.object({ poNumber: z.string().max(64).nullable().optional(), label: z.string().nullable().optional(),priority:z.enum(['normal','rush','low']).optional(),trackingNumber:z.string().max(100).nullable().optional(),shippingInstructions:z.string().max(4000).nullable().optional() }).strict()
  .refine(fields => Object.keys(fields).length>0, 'Specify the changed header fields.');

async function headerBaseline(organizationId: string, orderId: string, tx?: StaffOperationTransaction) {
  const query = (tx ?? db).select({ orderNumber: orders.orderNumber, label: orders.label, poNumber: orders.poNumber, updatedAt: orders.updatedAt,
    priority:orders.priority,trackingNumber:orders.trackingNumber,shippingInstructions:orders.shippingInstructions,customerId: orders.customerId, contactId: orders.contactId }).from(orders).where(and(eq(orders.organizationId, organizationId), eq(orders.id, orderId))).limit(1);
  const [row] = await (tx ? query.for('update') : query);
  if (!row) throw new StaffOperationError(404, 'Order not found');
  if (!row.customerId && !row.contactId) throw new StaffOperationError(400, 'Select a customer or contact for this order.');
  return row;
}

export const editOrderMetadata = defineStaffProtected({ ...staff, id: 'orders.editMetadata', version: '2', description: 'Edit job label, PO number, priority, shipping instructions or tracking number together without changing ownership or billing.',
  transports: [{ method: 'PATCH', path: '/api/orders/:id' }], input: target.extend({ changes: headerFields }),
  effects: ['Save the selected order header fields', 'Record the canonical update and any changed field values in the order timeline'],
  authorizeReceipt: async ({ organizationId }, { orderId }, tx) => { await labelTarget(organizationId, orderId, tx); },
  async preview({ organizationId }, { orderId, changes }, tx) {
    const row = await headerBaseline(organizationId, orderId, tx);
    const previous = Object.fromEntries((Object.keys(changes) as Array<keyof typeof changes>).map(key=>[key,row[key]]));
    return { summary: `Edit header metadata for order ${row.orderNumber}`, details: { orderId, orderNumber: row.orderNumber, previous, next: changes }, revision: JSON.stringify([orderId, row.updatedAt, row.customerId, row.contactId, previous]) };
  },
  async execute({ organizationId, userId, organizationRole, email }, { orderId, changes }, tx) {
    const row = await headerBaseline(organizationId, orderId, tx);
    const { canonicalOrderOperations } = await import('../services/orders/canonicalOrderOperations');
    const saved = await canonicalOrderOperations.updateEditableHeader({ organizationId, orderId, actorUserId: userId, actorOrgRole: organizationRole, allowNonNew: true, changes }, tx);
    const [user] = await tx.select({ first: users.firstName, last: users.lastName }).from(users).where(eq(users.id, userId)).limit(1);
    for (const key of ['poNumber', 'label','priority','shippingInstructions'] as const) {
      if (changes[key] === undefined) continue;
      const fromValue = row[key]?.trim() || '', toValue = saved[key]?.trim() || '';
      if (fromValue === toValue) continue;
      await tx.insert(orderAuditLog).values({ orderId, userId, userName: [user?.first, user?.last].filter(Boolean).join(' ') || email, actionType: 'order.field_changed',
        metadata: { structuredEvent: { eventType: 'order.field_changed', entityType: 'order', entityId: orderId, displayLabel: `Order ${row.orderNumber}`, fieldKey: key === 'label' ? 'jobLabel' : key==='shippingInstructions'?'customerNotes':key, fromValue, toValue, actorUserId: userId, createdAt: new Date().toISOString() } } });
    }
    return projectStaffOrder(saved);
  },
});
