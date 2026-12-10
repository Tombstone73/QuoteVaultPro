import { printAgentRecentlyAvailable } from './printAgentPresence';
import { scheduleDirectPrintWake } from './scheduleDirectPrintWake';
import { createHash } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { directPrintJobs, localBridgeAgents, orders, printerProfiles, productionJobs, upsLabelPurchases, upsPackageLabels } from '@shared/schema';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { productionTicketPrintRequestSchema } from '@shared/productionTicketDirectPrint';
import { itemTagDirectPrintRequestSchema } from '@shared/itemTagDirectPrint';
import { effectiveOrderFulfillmentMethod } from '@shared/orderFulfillmentMethod';
import { shippingDirectPrintRequestSchema, upsLabelDirectPrintRequestSchema } from '@shared/directPrintDocuments';
import { buildPickupTravelerProgressSnapshot, pickupTravelerBoxSchema } from '@shared/pickupTravelerProgress';
import type { PickupTravelerPrintContext } from '@shared/productionTicket';
import { db } from '../db';
import { defineStaffProtected, StaffOperationError, type StaffOperationRegistry, type StaffOperationTransaction } from '../operations';
import { canAgentServeQueue } from './printAgentQueueMapping';
import { supportedAgentDocumentTypes } from '../lib/directPrintAgentCapabilities';
import { getOrderTravelerSource } from './orderTravelerSourceService';
import { getShippingDocumentSource } from './shippingDocumentService';
import { canonicalFulfillmentOperations } from './fulfillment/canonicalFulfillmentOperations';
import { loadSavedPickupTraveler } from './pickupTravelerLifecycle';
import { loadItemTagArtwork } from './itemTagDirectPrint';

type Store = Pick<typeof db, 'select'>;
type Job = typeof directPrintJobs.$inferSelect;
const key = z.string().trim().min(1).max(160);
const conflict = (msg: string): never => { throw new StaffOperationError(409, msg); };
export const printDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)) : v)).digest('hex');

async function destination(store: Store, org: string, id: string, type: string, submitting: boolean) {
  const [row] = await store.select({ profile: printerProfiles, agentId: localBridgeAgents.id, tokenHash: localBridgeAgents.tokenHash, name: localBridgeAgents.name, machine: localBridgeAgents.machineLabel, agentVersion: localBridgeAgents.agentVersion, lastSeenAt: localBridgeAgents.lastSeenAt, connectionHealth: localBridgeAgents.connectionHealth, knownWindowsQueues: localBridgeAgents.knownWindowsQueues, configuredTravelerPrinterName: localBridgeAgents.configuredTravelerPrinterName }).from(printerProfiles).innerJoin(localBridgeAgents, and(eq(printerProfiles.printAgentId, localBridgeAgents.id), eq(localBridgeAgents.organizationId, org), eq(localBridgeAgents.status, 'active'))).where(and(eq(printerProfiles.organizationId, org), eq(printerProfiles.id, id), eq(printerProfiles.isActive, true)));
  if (!row || !row.profile.windowsQueueName || !canAgentServeQueue(row, row.profile.windowsQueueName)) throw new StaffOperationError(409, 'Saved printer or its paired Windows queue is unavailable.');
  const p = row.profile, capability = ['production_ticket','item_tag','pickup_traveler'].includes(type) ? 'traveler' : type;
  if (!supportedAgentDocumentTypes(row.agentVersion).includes(type === 'item_tag' ? 'traveler' : type) ||
    (type !== 'profile_test' && !p.supportedDocuments.includes(capability)) || (type === 'ups_label' && p.printerType !== 'shipping_label') ||
    (type === 'profile_test' && (p.printerType === 'other' || (p.printerType === 'shipping_label' && !p.supportedDocuments.includes('ups_label')))) ||
    (type === 'production_ticket' && (p.intendedUse !== 'production_ticket' || p.printerType !== 'production_ticket')) ||
    (type === 'item_tag' && (p.printerType !== 'production_ticket' || Number(p.receiptWidthMm) !== 80))) conflict('Printer media or agent version is incompatible.');
  if (submitting && ['production_ticket','item_tag'].includes(type) && !printAgentRecentlyAvailable(row)) conflict('The paired printer agent appears offline.');
  return { id, agentId: row.agentId, workstation: row.machine ?? row.name, queueName: row.profile.windowsQueueName, name: p.displayName, location: p.location, media: p.printerType, width: p.receiptWidthMm, feed: p.trailingFeedMm };
}

