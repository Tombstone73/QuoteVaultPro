import type { Express, RequestHandler } from 'express';
import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, orders } from '@shared/schema';
import { db } from '../../db';
import { prepareShipmentEmail, updateOrderFulfillmentStatus } from '../../fulfillmentService';
import { defineStaffProtected, staffActorFromRequest, staffOperationsFor, type StaffOperationTransaction } from '../../operations';
import { afterOperationalCommit, withOperationalEventScope } from '../operationalDependencyEvents';
import { FulfillmentHttpError } from './types';

const hash = (v:unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const managers = {available:(a:{organizationRole:string|null})=>['owner','admin','manager'].includes(a.organizationRole??''),authorize:()=>{}};
const statusPath='/api/orders/:id/fulfillment-status';
async function statusPlan(org:string,orderId:string,status:string,tx?:StaffOperationTransaction) {
  const q=(tx??db).select({state:orders.state,before:orders.fulfillmentStatus}).from(orders).where(and(eq(orders.id,orderId),eq(orders.organizationId,org))).limit(1);
  const [row]=await (tx?q.for('update'):q);
  if(!row)throw new FulfillmentHttpError(404,'Order not found','NOT_FOUND');
  if(row.state==='production_complete')throw new FulfillmentHttpError(409,'Use shipment or pickup actions for fulfillment-managed orders.','FULFILLMENT_ARTIFACT_SYNC_REQUIRED');
  if(status==='shipped'||status==='delivered')throw new FulfillmentHttpError(409,'Terminal fulfillment status must be recorded through shipment or pickup actions.','FULFILLMENT_TERMINAL_ACTION_REQUIRED');
  return {orderId,...row,after:status};
}
export const manualStatus=defineStaffProtected({...managers,id:'fulfillment.set_nonterminal_status',version:'1',description:'Set manual packing status on an order not managed by fulfillment artifacts.',input:z.object({orderId:z.string().min(1),status:z.enum(['pending','packed','shipped','delivered'])}).strict(),transports:[{method:'PATCH',path:statusPath}],effects:['set_nonterminal_fulfillment_status','publish_queue_and_invoice_dependencies_if_changed'],
  async preview(a,i,tx){const details=await statusPlan(a.organizationId,i.orderId,i.status,tx);return {details,revision:hash(details),summary:`Set fulfillment status to ${i.status}`};},
  async execute(a,i,tx){await statusPlan(a.organizationId,i.orderId,i.status,tx);if(i.status==='pending'||i.status==='packed')await updateOrderFulfillmentStatus(a.organizationId,i.orderId,i.status,tx);return {success:true,message:'Fulfillment status updated successfully'};}});

const mounts=new WeakSet<Express>();
export function registerManualFulfillmentStatus(app:Express,isAuthenticated:RequestHandler,tenantContext:RequestHandler){
  if(mounts.has(app))return;
  const registry=staffOperationsFor(app);registry.register(manualStatus);
  app.patch(statusPath,isAuthenticated,tenantContext,async(req,res)=>{
    try{const actor=staffActorFromRequest(req);if(!managers.available(actor))return res.status(403).json({error:'Manager, Admin, or Owner role required'});
      const result=await withOperationalEventScope(()=>db.transaction(tx=>registry.execute(manualStatus.id,actor,{orderId:req.params.id,status:req.body?.status},tx)),{origin:'staff'});return res.json(result);
    }catch(err){const e=err as {status?:number;message:string;code?:string};return res.status(e.status??500).json({error:e.status?e.message:'Failed to update fulfillment status',code:e.code});}
  });mounts.add(app);
}

const input=z.object({orderId:z.string().min(1),shipmentId:z.string().min(1),subject:z.string().trim().max(998).optional(),customMessage:z.string().trim().max(10000).optional(),requestKey:z.string().min(1).max(200).optional()}).strict();
const deliveryType='shipment_email_delivery';
const savedEmail=z.object({status:z.string(),fingerprint:z.string(),orderId:z.string(),shipmentId:z.string(),mail:z.object({to:z.string(),subject:z.string(),html:z.string()})});
const reviewedMail=new WeakMap<StaffOperationTransaction,{key:string;mail:Awaited<ReturnType<typeof prepareShipmentEmail>>}>();
export const shipmentEmail=defineStaffProtected({...managers,id:'fulfillment.send_shipping_email',version:'1',description:'Email the linked customer about this shipped shipment, using only its order-specific items and tracking.',input,transports:[{method:'POST',path:'/api/orders/:id/send-shipping-email'}],effects:['persist_reviewed_email','submit_once_after_commit_and_record_provider_outcome'],
  async preview(a,i,tx){const mail=await prepareShipmentEmail(a.organizationId,i.orderId,i.shipmentId,i.subject,i.customMessage,tx);if(tx)reviewedMail.set(tx,{key:hash([a.organizationId,i]),mail});const details={orderId:i.orderId,shipmentId:i.shipmentId,...mail};return {details,revision:hash(details),summary:`Send shipment email to ${mail.to}`};},
  async execute(a,i,tx){const cached=reviewedMail.get(tx);reviewedMail.delete(tx);const mail=cached?.key===hash([a.organizationId,i])?cached.mail:await prepareShipmentEmail(a.organizationId,i.orderId,i.shipmentId,i.subject,i.customMessage,tx);
    const fingerprint=hash([i.orderId,i.shipmentId,mail]);const key=hash([a.organizationId,i.orderId,i.shipmentId,i.requestKey??fingerprint]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
    const [existing]=await tx.select().from(auditLogs).where(and(eq(auditLogs.organizationId,a.organizationId),eq(auditLogs.entityType,deliveryType),eq(auditLogs.entityId,key))).limit(1);
    if(existing){const saved=savedEmail.parse(existing.newValues);if(saved.fingerprint!==fingerprint)throw new FulfillmentHttpError(409,'Email request key already refers to a different message.','EMAIL_REQUEST_CONFLICT');return {deliveryId:existing.id,status:saved.status,replayed:true};}
    const [attempt]=await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,entityType:deliveryType,entityId:key,actionType:'CREATE',description:'Shipping email queued',newValues:{status:'queued',fingerprint,orderId:i.orderId,shipmentId:i.shipmentId,mail}}).returning({id:auditLogs.id});
    afterOperationalCommit(async()=>{await deliverQueuedShippingEmail(attempt.id);});return {deliveryId:attempt.id,status:'queued',replayed:false};}});

