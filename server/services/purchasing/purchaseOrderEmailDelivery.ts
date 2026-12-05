import { and, eq } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { purchaseOrderEmailQueue as queue } from '@shared/schema';
import { documentEmailRecipientInputSchema,parseDocumentEmailRecipients } from '@shared/documentEmailRecipients';
import { hasAdminOrOwnerOperationalRole } from '@shared/roleAccess';
import { db } from '../../db';
import { emailService } from '../../emailService';
import { defineStaffProtected,StaffOperationError,type StaffOperationRegistry,type StaffOperationTransaction } from '../../operations';
import { purchaseOrderPdfFilename } from '../../lib/purchaseOrderPdf';
import { AccountingRepository } from '../../storage/accounting.repo';
import { buildOrderCreationFingerprint } from '../../routes/helpers/orderCreationIdempotency.helpers';
import { getInvoiceEmailDeliveryFailureKind } from '../invoiceEmailDeliveryFailure';

const body=z.object({revision:z.number().int().nonnegative(),recipients:documentEmailRecipientInputSchema,
  subject:z.string().trim().min(1).max(250).refine(v=>!/[\r\n]/.test(v)),message:z.string().trim().max(10000)}).strict();
const input=z.object({purchaseOrderId:z.string().min(1),requestKey:z.string().uuid(),body}).strict();
const hash=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
async function review(org:string,i:z.output<typeof input>,tx?:StaffOperationTransaction){
  const r=new AccountingRepository(tx??db), saved=await r.getPurchaseOrderRevision(org,i.purchaseOrderId,i.body.revision);
  if (!saved.revision.snapshot.vendor || saved.po.revision!==i.body.revision || !['issued','sent','partially_received','received','closed'].includes(saved.po.status)) throw new StaffOperationError(409,'Select the current issued vendor agreement.');
  const {recipients,errors,limitError}=parseDocumentEmailRecipients(i.body.recipients);
  if(Object.keys(errors).length || limitError || !recipients.to.length) throw new StaffOperationError(400,'Enter valid recipients and at least one To address.');
  const fingerprint=hash(buildOrderCreationFingerprint({...i.body,recipients}));
  return {number:saved.po.poNumber,revision:i.body.revision,filename:purchaseOrderPdfFilename(saved.po.poNumber,i.body.revision),pdfHash:hash(saved.revision.pdfBytes),
    recipients,subject:i.body.subject,message:i.body.message,fingerprint};
}
export function registerPurchaseOrderEmail(registry:StaffOperationRegistry){
  registry.register(defineStaffProtected({id:'purchase_orders.email',version:'1',input,description:'Queue one external vendor email with the exact archived revision PDF, To, CC and BCC.',
    effects:['external_email.enqueue','vendor_disclosure.pdf','purchase_order.audit'],transports:[{method:'POST',path:'/api/purchase-orders/:id/email'}],available:a=>hasAdminOrOwnerOperationalRole(a.organizationRole),
    authorize:async(a,i,tx)=>{await new AccountingRepository(tx??db).getPurchaseOrderRevision(a.organizationId,i.purchaseOrderId,i.body.revision);},
    preview:async(a,i,tx)=>{const details=await review(a.organizationId,i,tx);return {summary:`Send ${details.filename} to ${details.recipients.to.join(', ')}. Review all recipients and message before confirming.`,details,revision:details.pdfHash};},
    execute:async(a,i,tx)=>{
      const frozen=await review(a.organizationId,i,tx),r=new AccountingRepository(tx);
      const claim=await r.claimPurchaseOrderEmail(a.organizationId,i.purchaseOrderId,{userId:a.userId,userName:a.email},{key:i.requestKey,fingerprint:frozen.fingerprint,revision:i.body.revision,recipients:frozen.recipients});
      if(claim.providerMessageId) return {providerMessageId:claim.providerMessageId};
      const [job]=await tx.insert(queue).values({organizationId:a.organizationId,purchaseOrderId:i.purchaseOrderId,userId:a.userId,requestKey:i.requestKey,fingerprint:frozen.fingerprint,payload:frozen}).returning({jobId:queue.id});
      return job;
    }}));
}

// Both the interactive composer and the scheduled email worker claim this same
// committed row. Never reclaim a submitting row automatically: a crashed worker
// may already have handed its message to Gmail.
export async function deliverQueuedPurchaseOrderEmail(id?:string,send=emailService.sendEmail.bind(emailService)) {
  const job=await db.transaction(async tx=>{
    const [row]=await tx.select().from(queue).where(and(eq(queue.status,'queued'),id?eq(queue.id,id):undefined)).orderBy(queue.createdAt).limit(1).for('update',{skipLocked:true});
    if(!row)return;
    await tx.update(queue).set({status:'submitting'}).where(eq(queue.id,row.id));return row;
  });
  if(!job)return null;
  const r=new AccountingRepository(),p=job.payload as Awaited<ReturnType<typeof review>>, actor={userId:job.userId};
  const info={key:job.requestKey,fingerprint:job.fingerprint,revision:p.revision,recipients:p.recipients};
  let submitted=false;
  try {
    const saved=await r.getPurchaseOrderRevision(job.organizationId,job.purchaseOrderId,p.revision);
    if(saved.po.revision!==p.revision||hash(saved.revision.pdfBytes)!==p.pdfHash)throw new Error('The queued purchase agreement changed.');
    const html=p.message.replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'})[c]!);
    const providerMessageId=await send(job.organizationId,{...p.recipients,subject:p.subject,text:p.message,html:'<div style="white-space:pre-wrap">'+html+'</div>',attachments:[{filename:p.filename,content:saved.revision.pdfBytes,contentType:'application/pdf'}],beforeProviderSubmission:async()=>{submitted=true;}});
    if(!providerMessageId||providerMessageId==='no-message-id') {submitted=true;throw new Error('No provider receipt.');}
    submitted=true;
    await db.transaction(async tx=>{await tx.update(queue).set({status:'sent',providerMessageId}).where(eq(queue.id,job.id)); await new AccountingRepository(tx).recordPurchaseOrderActivity(saved.po,actor,'EMAIL_ACCEPTED','Gmail accepted revision '+p.revision,{...info,providerMessageId});});
    return {providerMessageId};
  } catch(e) {
    const uncertain=submitted || getInvoiceEmailDeliveryFailureKind(e)==='needs_review';
    await db.transaction(async tx=>{await tx.update(queue).set({status:uncertain?'needs_review':'failed'}).where(eq(queue.id,job.id));await new AccountingRepository(tx).recordPurchaseOrderActivity({organizationId:job.organizationId,id:job.purchaseOrderId,poNumber:p.number},actor,uncertain?'EMAIL_UNCONFIRMED':'EMAIL_FAILED',uncertain?'Gmail acceptance could not be confirmed':'Email was not submitted',info);});
    throw new StaffOperationError(uncertain?409:422,uncertain?'Gmail acceptance is uncertain. Check Gmail Sent before retrying.':'Email was not submitted. Review before retrying.');
  }
}
