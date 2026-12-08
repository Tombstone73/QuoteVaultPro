import {and,eq,sql} from 'drizzle-orm';
import {z} from 'zod';
import {invoices} from '@shared/schema';
import {db} from '../db';
import { afterOperationalCommit, hasOperationalEventScope } from '../services/operationalDependencyEvents';
import {makeDefaultDeps,reviewManualReminder,sendManualInvoiceReminder} from '../invoiceReminderJob';
import {getInvoiceReminderPreviewForOrg} from '../invoiceReminderService';
import {defineStaffProtected,StaffOperationError,type StaffOperationActor,type StaffOperationTransaction} from './index';
import {activeEmailActor,emailConnectionState,emailAdmin} from './organizationEmail';
import {fingerprint} from './readEvidence';

const target=z.object({invoiceId:z.string().trim().min(1).max(128)}).strict();
const runInput=z.object({}).strict();
const options=(a:StaffOperationActor,invoiceId:string)=>({organizationId:a.organizationId,userId:a.userId,userName:a.email??a.userId,invoiceId});
async function prepare(a:StaffOperationActor,invoiceId:string,scheduled:boolean){
  const details=await reviewManualReminder(options(a,invoiceId));const sender=await emailConnectionState(a.organizationId);
  if(!sender.connected)throw new StaffOperationError(409,'Connect the organization email account first.');
  return {details,scheduled,sender,revision:fingerprint([details,sender,scheduled])};
}
type Plan=Awaited<ReturnType<typeof prepare>>;
async function plan(a:StaffOperationActor,invoiceId?:string){
  if(invoiceId)return [await prepare(a,invoiceId,false)];
  const state=await getInvoiceReminderPreviewForOrg(a.organizationId);if(!state.settings?.enabled)return [];
  const ids=state.eligible.map(i=>i.invoiceId).sort();if(ids.length>100)throw new StaffOperationError(422,'More than 100 reminders are eligible; review a smaller selection individually.');
  const plans:Plan[]=[];for(const id of ids)plans.push(await prepare(a,id,true));return plans;
}
const reviews=new WeakMap<object,{key:string;plans:Plan[]}>();
const key=(a:StaffOperationActor,id?:string)=>fingerprint([a.organizationId,a.userId,id??null]);
async function preview(a:StaffOperationActor,id?:string,tx?:StaffOperationTransaction){const plans=await plan(a,id);if(tx)reviews.set(tx,{key:key(a,id),plans});return {summary:`Queue ${plans.length} reviewed invoice reminders`,details:{deliveries:plans.map(p=>({...p.details,from:p.sender.connectedEmail}))},revision:fingerprint(plans.map(p=>p.revision))};}
async function stage(a:StaffOperationActor,id:string|undefined,tx:StaffOperationTransaction){const cached=reviews.get(tx);reviews.delete(tx);const plans=cached?.key===key(a,id)?cached.plans:await plan(a,id);const jobIds:string[]=[];
  for(const p of plans){const invoiceId=p.details.invoiceId;const jobId=fingerprint(['invoice_reminder',a.organizationId,invoiceId,p.details.reminderNumber,p.revision]);const data={actorId:a.userId,role:a.organizationRole,email:a.email??null,scheduled:p.scheduled,revision:p.revision};
    const result=await tx.execute(sql`insert into outbound_notifications (id,organization_id,related_type,related_id,channel,to_address,status,reviewed_mail) values (${jobId},${a.organizationId},'invoice_reminder',${invoiceId},'email',${p.details.recipient},'PENDING',${JSON.stringify(data)}::jsonb) on conflict do nothing returning id`);
    if(!result.rows.length)throw new StaffOperationError(409,'A reminder is already queued, submitted or awaiting review. Check delivery history.');jobIds.push(jobId);
  }
  if (jobIds.length && hasOperationalEventScope()) afterOperationalCommit(async () => {
    const { wakeBulkInvoiceEmailQueueWorker } = await import('../services/invoiceBulkEmailQueue.service');
    wakeBulkInvoiceEmailQueueWorker();
  });
  return {queued:jobIds.length,jobIds};
}
const policy={version:'1',effects:['Queue the reviewed recipient, subject, message, PDF and optional internal copy. A changed or uncertain delivery will not be automatically resubmitted.']};
export const queueReminder=defineStaffProtected({...policy,id:'invoices.queueReminder',description:'Queue a manual reminder for one known invoice.',transports:[{method:'POST',path:'/api/invoices/:id/send-reminder'}],input:target,available:activeEmailActor,
  async authorize(a,i,tx){const [row]=await(tx??db).select({id:invoices.id}).from(invoices).where(and(eq(invoices.organizationId,a.organizationId),eq(invoices.id,i.invoiceId)));if(!row)throw new StaffOperationError(404,'Invoice not found');},
  preview:(a,i,tx)=>preview(a,i.invoiceId,tx),execute:(a,i,tx)=>stage(a,i.invoiceId,tx)});