export const printPayload = (job: Pick<Job, 'printContext'>) => { const { reviewedPrint: _seal, ...payload } = job.printContext ?? {}; return payload; };
export async function verifiedPrintQueue(job: Job) {
  const seal = job.printContext?.reviewedPrint as { version?: number; destination?: string; payload?: string } | undefined;
  if (!seal || seal.version !== 1) return null;
  try {
    const dest = await destination(db, job.organizationId, job.destinationId, job.documentType, false);
    const payload = printPayload(job);
    // Pickup binding is native fulfillment metadata attached *after* printing, not part of the reviewed document.
    if (job.documentType === 'pickup_traveler') delete payload.pickupHandoffId;
    if (job.agentId === dest.agentId && seal.destination === printDigest(dest) && seal.payload === printDigest([job.documentType, job.orderId, job.copies, job.printNote, payload])) return dest.queueName;
  } catch (error) { if (!(error instanceof StaffOperationError)) throw error; }
  return null;
}

type Prepared = { type: string; destinationId: string; orderId?: string; copies?: number; note?: string; payload: Record<string, unknown>; review: Record<string, unknown> };
const traveler = z.object({ orderId:key, destinationId:key, copies:z.coerce.number().int().min(1).max(99), printNote:z.string().trim().max(1000).optional(), requestKey:key }).strict();
const pickupBase = z.object({ orderId:key, destinationId:key, requestKey:key });
const pickup = z.union([pickupBase.extend({ reprintJobId:key }).strict(), pickupBase.extend({ currentBox:z.union([z.number(),z.string(),z.null()]).optional(), totalBoxes:z.union([z.number(),z.string(),z.null()]).optional(), printBlankBoxFields:z.boolean().optional(), lineQuantities:z.array(z.object({orderLineItemId:key,quantity:z.coerce.number().int().positive()}).strict()).min(1).max(100) }).strict()]);
export function registerReviewedDirectPrint(registry: StaffOperationRegistry) {
  function bind<S extends z.ZodTypeAny>(id: string, path: string, schema: S, prepare: (store: Store, org: string, input: z.output<S>) => Promise<Prepared>, admin = false) {
    async function freeze(store: Store, org: string, input: z.output<S>) {
      const p = await prepare(store, org, input), dest = await destination(store, org, p.destinationId, p.type, true);
      const payload = { ...p.payload, queueName: dest.queueName, ...(p.type === 'profile_test' ? { profileName:dest.name, workstation:dest.workstation, receiptWidthMm:Number(dest.width)||80, mediaKind:dest.media === 'shipping_label' ? 'label' : dest.media === 'production_ticket' ? 'receipt' : 'document' } : {}) };
      const sealed = {...payload}; if (p.type === 'pickup_traveler') delete (sealed as Record<string,unknown>).pickupHandoffId;
      const digest = printDigest([p.type, p.orderId ?? null, p.copies ?? 1, p.note || null, sealed]);
      return { p, dest, payload, digest };
    }
    // Capture the final GO read on its transaction. Never reconstruct a reviewed document between verification and insert.
    const confirmed = new WeakMap<StaffOperationTransaction,{binding:string;value:Awaited<ReturnType<typeof freeze>>}>();
    registry.register(defineStaffProtected({ id, description:`Submit a reviewed ${id} print job to a saved physical printer.`, transports:[{ method:'POST', path }], input:schema, version:'1', available:a=>!admin || hasAdminOrOwnerOperationalRole(a.organizationRole ?? ''), authorize:()=>{}, effects:['Queues the approved document and copy count for the exact paired printer. Does not purchase a label or change fulfillment.'],
      preview: async (a,i,tx) => { const value=await freeze(tx ?? db,a.organizationId,i); if(tx)confirmed.set(tx,{binding:printDigest([a.organizationId,a.userId,i]),value}); const {p,dest,digest}=value; return { revision: printDigest([dest,digest]), summary:`Print ${p.copies ?? 1} ${p.type} on ${dest.name}`, details:{ ...p.review, destination:dest, documentHash:digest, copies:p.copies ?? 1 } }; },
      execute: async (a,i,tx) => {
        const where = and(eq(directPrintJobs.organizationId,a.organizationId),eq(directPrintJobs.requestKey,i.requestKey)), request = printDigest([id,i]);
        const receipt = (job: Job | undefined, duplicate: boolean) => { const seal=job?.printContext?.reviewedPrint as {request?:string;type?:string}|undefined; if (!job || job.createdByUserId !== a.userId || seal?.request !== request || seal.type!==job.documentType) throw new StaffOperationError(409,'Key belongs to another print request.'); return { id:job.id,status:job.status,duplicate,durablyQueued:true,lastError:job.lastError,wake:scheduleDirectPrintWake(job) }; };
        const [old] = await tx.select().from(directPrintJobs).where(where); if (old) return receipt(old,true);
        const cached=confirmed.get(tx); confirmed.delete(tx);
        const {p,dest,payload,digest} = cached?.binding===printDigest([a.organizationId,a.userId,i])?cached.value:await freeze(tx,a.organizationId,i);
        const [job] = await tx.insert(directPrintJobs).values({ organizationId:a.organizationId,createdByUserId:a.userId,requestKey:i.requestKey,destinationId:dest.id,agentId:dest.agentId,orderId:p.orderId ?? null,documentType:p.type,copies:p.copies ?? 1,printNote:p.note || null,trailingFeedMm:['profile_test','ups_label'].includes(p.type)?'0':dest.feed, printContext:{...payload,reviewedPrint:{version:1,type:p.type,request,destination:printDigest(dest),payload:digest}} }).onConflictDoNothing({target:[directPrintJobs.organizationId,directPrintJobs.requestKey]}).returning();
        return receipt(job ?? (await tx.select().from(directPrintJobs).where(where))[0],!job);
      } }));
  }
  bind('printing.ticket.queue','/api/production/jobs/:jobId/direct-print/ticket',productionTicketPrintRequestSchema.extend({jobId:key}).strict(),async(store,org,i)=>{
    const [job] = await store.select({ orderId:orders.id }).from(productionJobs).innerJoin(orders,and(eq(productionJobs.orderId,orders.id),eq(orders.organizationId,org))).where(and(eq(productionJobs.organizationId,org),eq(productionJobs.id,i.jobId)));
    if (!job) throw new StaffOperationError(404,'Production job unavailable');
    return { type:'production_ticket', orderId:job.orderId, destinationId:i.destinationId,payload:{productionJobId:i.jobId,fingerprint:createHash('sha256').update(JSON.stringify(i.ticket)).digest('hex'),ticket:i.ticket},review:{jobId:i.jobId,rows:i.ticket.rows.map(r=>({label:r.label,value:r.value})),reason:i.ticket.reason} };
  });
  bind('printing.traveler.direct_job','/api/orders/:orderId/direct-print/traveler',traveler,async(s,o,i)=>{
    const source = await getOrderTravelerSource(o,i.orderId,null,s); if (!source) throw new StaffOperationError(404,'Order traveler unavailable');
    return {type:'traveler',orderId:i.orderId,copies:i.copies,note:i.printNote,destinationId:i.destinationId,payload:{source},review:{order:source.orderNumber,lines:source.lineItems,printNote:i.printNote ?? null}};
  });
  bind('printing.item_tag.queue','/api/orders/:orderId/direct-print/item-tag',itemTagDirectPrintRequestSchema.extend({orderId:key}),async(s,o,i)=>{
    const source = await getOrderTravelerSource(o,i.orderId,null,s); if (!source) throw new StaffOperationError(404,'Order unavailable');
    const sel=i.selection, qty=sel.scope==='order'?null:source.lineItems.find(l=>l.orderLineItemId===sel.lineItemId)?.quantity;
    if(sel.scope!=='order' && (!qty || !Number.isSafeInteger(qty) || (sel.scope==='partial' && sel.quantity>qty))) conflict('Item tag selection exceeds saved quantity');
    const [order]=await s.select({method:orders.shippingMethod}).from(orders).where(and(eq(orders.id,i.orderId),eq(orders.organizationId,o)));
    const tag={kind:'fulfillment_item_tag',selection:sel,orderedQuantity:qty ?? null,fulfillmentMethod:effectiveOrderFulfillmentMethod(order.method),artwork:sel.scope==='order'?[]:await loadItemTagArtwork(o,sel.lineItemId)};
    return {type:'item_tag',orderId:i.orderId,destinationId:i.destinationId,payload:{source,...tag},review:{order:source.orderNumber,selection:sel,quantity:qty ?? null}};
  });
  bind('printing.traveler.pickup_job','/api/orders/:orderId/direct-print/pickup-travelers',z.object({requestKey:key,request:pickup}).strict().refine(v=>v.requestKey===v.request.requestKey),async(s,o,{request:i})=>{
    let ctx: PickupTravelerPrintContext;
    if ('reprintJobId' in i) { const old=await loadSavedPickupTraveler(s,o,i.orderId,i.reprintJobId); if(!old?.documentSnapshot) throw new StaffOperationError(409,'Saved pickup paperwork has no verifiable snapshot'); ctx={...old,reprintOf:old.reprintOf ?? i.reprintJobId}; }
    else { const detail=await canonicalFulfillmentOperations.getOrderDetail(o,i.orderId); if(detail.fulfillmentType!=='PICKUP') conflict('Not a pickup order');
      const [row]=await s.select({updatedAt:orders.updatedAt}).from(orders).where(and(eq(orders.id,i.orderId),eq(orders.organizationId,o)));
      let progress; try {progress=buildPickupTravelerProgressSnapshot(detail.lineItems,i.lineQuantities,new Date(row.updatedAt).toISOString());}catch{throw new StaffOperationError(400,'Invalid pickup quantities');}
      ctx={fulfillmentMode:'pickup',lineQuantities:i.lineQuantities,boxCount:1,box:pickupTravelerBoxSchema.parse(i),printBlankBoxFields:i.printBlankBoxFields ?? false,progressSnapshot:progress}; }
    const source=await getOrderTravelerSource(o,i.orderId,ctx,s); if(!source) throw new StaffOperationError(404,'Pickup order unavailable');
    const {pickupPrintContext:_,pickupStatus,...documentSnapshot}=source; ctx.documentSnapshot=documentSnapshot;
    return {type:'pickup_traveler',orderId:i.orderId,destinationId:i.destinationId,payload:{...ctx,source:{...documentSnapshot,pickupStatus,pickupPrintContext:ctx}},review:{order:source.orderNumber,quantities:ctx.lineQuantities,box:ctx.box ?? null}};
  });
  bind('printing.shipping.document','/api/fulfillment/shipments/:shipmentId/direct-print',z.object({shipmentId:key,request:shippingDirectPrintRequestSchema,requestKey:key}).strict().refine(i=>i.requestKey===i.request.requestKey),async(s,o,i)=>{
    const r=i.request,source=await getShippingDocumentSource(o,i.shipmentId,s as typeof db); if(r.packageId&&!source.packages.some(p=>p.id===r.packageId)) throw new StaffOperationError(404,'Package unavailable'); if(r.documentType==='package_ticket'&&!source.packages.length) conflict('No saved packages');
    if(source.shipmentId!==i.shipmentId||source.organizationId!==o)throw new StaffOperationError(404,'Shipment source unavailable');
    if(source.basis==='draft') { const {shipments}=await import('@shared/schema'); const [row]=await s.select({at:shipments.updatedAt}).from(shipments).where(and(eq(shipments.organizationId,o),eq(shipments.id,i.shipmentId))); if(!row)throw new StaffOperationError(404,'Shipment unavailable');source.capturedAt=row.at.toISOString(); }
    return {type:r.documentType,destinationId:r.printerProfileId,copies:r.copies,payload:{shipmentId:i.shipmentId,packageId:r.packageId??null,source},review:{shipmentId:i.shipmentId,packageId:r.packageId??null,document:r.documentType}};
  });
  bind('printing.shipping.ups_label','/api/fulfillment/shipments/:shipmentId/ups-labels/:purchaseId/packages/:packageId/direct-print',upsLabelDirectPrintRequestSchema.extend({shipmentId:key,purchaseId:key,packageId:key}),async(s,o,i)=>{
    const label=await savedUpsLabel(s,o,i); return {type:'ups_label',destinationId:i.printerProfileId,copies:i.copies,payload:{shipmentId:i.shipmentId,purchaseId:i.purchaseId,packageId:i.packageId,artifactHash:label.hash},review:{shipmentId:i.shipmentId,packageId:i.packageId,trackingNumber:label.tracking}};
  });
  bind('printing.profiles.test_job','/api/printer-profiles/:id/test-print',z.object({profileId:key,requestKey:key}).strict(),async(_s,_o,i)=>({type:'profile_test',destinationId:i.profileId,payload:{},review:{purpose:'Printer media and mapping test'}}),true);
}
export async function savedUpsLabel(store:Store,org:string,i:{shipmentId:string;purchaseId:string;packageId:string}) {
  const rows=await store.select({packageId:upsPackageLabels.packageId,bytes:upsPackageLabels.labelBytes,tracking:upsPackageLabels.trackingNumber}).from(upsPackageLabels).innerJoin(upsLabelPurchases,and(eq(upsLabelPurchases.id,upsPackageLabels.purchaseId),eq(upsLabelPurchases.organizationId,org),eq(upsLabelPurchases.shipmentId,i.shipmentId),eq(upsLabelPurchases.environment,'live'),eq(upsLabelPurchases.status,'PURCHASED'))).where(and(eq(upsPackageLabels.organizationId,org),eq(upsPackageLabels.purchaseId,i.purchaseId)));
  const row=rows.find(r=>r.packageId===i.packageId); if (!row || rows.some(r=>r.tracking.toUpperCase()==='1ZXXXXXXXXXXXXXXXX')) throw new StaffOperationError(409,'Verified saved live UPS artifact required');
  return { ...row,hash:printDigest([row.tracking,createHash('sha256').update(row.bytes).digest('hex')]) };
}
