import { purchaseOrderLink } from '@shared/purchaseOrderCompletion';
import type { Express } from 'express';
import { createHash } from 'node:crypto';
import { and, eq, ilike, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { insertPurchaseOrderSchema, insertPurchaseOrderLineItemSchema, updatePurchaseOrderSchema, materials, orders, purchaseOrders, purchaseOrderLineItems, purchaseOrderPayments, purchaseOrderVendorDocuments, purchaseOrderRevisions, vendors } from '@shared/schema';
import { actualPurchaseCostSchema, otherPurchaseChargeKey, purchaseQuantity, purchaseOtherChargeSchema, purchaseAllocationSchema, receivablePurchaseOrderStatuses } from '@shared/purchaseOrderWorkflow';
import { canRecordPurchaseOrderPayment, recordPurchaseOrderPaymentSchema, voidPurchaseOrderPaymentSchema } from '@shared/purchaseOrderPayments';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { formatNormalizedMaterialCost } from '@shared/materialVendorCost';
import { db } from '../../db';
import { AccountingRepository, previewPurchasePayment } from '../../storage/accounting.repo';
import { InventoryRepository } from '../../storage/inventory.repo';
import { defineStaffRead, defineStaffProtected, StaffOperationError, staffOperationsFor, type StaffOperationActor, type StaffOperationTransaction, type StaffOperationTransport } from '../../operations';
import { listVendorDocuments } from './vendorDocumentService';
import { vendorSummarySchema, purchaseOrderSummarySchema, vendorSearchInputSchema, vendorSearchResultSchema, purchaseOrderSearchInputSchema, purchaseOrderSearchResultSchema } from '@shared/purchasingReadContracts';
import {listReadEvidence,type ReadEvidencePolicy,type PureReadFields} from '../../operations/readEvidence';

const id = z.string().min(1);
const version = z.number().int().nonnegative();
const versionBody = z.object({expectedVersion: version}).strict();
// The immutable wire input is JSON. Native schemas convert dates and decimal numbers
// after validation; never put transformed Date instances in a persisted review.
const decimal = z.union([z.string(),z.number().finite()]);
const date = z.union([z.string().date(),z.string().datetime({offset:true})]);
export const purchaseDraftWire = insertPurchaseOrderSchema.extend({issueDate:date,expectedDate:date.nullish(),shippingTotal:decimal.optional(),taxTotal:decimal.optional(),
  lineItems:z.array(insertPurchaseOrderLineItemSchema.extend({quantityOrdered:decimal,unitCost:decimal,manualLandedAmount:decimal.optional()}).strict()).min(1).max(500),
  otherCharges:z.array(purchaseOtherChargeSchema.extend({id:z.string().uuid().optional(),amount:decimal}).strict()).max(50).optional(),landedCostAllocation:purchaseAllocationSchema.strict().optional()}).strict();
const createWire = purchaseDraftWire;
const editWire = createWire.partial().extend({expectedVersion:version,revisionReason:updatePurchaseOrderSchema.shape.revisionReason,status:updatePurchaseOrderSchema.shape.status});
const paymentWire = recordPurchaseOrderPaymentSchema.innerType().extend({amount:decimal,method:z.string(),reference:z.string().nullish(),notes:z.string().nullish()}).strict();
const costWire = actualPurchaseCostSchema.innerType().innerType().extend({quantity:decimal.optional(),unitCost:decimal.optional(),total:decimal.optional()}).strict();
const receiptBody = versionBody.extend({items: z.array(z.object({lineItemId: id, quantityToReceive: decimal.refine(v=>purchaseQuantity.safeParse(v).success),
  receivedDate: z.string().datetime({offset: true}).optional()}).strict()).min(1).max(500)});
const ackBody = z.object({revision: version, reference: z.string().trim().min(1).max(1000)}).strict();
const target = z.object({purchaseOrderId: id}).strict();
const mount = (method:StaffOperationTransport['method'],...suffixes:string[]) => suffixes.map(s=>({method,path:'/api/purchase-orders'+s}));
const mounts = {create:mount('POST','','/workflow'), edit:mount('PATCH','/:id','/:id/workflow'), delete:mount('DELETE','/:id'),
  issue:mount('POST','/:id/issue','/:id/send'), receive:mount('POST','/:id/receive','/:id/receipts'), correct_receipt_date:mount('PATCH','/:id/receipts/:receiptEventId/date'), record_payment:mount('POST','/:id/payments'),
  void_payment:mount('POST','/:id/payments/:paymentId/void'),actual_cost:mount('POST','/:id/actual-costs'),archive:mount('POST','/:id/archive-current'),acknowledge:mount('POST','/:id/acknowledge')};
type Tx = StaffOperationTransaction;
type Actor = StaffOperationActor;
const logActor = (a: Actor & {userName?:string}) => ({userId: a.userId, userName: a.userName ?? a.email, ipAddress: a.ipAddress ?? undefined, userAgent: a.userAgent ?? undefined});
function fail(message: string, statusCode = 409): never { throw Object.assign(new Error(message), {statusCode}); }

// Bind only dependencies of this agreement, not a tenant-wide timestamp. Number allocation,
// PDF capture, stock movement, payment recording and audit writes belong to execute only.
async function state(actor: Actor, input: {purchaseOrderId?: string; paymentId?: string; receiptEventId?: string; body?: unknown}, action: string, tx?: Tx, review = false) {
  const q = tx ?? db;
  const org = actor.organizationId;
  const body = input.body as Partial<z.output<typeof updatePurchaseOrderSchema>> | undefined;
  const [po] = input.purchaseOrderId ? await q.select().from(purchaseOrders).where(and(eq(purchaseOrders.organizationId, org), eq(purchaseOrders.id,input.purchaseOrderId))) : [];
  if (input.purchaseOrderId && !po) fail('Purchase order not found.',404);
  if (po && body?.expectedVersion !== undefined && po.version !== body.expectedVersion) fail('The purchase order changed. Reload before retrying.');
  if (po && action === 'issue' && po.status !== 'draft') fail('Only draft purchase orders can be issued.');
  if (po && action === 'delete' && po.status !== 'draft') fail('Only draft purchase orders can be deleted.',400);
  if (po && action === 'receive' && !receivablePurchaseOrderStatuses.includes(po.status)) fail('Only issued purchase orders can receive items.');
  if (po && action === 'record_payment' && !canRecordPurchaseOrderPayment(po.status)) fail('Record payments on an issued purchase order.');
  const vendorId = body?.vendorId ?? po?.vendorId;
  const [vendor] = vendorId ? await q.select({id: vendors.id,name: vendors.name,terms: vendors.paymentTerms}).from(vendors).where(and(eq(vendors.organizationId,org),eq(vendors.id,vendorId))) : [];
  if (body?.vendorId && !vendor) fail('Select a vendor from this organization.',400);
  const [order] = body?.relatedOrderId ? await q.select({id: orders.id,number: orders.orderNumber}).from(orders).where(and(eq(orders.organizationId,org),eq(orders.id,body.relatedOrderId))) : [];
  if (body?.relatedOrderId && !order) throw Object.assign(new Error('Related Job / Order was not found for this organization.'),{statusCode:400,code:'RELATED_ORDER_NOT_FOUND'});
  const materialIds = Array.from(new Set(body?.lineItems?.flatMap(line => line.materialId ? [line.materialId] : []) ?? []));
  const stock = materialIds.length ? await q.select({id: materials.id, name:materials.name, sku:materials.sku, unit: materials.vendorCostUnit, conversion: materials.inventoryUnitsPerPurchaseUnit, minimum: materials.minimumPurchaseQuantity}).from(materials).where(and(eq(materials.organizationId,org),inArray(materials.id,materialIds))).orderBy(materials.id) : [];
  if (materialIds.length !== stock.length) fail('A selected material was not found in this organization.',400);
  const paymentRows = po && ['record_payment','void_payment'].includes(action) ? await q.select().from(purchaseOrderPayments).where(and(eq(purchaseOrderPayments.organizationId,org),eq(purchaseOrderPayments.purchaseOrderId,po.id))).orderBy(purchaseOrderPayments.id) : [];
  const payments = paymentRows.map(({id,amount,voidedAt})=>({id,amount,voidedAt}));
  if (input.paymentId && !payments.some(p => p.id === input.paymentId)) fail('Payment not found.',404);
  const paymentEffect = review && po && (action==='record_payment' || action==='void_payment') ? previewPurchasePayment(po,paymentRows,actor.userId,
    action==='record_payment' ? recordPurchaseOrderPaymentSchema.parse(input.body) : {paymentId:input.paymentId!, ...voidPurchaseOrderPaymentSchema.parse(input.body)}) : undefined;
  const costEffect = review && po && action==='actual_cost' ? await new AccountingRepository(q).previewActualCost(po,actualPurchaseCostSchema.parse(input.body)) : undefined;
  const lines = po && ['receive','issue','edit','delete','actual_cost','archive'].includes(action) ? await q.select({id:purchaseOrderLineItems.id,
    description:purchaseOrderLineItems.description,materialId:purchaseOrderLineItems.materialId,purchaseUnit:purchaseOrderLineItems.purchaseUnit,quantityOrdered:purchaseOrderLineItems.quantityOrdered,
    quantityReceived:purchaseOrderLineItems.quantityReceived,unitCost:purchaseOrderLineItems.unitCost,conversion:purchaseOrderLineItems.inventoryUnitsPerPurchaseUnit})
    .from(purchaseOrderLineItems).where(eq(purchaseOrderLineItems.purchaseOrderId,po.id)).orderBy(purchaseOrderLineItems.position,purchaseOrderLineItems.id) : [];
  const items = action === 'receive' ? receiptBody.parse(input.body).items : [];
  const requestedIds = new Set(items.map(item=>item.lineItemId));
  const affectedIds = Array.from(new Set(lines.flatMap(line=>requestedIds.has(line.id) && line.materialId ? [line.materialId] : [])));
  const affectedStock = affectedIds.length ? await q.select({id:materials.id,name:materials.name,stockQuantity:materials.stockQuantity,inventoryUnit:materials.inventoryUnit,
    vendorCost:materials.vendorCostPerUnit,inventoryCost:materials.costPerUnit,vendorLastPriceCents:materials.vendorLastPriceCents,
    lastPriceUpdatedAt:materials.vendorLastPriceUpdatedAt}).from(materials).where(and(eq(materials.organizationId,org),inArray(materials.id,affectedIds))).orderBy(materials.id) : [];
  if (affectedIds.length!==affectedStock.length) fail('A receipt material is no longer available.');
  const quantities = new Map(affectedStock.map(row=>[row.id,Number(row.stockQuantity)]));
  const received = new Map(lines.map(row=>[row.id,Number(row.quantityReceived)]));
  const seen = new Set<string>();
  const receipt = items.map(item=>{
    const line = lines.find(l=>l.id===item.lineItemId);
    if (!line || seen.has(line.id)) fail('Receipt contains a duplicate or unknown line.',400);
    seen.add(line.id);
    const quantity = Number(item.quantityToReceive);
    if (Math.round(quantity*100)+Math.round(Number(line.quantityReceived)*100)>Math.round(Number(line.quantityOrdered)*100)) fail('Cannot receive more than ordered for '+line.description+'.',400);
    received.set(line.id,quantity+Number(line.quantityReceived));
    const delta = line.materialId ? quantity*Number(line.conversion) : 0;
    if (line.materialId) quantities.set(line.materialId,(quantities.get(line.materialId) ?? 0)+delta);
    return {line:line.description, materialId:line.materialId, receivedDate:item.receivedDate ?? null, inventoryUnitsAdded:delta, stockAfter:line.materialId ? quantities.get(line.materialId) : null,
      purchaseUnitCost:line.unitCost, inventoryUnitCostAfter:line.materialId ? formatNormalizedMaterialCost(Number(line.unitCost)/Number(line.conversion)) : null};
  });
  const statusAfter = items.length ? (lines.every(l=>Math.round(received.get(l.id)!*100)>=Math.round(Number(l.quantityOrdered)*100))?'received':'partially_received') : null;
  const replacedCost = costEffect && po?.actualCosts[costEffect.key];
  const receiptDateCorrection = action === 'correct_receipt_date' && po && input.receiptEventId
    ? await new AccountingRepository(q).getPurchaseReceiptDate(org,po.id,input.receiptEventId) : undefined;
  return {purchaseOrder: po && {id: po.id,number: po.poNumber,status: po.status,version: po.version,total: po.grandTotal,issueDate:po.issueDate}, vendor,order,materials:stock,payments,lines,receipt,receiptDateCorrection,affectedStock,statusAfter,paymentEffect,costEffect,
    privateCostMetadata: replacedCost ? [replacedCost.reason, replacedCost.reference] : undefined};
}

type PoDetail = NonNullable<Awaited<ReturnType<AccountingRepository['getPurchaseOrderWithLines']>>>;
type PoListRow = Awaited<ReturnType<AccountingRepository['getPurchaseOrders']>>[number];

// Select scalar leaves only. Never copy a JSON object, including one in a legacy snapshot,
// by selecting its parent key. Dates are serialized the same way as in native HTTP.
function scalarFields(row:object, ...keys:string[]) {
  return Object.fromEntries(keys.flatMap(key=>{
    const value=(row as Record<string,unknown>)[key];
    return value===null || typeof value==='string' || typeof value==='number' || typeof value==='boolean' || value instanceof Date ? [[key,value]] : [];
  }));
}
const chargeView=(c:object)=>scalarFields(c,'id','description','amount','allocatable');
function poHeader(p:PoListRow|PoDetail) {
  return {...scalarFields(p,'id','poNumber','vendorId','relatedOrderId','status','issueDate','expectedDate','receivedDate','version','revision','itemSummary',
    'subtotal','shippingTotal','taxTotal','grandTotal','originalTotal','actualTotal','actualProvisional','expectedTaxProvisional','paymentTerms','paymentMethod'),
    vendor:p.vendor && scalarFields(p.vendor,'id','name'),relatedOrder:p.relatedOrder && scalarFields(p.relatedOrder,'id','orderNumber','displayNumber','jobNumber'),
    otherCharges:p.otherCharges.map(chargeView)};
}
function detailView(p:PoDetail) {
  const landed=(v:PoDetail['expectedLandedCosts']|PoDetail['actualLandedCosts'])=>v && ({...scalarFields(v,'error','eligibleTotal','allocatedTotal','unallocatedTotal','final'),
    lines:v.lines.map(l=>scalarFields(l,'index','amount','purchaseUnitCost','inventoryUnitCost'))});
  const costKeys=new Set(['freight','tax',...p.lineItems.map(l=>l.id),...p.otherCharges.map(c=>otherPurchaseChargeKey(c.id)),
    ...(p.originalCharges?.otherCharges??[]).map(c=>otherPurchaseChargeKey(c.id))]);
  return {...poHeader(p),...scalarFields(p,'notes'),
    vendor:p.vendor && scalarFields(p.vendor,'id','name','email','salesRepName','salesRepEmail'),
    relatedOrder:p.relatedOrder && scalarFields(p.relatedOrder,'id','orderNumber','displayNumber','jobNumber','customerName','status','state','primaryDescription','dueDate','createdAt','poNumber','label'),
    lineItems:p.lineItems.map(l=>scalarFields(l,'id','materialId','description','vendorSku','quantityOrdered','quantityReceived','inventoryUnitsPerPurchaseUnit','purchaseUnit','manualLandedAmount','unitCost','lineTotal','notes')),
    originalLines:p.originalLines && p.originalLines.map(l=>scalarFields(l,'id','quantityOrdered','unitCost','lineTotal')),
    originalCharges:p.originalCharges && {...scalarFields(p.originalCharges,'shippingTotal','taxTotal','expectedTaxProvisional'),otherCharges:p.originalCharges.otherCharges.map(chargeView)},
    actualCosts:Object.fromEntries(Object.entries(p.actualCosts).filter(([key])=>costKeys.has(key)).map(([key,c])=>[key,scalarFields(c,'quantity','unitCost','total','final')])),
    landedCostAllocation:p.landedCostAllocation && scalarFields(p.landedCostAllocation,'method','includeFreight'),
    expectedLandedCosts:landed(p.expectedLandedCosts),actualLandedCosts:landed(p.actualLandedCosts),
    revisions:p.revisions.map(r=>scalarFields(r,'revision','source','reason','actorId','createdAt','total')),
    timeline:p.timeline.map(event=>{
      const next=event.newValues;
      const revision=next && typeof next==='object' && 'revision' in next ? next.revision : undefined;
      const values = next && typeof next === 'object' ? next as Record<string,unknown> : {};
      return {...scalarFields(event,'id','actionType','description','createdAt','userId','userName'),
        ...scalarFields(event,'effectiveReceivedDate'),
        ...(typeof revision==='number' && Number.isSafeInteger(revision) && {newValues:{revision}}),
        ...(['RECEIPT_DATE_CORRECT','PO_DATE_CORRECT'].includes(event.actionType) && {newValues:scalarFields(values,'receiptEventId','receivedDate','issueDate')}),
      };
    })};
}

export function registerPurchaseOrderOperations(app: Express) {
  const registry = staffOperationsFor(app);
  const repo = new AccountingRepository();
  function read<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>,R>(id:string, path:string,description:string,input:S,
    run:(actor:Actor,input:z.output<S>)=>Promise<R>, adminOnly=false, replay?:{evidence:ReadEvidencePolicy;retainProjection?:boolean;mcpRead?:true}|{pureReadFields:PureReadFields}, project?:(row:R)=>unknown) {
    registry.register(defineStaffRead({id,description,input,...replay,transports:[{method:'GET',path}],
      available:a=>!adminOnly || hasAdminOrOwnerOperationalRole(a.organizationRole),
      authorize:()=>{}, // Each native read scopes its query to the actor's organization.
      ...(project && {projectForDispatch:(_actor:Actor,row:unknown)=>project(row as R)}),read:run}));
  }
  read('vendors.list','/api/vendors','List vendors with staff search and pagination.',z.object({search:z.string().optional(),isActive:z.boolean().optional(),page:z.number().optional(),pageSize:z.number().optional()}).strict(),(a,i)=>repo.getVendors(a.organizationId,i),false,
    {evidence:listReadEvidence((a,ids)=>repo.getVendors(a.organizationId,{pageSize:Math.max(1,ids.length)},ids))});
  read('vendors.detail','/api/vendors/:id','Read a vendor in this organization.',z.object({vendorId:id}).strict(),(a,i)=>repo.getVendorById(a.organizationId,i.vendorId),false,{pureReadFields:{vendorId:'uuid'}});
  const vendorSummary=({id,name,isActive,email,phone}:Awaited<ReturnType<typeof repo.getVendors>>[number])=>vendorSummarySchema.parse({id,name,isActive,email,phone,sourceLink:{label:name,href:`/vendors/${encodeURIComponent(id)}`}});
  const poSummary=({id,poNumber,status,vendor,relatedOrder,issueDate,expectedDate,grandTotal,itemSummary}:Awaited<ReturnType<typeof repo.getPurchaseOrders>>[number])=>purchaseOrderSummarySchema.parse({id,poNumber,status,vendor,relatedOrder,issueDate:issueDate.toISOString(),expectedDate:expectedDate?.toISOString()??null,grandTotal,itemSummary,sourceLink:{label:poNumber,href:`/purchase-orders/${encodeURIComponent(id)}`}});
  // The lookahead row also establishes a fact (there was another page). Keep its
  // identity in the server receipt, not in the HTTP or provider result.
  const pageRows=new WeakMap<object,Record<string,unknown>[]>();
  function remembered<T extends object>(result:T,rows:Record<string,unknown>[]) {pageRows.set(result,rows);return result;}
  const snapshot=(reload:(actor:Actor,ids:string[])=>Promise<Record<string,unknown>[]>)=>({retainProjection:true,evidence:listReadEvidence(async(a,ids)=>{
    const result={};return remembered(result,ids.length ? await reload(a,ids) : []);
  },value=>{const rows=pageRows.get(value as object);if(!rows) throw new Error('Missing procurement page');return {view:0,rows};})});
  read('vendors.search','/api/vendors','Search one bounded vendor page by contact information or active state. Follow nextPage when present.',vendorSearchInputSchema,async(a,{limit,page,...filters})=>{
    const rows=await repo.getVendors(a.organizationId,{...filters,page,pageSize:limit,lookahead:true});
    const reduced=rows.map(vendorSummary);
    return remembered(vendorSearchResultSchema.parse({page,nextPage:rows.length>limit?page+1:null,vendors:reduced.slice(0,limit)}),reduced);
  },false,{...snapshot(async(a,ids)=>(await repo.getVendors(a.organizationId,{pageSize:ids.length},ids)).map(vendorSummary)),mcpRead:true});
  read('purchase_orders.search','/api/purchase-orders','Search a bounded purchase order page by vendor, status, PO number, notes or issue dates. The summary excludes payment instructions.',purchaseOrderSearchInputSchema,async(a,{limit,page,...filters})=>{
    const rows=await repo.getPurchaseOrders(a.organizationId,{...filters,page,pageSize:limit,lookahead:true});
    const reduced=rows.map(poSummary);
    return remembered(purchaseOrderSearchResultSchema.parse({page,nextPage:rows.length>limit?page+1:null,purchaseOrders:reduced.slice(0,limit)}),reduced);
  },false,{...snapshot(async(a,ids)=>(await repo.getPurchaseOrders(a.organizationId,undefined,ids)).map(poSummary)),mcpRead:true});
  read('purchase_orders.list','/api/purchase-orders','List purchase orders with staff filters. Open the authorized purchase order detail to view private payment instructions.',z.object({vendorId:id.optional(),status:z.string().optional(),search:z.string().optional(),startDate:z.string().optional(),endDate:z.string().optional()}).strict(),(a,i)=>repo.getPurchaseOrders(a.organizationId,i),false,undefined,rows=>rows.map(poHeader));
  read('purchase_orders.related_orders','/api/purchase-orders/related-orders/search','Find eligible related jobs and orders.',z.object({query:z.string().optional(),limit:z.number().optional(),recent:z.boolean().optional()}).strict(),(a,i)=>repo.searchPurchaseOrderRelatedOrders(a.organizationId,i));
  const optionFields={id:materials.id,name:materials.name,sku:materials.sku,vendorSku:materials.vendorSku,color:materials.color,preferredVendorId:materials.preferredVendorId,purchaseUnit:materials.vendorCostUnit,inventoryUnit:materials.inventoryUnit,conversion:materials.inventoryUnitsPerPurchaseUnit,minimum:materials.minimumPurchaseQuantity};
  read('purchase_orders.material_options','/api/purchase-orders/material-options','Search active PO line material choices by name, SKU, vendor SKU or color. Use the concrete material ID; a manual line has no materialId.',z.object({search:z.string().trim().max(255).optional(),limit:z.number().int().min(1).max(50).default(20),page:z.number().int().min(1).max(10000).default(1)}).strict(),async(a,{search,limit,page})=>{
    const pattern='%'+(search??'').replace(/[\\%_]/g,'\\$&')+'%';
    const rows=await db.select(optionFields).from(materials)
      .where(and(eq(materials.organizationId,a.organizationId),eq(materials.isActive,true),search?or(ilike(materials.name,pattern),ilike(materials.sku,pattern),ilike(materials.vendorSku,pattern),ilike(materials.color,pattern)):undefined)).orderBy(materials.name,materials.id).offset((page-1)*limit).limit(limit+1);
    return remembered({materials:rows.slice(0,limit),nextPage:rows.length>limit?page+1:null},rows);
  },false,{...snapshot((a,ids)=>db.select(optionFields).from(materials).where(and(eq(materials.organizationId,a.organizationId),eq(materials.isActive,true),inArray(materials.id,ids)))),mcpRead:true});
  registry.register(defineStaffRead({id:'purchase_orders.detail', mcpRead: true,description:'Read a purchase order, its lines, revisions and timeline. Use the authenticated detail link for private payment instructions and raw audit snapshots.',input:target,transports:[{method:'GET',path:'/api/purchase-orders/:id'}],available:()=>true,authorize:()=>{},
    read:(a,i)=>repo.getPurchaseOrderWithLines(a.organizationId,i.purchaseOrderId),recordLink:data=>{const {id,poNumber}=data as {id:string;poNumber:string};return purchaseOrderLink(id,poNumber);},
    projectForDispatch:(_,data)=>{
    return data ? detailView(data as PoDetail) : null;
  }}));
  read('purchase_orders.payments','/api/purchase-orders/:id/payments','Read recorded payment history and balance.',target,(a,i)=>repo.getPurchaseOrderPayments(a.organizationId,i.purchaseOrderId));
  read('purchase_orders.vendor_documents','/api/purchase-orders/:id/vendor-documents','List linked supplier documents and their references without original file bytes.',target,(a,i)=>listVendorDocuments(a.organizationId,i.purchaseOrderId),true);
  const poPath=(id:string)=>'/api/purchase-orders/'+encodeURIComponent(id);
  read('purchase_orders.document_original','/api/purchase-orders/:id/vendor-documents/:documentId/original','Get the authenticated staff download link to the original supplier document.',target.extend({documentId:id}),async(a,i)=>{
    const d=purchaseOrderVendorDocuments;
    const [row]=await db.select({filename:d.fileName}).from(d).where(and(eq(d.organizationId,a.organizationId),eq(d.purchaseOrderId,i.purchaseOrderId),eq(d.id,i.documentId)));
    if (!row) fail('Document not found.',404);
    return {...row,href:poPath(i.purchaseOrderId)+'/vendor-documents/'+encodeURIComponent(i.documentId)+'/original'};
  },true);
  read('purchase_orders.revision_pdf','/api/purchase-orders/:id/revisions/:revision/pdf','Get an authenticated PDF link to the archived revision.',target.extend({revision:version}),async(a,i)=>{
    const r=purchaseOrderRevisions;
    const [row]=await db.select({revision:r.revision}).from(r).innerJoin(purchaseOrders,eq(r.purchaseOrderId,purchaseOrders.id)).where(and(eq(purchaseOrders.organizationId,a.organizationId),eq(r.purchaseOrderId,i.purchaseOrderId),eq(r.revision,i.revision)));
    if (!row) fail('Purchase order revision not found.',404);
    return {href:poPath(i.purchaseOrderId)+'/revisions/'+row.revision+'/pdf',contentType:'application/pdf'};
  });
  function operation<S extends z.ZodType<Record<string,unknown>,z.ZodTypeDef,any>>(action: keyof typeof mounts, description: string, effects: string[], input: S,
    execute: (repo: AccountingRepository, actor: Actor, data: z.output<S>, tx: Tx) => Promise<unknown>) {
    registry.register(defineStaffProtected({id: 'purchase_orders.' + action, version: '1', transports:mounts[action],description, effects, input,
      available: actor => hasAdminOrOwnerOperationalRole(actor.organizationRole),
      authorize: async (actor, data, tx) => { await state(actor, data, action, tx); },
      ...(action!=='create'?{authorizeReceipt:async(actor:Actor,data:z.output<S>,tx?:Tx)=>{
        // A completed transition cannot be authorized by its pre-write state.
        // lookup() rechecks membership and admin/owner. Withhold history if the
        // current tenant no longer owns the target, including after deletion.
        if(typeof data.purchaseOrderId!=='string')throw new StaffOperationError(404,'Receipt unavailable');
        const [row]=await (tx??db).select({id:purchaseOrders.id}).from(purchaseOrders).where(and(eq(purchaseOrders.organizationId,actor.organizationId),eq(purchaseOrders.id,data.purchaseOrderId))).limit(1);
        if(!row)throw new StaffOperationError(404,'Receipt unavailable');
      }}:{}),
      preview: async (actor, data, tx) => {
        const snapshot = await state(actor,data,action,tx,true);
        const {privateCostMetadata: _private, ...visible} = snapshot;
        const details = JSON.parse(JSON.stringify({ ...visible, changes: data }));
        return {summary: description, details, revision: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')};
      },
      execute: (actor,data,tx) => execute(new AccountingRepository(tx),actor,data,tx),
    }));
  }
  operation('create','Create a draft purchase order for tracking. Do not issue, receive inventory, record payment, or link an original vendor document. Use apply_vendor_document to retain an attached original.', ['purchase_order.create'],z.object({body: createWire.refine(v=>insertPurchaseOrderSchema.safeParse(v).success,'Invalid purchase order data.')}).strict(),
    (r,a,{body}) => r.createPurchaseOrder(a.organizationId,{...insertPurchaseOrderSchema.parse(body),createdByUserId:a.userId},logActor(a)));
  operation('edit','Edit the saved purchase order; archive a new revision when required.', ['purchase_order.edit','agreement.revise_if_issued'],target.extend({body:editWire.refine(v=>updatePurchaseOrderSchema.safeParse(v).success,'Invalid purchase order update.')}),
    (r,a,i) => r.updatePurchaseOrder(a.organizationId,i.purchaseOrderId,updatePurchaseOrderSchema.parse(i.body),logActor(a)));
  operation('issue','Issue the saved agreement and archive its PDF. Do not send email.', ['agreement.issue','revision.archive'],target.extend({body:versionBody}),
    (r,a,i) => r.sendPurchaseOrder(a.organizationId,i.purchaseOrderId,i.body.expectedVersion,logActor(a)));
  operation('receive','Record actual receipts and update stock and vendor costs. Each line can have its own effective receivedDate; a vendor order confirmation alone does not establish receipt.', ['receipt.record','inventory.adjust','material.update_cost'],target.extend({body:receiptBody}),
    (r,a,i,tx) => r.receivePurchaseOrderLines(a.organizationId,i.purchaseOrderId,i.body.items.map(v=>({...v,quantityToReceive:purchaseQuantity.parse(v.quantityToReceive),receivedDate:v.receivedDate ? new Date(v.receivedDate) : undefined})),logActor(a),i.body.expectedVersion,new InventoryRepository(tx)));
  operation('correct_receipt_date','Correct the effective date of a recorded receipt without receiving stock again.', ['receipt.correct_date'],target.extend({receiptEventId:id,body:versionBody.extend({receivedDate:z.string().datetime({offset:true})})}),
    (r,a,i) => r.correctPurchaseReceiptDate(a.organizationId,i.purchaseOrderId,i.receiptEventId,new Date(i.body.receivedDate),i.body.expectedVersion,logActor(a)));
  operation('record_payment','Record a vendor payment in PO history; do not transfer money or receive items.', ['vendor_payment.record'],target.extend({body:paymentWire.refine(v=>recordPurchaseOrderPaymentSchema.safeParse(v).success,'Invalid vendor payment.')}),
    (r,a,i) => r.recordPurchaseOrderPayment(a.organizationId,i.purchaseOrderId,recordPurchaseOrderPaymentSchema.parse(i.body),logActor(a)));
  operation('void_payment','Void the specified PO payment entry; do not reverse a bank transfer.', ['vendor_payment.void'],target.extend({paymentId:id,body:voidPurchaseOrderPaymentSchema}),
    (r,a,i) => r.voidPurchaseOrderPayment(a.organizationId,i.purchaseOrderId,i.paymentId,i.body.reason,logActor(a)));
  operation('actual_cost','Record the actual acquisition cost; do not receive items or record payment.', ['purchase_order.actual_cost'],target.extend({body:costWire.refine(v=>actualPurchaseCostSchema.safeParse(v).success,'Invalid acquisition cost.')}),
    (r,a,i) => r.recordPurchaseOrderActualCost(a.organizationId,i.purchaseOrderId,actualPurchaseCostSchema.parse(i.body),logActor(a)));
  operation('archive','Archive the current saved agreement as a PDF revision.', ['revision.archive'],target.extend({body:versionBody}),
    (r,a,i) => r.archiveCurrentPurchaseOrder(a.organizationId,i.purchaseOrderId,i.body.expectedVersion,logActor(a)));
  operation('delete','Delete the draft purchase order.', ['purchase_order.delete'],target,
    async (r,a,i) => { await r.deletePurchaseOrder(a.organizationId,i.purchaseOrderId,logActor(a)); return {deleted:true}; });
  operation('acknowledge','Record a vendor acknowledgment against the selected revision.', ['agreement.acknowledge'],target.extend({body:ackBody}),
    async (r,a,i) => {
      const {revision,reference} = i.body;
      const saved = await r.getPurchaseOrderRevision(a.organizationId,i.purchaseOrderId,revision);
      if (saved.revision.source === 'legacy_capture' && saved.po.revision !== revision) fail('Select a verified issued revision or the current saved agreement.',400);
      await r.recordPurchaseOrderActivity(saved.po,logActor(a),'ACKNOWLEDGE','Recorded vendor acknowledgment for revision ' + revision,{revision,reference});
      return {acknowledged:true};
    });
  return registry;
}