export const queueReminderRun=defineStaffProtected({...policy,id:'invoices.runReminders',description:'Queue the exact reminders currently eligible in this organization.',transports:[{method:'POST',path:'/api/invoices/reminders/run'}],input:runInput,available:(a,tx)=>emailAdmin(a)&&activeEmailActor(a,tx),authorize:()=>{},preview:(a,_i,tx)=>preview(a,undefined,tx),execute:(a,_i,tx)=>stage(a,undefined,tx)});

/** Claim once. Crashed CLAIMED/SENDING rows remain blocked for inspection, never replayed. */
export async function deliverReviewedReminder(){
  const {rows:[job]}=await db.execute(sql`update outbound_notifications set status='CLAIMED',updated_at=now() where id=(select id from outbound_notifications where related_type='invoice_reminder' and status='PENDING' order by created_at,id for update skip locked limit 1) returning *`);if(!job)return false;
  let submitted=false,copySubmitted=false,uncertain=false;
  try{const data=job.reviewed_mail as {actorId:string;role:string;email:string|null;scheduled:boolean;revision:string};const actor={organizationId:String(job.organization_id),userId:data.actorId,email:data.email,organizationRole:data.role,permissions:[]};const invoiceId=String(job.related_id);
    if(!await activeEmailActor(actor)||(data.scheduled&&!emailAdmin(actor)))throw new Error('Reminder authority changed');
    if(data.scheduled){const state=await getInvoiceReminderPreviewForOrg(actor.organizationId);if(!state.settings?.enabled||!state.eligible.some(i=>i.invoiceId===invoiceId))throw new Error('Reminder no longer eligible');}
    const sender=await emailConnectionState(actor.organizationId),deps=makeDefaultDeps();const send=deps.sendEmail;
    deps.sendEmail=async(org,mail)=>{const copy=submitted;if(copy&&copySubmitted)throw new Error('Copy already submitted');try{const receipt=await send(org,{...mail,beforeProviderSubmission:async()=>{
      if(!await activeEmailActor(actor)||fingerprint(await emailConnectionState(org))!==fingerprint(sender))throw new Error('Sender changed');
      if(copy){if(copySubmitted)throw new Error('Copy already submitted');copySubmitted=true;return;}
      const result=await db.execute(sql`update outbound_notifications set status='SENDING',updated_at=now() where id=${job.id} and organization_id=${org} and status='CLAIMED' and to_address=${mail.to} returning id`);if(!result.rows.length)throw new Error('Submission unavailable');submitted=true;
    }});if(!receipt||receipt==='no-message-id')throw new Error('Missing provider receipt');return receipt;}catch(error){if(submitted)uncertain=true;throw error;}};
    const result=await sendManualInvoiceReminder({...options(actor,invoiceId),deps,verifyPrepared(details){if(details.recipient!==job.to_address||fingerprint([details,sender,data.scheduled])!==data.revision)throw new Error('Reminder changed since review');}});
    if(!result.success||!submitted||uncertain)throw new Error('Delivery incomplete');
    await db.execute(sql`update outbound_notifications set status='SENT',sent_at=now(),updated_at=now() where id=${job.id} and status='SENDING'`);
  }catch{await db.execute(sql`update outbound_notifications set status=${submitted?'UNCERTAIN':'STALE'},updated_at=now() where id=${job.id} and status in ('CLAIMED','SENDING')`);}return true;
}
