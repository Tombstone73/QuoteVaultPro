import {eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {auditLogs,organizations} from '@shared/schema';
import {db} from '../db';
import { afterOperationalCommit, hasOperationalEventScope } from './operationalDependencyEvents';
import {storage} from '../storage';
import {OrdersRepository} from '../storage/orders.repo';
import {emailService} from '../emailService';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from '../operations';
import {fingerprint} from '../operations/readEvidence';
import {activeEmailActor,emailAdmin,emailConnectionState} from '../operations/organizationEmail';
import {orderEmailRecipientPayloadSchema,sendOrderEmailWithRecipientFallback} from '../lib/orderEmailRecipientFallback';

const requestKey=z.string().uuid();
const testInput=z.object({requestKey,recipientEmail:z.string().trim().email().max(254)}).strict();
const orderInput=z.object({requestKey,orderId:z.string().min(1).max(160),message:orderEmailRecipientPayloadSchema.strict()}).strict();
type Draft=z.output<typeof testInput>|z.output<typeof orderInput>;
const staff=(a:StaffOperationActor)=>['owner','admin','manager','employee'].includes(a.organizationRole ?? '');

async function inspect(a:StaffOperationActor,i:Draft,tx?:StaffOperationTransaction){
  const sender=await emailConnectionState(a.organizationId,tx);
  if(!sender.connected) throw new StaffOperationError(409,'Connect the organization email account first.');
  const order='orderId' in i ? await new OrdersRepository(tx).getOrderById(a.organizationId,i.orderId) : undefined;
  if('orderId' in i && !order) throw new StaffOperationError(404,'Order not found');
  const [org]=await (tx??db).select({name:organizations.name,settings:organizations.settings}).from(organizations).where(eq(organizations.id,a.organizationId));
  const message='message' in i ? i.message : {recipientEmail:i.recipientEmail};
  const details={from:sender.connectedEmail,fromName:sender.fromName,...message,...(order && {orderId:order.id,orderNumber:order.orderNumber,customerId:order.customerId,total:order.total})};
  let selectedContact;
  if('message' in i && i.message.saveToCustomerContact && i.message.contactId){
    const {rows:[contact]}=await (tx??db).execute(sql`select c.id,c.email,c.first_name,c.last_name,l.id as link_id from customer_contacts c join customer_contact_links l on l.contact_id=c.id and l.organization_id=c.organization_id where c.organization_id=${a.organizationId} and c.id=${i.message.contactId} and l.customer_id=${order?.customerId} and l.status <> 'removed'`);
    if(!contact) throw new StaffOperationError(409,'Selected contact is not linked to the order customer.');
    selectedContact=contact;
  }
  const revision=fingerprint([a.organizationId,a.userId,a.organizationRole,i,sender,org,order,selectedContact]);
  return {order,org,sender,details,revision,summary:`Send ${order ? `order ${order.orderNumber}` : 'a test email'} to ${message.recipientEmail} from ${sender.connectedEmail}.`};
}
async function preview(a:StaffOperationActor,i:Draft,tx?:StaffOperationTransaction){const {details,summary,revision}=await inspect(a,i,tx);return {details,summary,revision};}

async function stage(a:StaffOperationActor,i:Draft,tx:StaffOperationTransaction){
  const {revision,details}=await inspect(a,i,tx);
  const type='orderId' in i?'order_email':'email_test';
  const target='orderId' in i?i.orderId:a.organizationId;
  const id=fingerprint([type,a.organizationId,a.userId,i.requestKey]);
  const data={actorId:a.userId,role:a.organizationRole,input:i,revision};
  const result=await tx.execute(sql`insert into outbound_notifications (id,organization_id,related_type,related_id,channel,to_address,status,reviewed_mail)
    values (${id},${a.organizationId},${type},${target},'email',${details.recipientEmail},'PENDING',${JSON.stringify(data)}::jsonb) on conflict do nothing returning id`);
  if(!result.rows.length){
    const {rows:[old]}=await tx.execute(sql`select reviewed_mail->>'revision' as revision,status from outbound_notifications where id=${id} and organization_id=${a.organizationId}`);
    if(old?.revision!==revision || !['SENT','PENDING'].includes(String(old.status))) throw new StaffOperationError(409,'Conflicting or unresolved email request. Check delivery before requesting another send.');
  }
  if (result.rows.length && hasOperationalEventScope()) afterOperationalCommit(async () => {
    const { wakeBulkInvoiceEmailQueueWorker } = await import('./invoiceBulkEmailQueue.service');
    wakeBulkInvoiceEmailQueueWorker();
  });
  return {success:true,jobId:id,message:'Email request accepted.'};
}
export const orderEmail=defineStaffProtected({id:'orders.email',version:'1',description:'Review and queue an order email to a specified recipient.',input:orderInput,
  transports:[{method:'POST',path:'/api/orders/:id/email'}],effects:['Send order details and any selected PDF externally.','Apply the selected customer contact change.'],available:(a,tx)=>staff(a)&&activeEmailActor(a,tx),authorize:()=>{},preview,execute:stage});
export const testEmail=defineStaffProtected({id:'email.test',version:'1',description:'Review and queue a test email from the organization account.',input:testInput,
  transports:[{method:'POST',path:'/api/email/test'}],effects:['Send one external test email.'],available:(a,tx)=>emailAdmin(a)&&activeEmailActor(a,tx),authorize:()=>{},preview,execute:stage});

export async function deliverOrganizationEmail(){
  const {rows:[job]}=await db.execute(sql`update outbound_notifications set status='CLAIMED',updated_at=now() where id=(select id from outbound_notifications where related_type in ('order_email','email_test') and status='PENDING' order by created_at,id for update skip locked limit 1) returning *`);
  if(!job) return false;
  let submitting=false;
  try {
    const org=String(job.organization_id),data=job.reviewed_mail as {actorId:string;role:string;input:Draft;revision:string};
    const i=job.related_type==='order_email'?orderInput.parse(data.input):testInput.parse(data.input);
    const actor={organizationId:org,userId:data.actorId,organizationRole:data.role,permissions:[]};
    if(!('orderId' in i ? staff(actor):emailAdmin(actor)) || !await activeEmailActor(actor)) throw new Error('Authority changed');
    const state=await inspect(actor,i);
    if(state.revision!==data.revision || state.details.recipientEmail!==job.to_address || job.related_id!==('orderId' in i?i.orderId:org)) throw new Error('Reviewed mail changed');
    const fence=async()=>{
      if(!await activeEmailActor(actor) || fingerprint(await emailConnectionState(org))!==fingerprint(state.sender)) throw new Error('Sender authority changed');
      const changed=await db.execute(sql`update outbound_notifications set status='SENDING',updated_at=now() where id=${job.id} and status='CLAIMED' and to_address=${state.details.recipientEmail} and reviewed_mail=${JSON.stringify(data)}::jsonb returning id`);
      if(!changed.rows.length) throw new Error('Submission unavailable');
      submitting=true;
    };
    if('orderId' in i){
      await sendOrderEmailWithRecipientFallback({getOrderById:async()=>state.order,getOrganizationById:async()=>state.org as any,
        getCustomerContacts:storage.getCustomerContacts.bind(storage),updateCustomerContactForOrganization:storage.updateCustomerContactForOrganization.bind(storage),
        createCustomerContactForOrganization:(o,c,d)=>storage.createCustomerContactForOrganization(o,c,d as any),createAuditLog:async entry=>{await db.insert(auditLogs).values(entry as any);},
        sendOrderEmail:(o,id,to,opts)=>emailService.sendOrderEmail(o,id,to,{...opts,orderSnapshot:state.order,beforeProviderSubmission:fence})},
      {organizationId:org,userId:actor.userId,isInternalUser:true,orderId:i.orderId,payload:i.message});
    }else await emailService.sendTestEmail(org,i.recipientEmail,fence);
    if(!submitting) throw new Error('Missing provider fence');
    await db.execute(sql`update outbound_notifications set status='SENT',sent_at=now(),updated_at=now() where id=${job.id} and status='SENDING'`);
  }catch{
    await db.execute(sql`update outbound_notifications set status=${submitting?'UNCERTAIN':'STALE'},updated_at=now() where id=${job.id} and status in ('CLAIMED','SENDING')`);
  }
  return true;
}
