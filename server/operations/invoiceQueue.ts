import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { auditLogs, invoiceEmailDeliveryJobs as jobs } from '@shared/schema';
import { statusEmailReviewCommandSchema } from '@shared/statusEmailReview';
import { db } from '../db';
import { cancelEmailQueueJobs } from '../services/emailQueueLifecycle.service';
import { resolveInvoiceEmailDeliveryNeedsReview } from '../services/invoiceBulkEmailQueue.service';
import { reviewStatusEmail } from '../services/statusEmailReview';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from './index';
import { fingerprint } from './readEvidence';

const id = z.string().trim().min(1).max(128);
const policy = { version: '1', available: (actor: StaffOperationActor) => ['owner','admin'].includes(actor.organizationRole ?? '') };
async function targets(actor: StaffOperationActor, ids: string[], tx?: StaffOperationTransaction, lock = false) {
  const q = (tx ?? db).select({ id: jobs.id, invoiceId: jobs.invoiceId, orderId: jobs.statusOrderId, type: jobs.deliveryType,
    status: jobs.status, recipient: jobs.recipientEmail, version: jobs.invoiceVersion, updatedAt: jobs.updatedAt,
    receipt: jobs.providerMessageId, sentAt: jobs.sentAt, metadata: jobs.metadata }).from(jobs)
    .where(and(eq(jobs.organizationId,actor.organizationId),inArray(jobs.id,ids))).orderBy(jobs.id);
  const rows = await (tx && lock ? q.for('update') : q);
  if (rows.length !== new Set(ids).size) throw new StaffOperationError(404,'A selected delivery job is unavailable.');
  return rows.map(({metadata,...row}) => ({...row, subject: metadata?.subject ?? null, message: metadata?.message ?? metadata?.body ?? null, history: metadata?.statusDeliveryReview ?? metadata?.deliveryReview ?? null}));
}
export const cancelInvoiceQueue = defineStaffProtected({ ...policy, id: 'invoices.cancelEmailJobs', description: 'Cancel queued deliveries or stop preparation before provider submission. Submitted messages cannot be recalled.',
  transports:[{method:'POST', path:'/api/invoices/email-queue/cancel'}], input:z.object({jobIds:z.array(id).min(1).max(100),reason:z.string().max(500).optional()}).strict(),
  effects:['Cancel cancelable selected jobs and recompute campaign completion. No email is sent.'],
  authorize: async(a,i,tx)=>{await targets(a,i.jobIds,tx);},
  async preview(a,i,tx){const details={jobs:await targets(a,i.jobIds,tx,true),reason:i.reason??null}; return {summary:'Cancel selected pending email jobs',details,revision:fingerprint(details)};},
  execute:(a,i,tx)=>cancelEmailQueueJobs({...i,organizationId:a.organizationId,userId:a.userId,userName:a.email},tx),
});
export const resolveInvoiceQueue = defineStaffProtected({ ...policy, id:'invoices.resolveEmailJob',description:'Record verified-not-sent evidence; optionally queue one replacement.',
  transports:[{method:'POST',path:'/api/invoices/email-queue/:jobId/resolve'}],input:z.object({jobId:id,retryThroughQueue:z.boolean()}).strict(),
  effects:['Record verified-not-sent review and audit; queue a replacement only if explicitly selected.'],
  authorize:async(a,i,tx)=>{const [job]=await targets(a,[i.jobId],tx);if(job.type!=='invoice')throw new StaffOperationError(409,'Select an invoice delivery.');},
  async preview(a,i,tx){const [job]=await targets(a,[i.jobId],tx,true);const details={job,...i};return {summary:i.retryThroughQueue?'Verify not sent and queue one replacement':'Verify not sent without resending',revision:fingerprint(details),details};},
  async execute(a,i,tx){const result=await resolveInvoiceEmailDeliveryNeedsReview({...i,organizationId:a.organizationId,reviewedByUserId:a.userId,reviewedByUserName:a.email},tx);
    if(!result.replayed)await tx.insert(auditLogs).values({organizationId:a.organizationId,userId:a.userId,userName:a.email,actionType:'invoice_email_delivery_verified_not_sent',entityType:'invoice_email_delivery_job',entityId:result.originalJobId,entityName:'Invoice email delivery review',description:result.replacementJob?'Verified not sent and queued replacement':'Verified not sent without replacement',newValues:{resolution:'verified_not_sent',replacementJobId:result.replacementJob?.id??null},ipAddress:a.ipAddress,userAgent:a.userAgent});
    return result;
  },
});
export const reviewStatusQueue = defineStaffProtected({...policy,id:'invoices.reviewStatusEmail',description:'Record evidence for an uncertain order-status email or separately confirm one replacement.',
  transports:[{method:'POST',path:'/api/invoices/email-queue/:jobId/status-review'}], input:z.object({jobId:id,command:statusEmailReviewCommandSchema}).strict(),
  authorize:async(a,i,tx)=>{const [job]=await targets(a,[i.jobId],tx);if(job.type!=='order_status')throw new StaffOperationError(404,'Status email not found.');},
  effects:['Record the exact reviewed outcome and evidence, or explicitly queue one eligible replacement after a confirmed-not-sent review.'],
  async preview(a,i,tx){const [job]=await targets(a,[i.jobId],tx,true);const details={job,command:i.command};return {summary:i.command.action==='record'?`Record ${i.command.outcome} review`:'Queue replacement status email',revision:fingerprint(details),details};},
  execute:(a,i,tx)=>reviewStatusEmail({...i,organizationId:a.organizationId,reviewer:{userId:a.userId,userName:a.email??null}},tx),
});