// A crash before claim leaves recoverable queued work. A crash after claim may have sent mail:
// never automatically resubmit that attempt, even if the provider receipt could not be saved.
export async function deliverQueuedShippingEmail(attemptId?:string){
  const job=await db.transaction(async tx=>{const [row]=await tx.select().from(auditLogs).where(and(eq(auditLogs.entityType,deliveryType),sql`${auditLogs.newValues}->>'status' = 'queued'`,attemptId?eq(auditLogs.id,attemptId):undefined)).orderBy(auditLogs.createdAt).limit(1).for('update',{skipLocked:true});if(!row)return;
    const payload=savedEmail.parse(row.newValues);await tx.update(auditLogs).set({newValues:{...payload,status:'submitting'},description:'Shipping email submission started'}).where(eq(auditLogs.id,row.id));return {...row,payload};});
  if(!job)return;
  const mail=job.payload.mail;let providerMessageId:string|null=null;
  try{const {emailService}=await import('../../emailService');providerMessageId=await emailService.sendEmail(job.organizationId,mail);}catch{/* Do not assume a provider exception means nothing was sent. */}
  const status=providerMessageId&&providerMessageId!=='no-message-id'?'accepted':'unknown';
  await db.update(auditLogs).set({newValues:{...job.payload,status,providerMessageId},description:`Shipping email ${status}`}).where(eq(auditLogs.id,job.id));
}
