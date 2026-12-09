import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { organizations, quotes, auditLogs } from '@shared/schema';
import { parseDocumentEmailRecipients } from '@shared/documentEmailRecipients';
import { db } from '../../db';
import { storage } from '../../storage';
import { emailService } from '../../emailService';
import { quoteEmailRecipientPayloadSchema, QuoteEmailRecipientError, sendQuoteEmailWithRecipientFallback } from '../../lib/quoteEmailRecipientFallback';
import { getQuotePdfArtworkThumbnails } from '../quotePdfArtwork';
import { defineStaffProtected, StaffOperationError, type StaffOperationActor, type StaffOperationTransaction } from '../../operations';
import { buildOrderCreationFingerprint } from '../../routes/helpers/orderCreationIdempotency.helpers';
import { QuotesRepository } from '../../storage/quotes.repo';

const input = z.object({ quoteId: z.string().min(1), requestKey: z.string().min(1).max(256), message: quoteEmailRecipientPayloadSchema.strict() }).strict();
type Input = z.output<typeof input>;
const internal = (role: string | null) => ['owner','admin','manager','employee'].includes(role ?? '');
async function review(actor: StaffOperationActor, i: Input, tx?: StaffOperationTransaction) {
  const { message } = i;
  const { recipients, errors, limitError } = parseDocumentEmailRecipients(message.recipients ?? { to: message.recipientEmail });
  if (message.recipients && message.recipientEmail !== undefined || Object.keys(errors).length || limitError || !recipients.to.length || message.saveToCustomerContact && recipients.to.length !== 1) throw new StaffOperationError(400, 'Choose a valid recipient list. Contact saving requires one To address.');
  if (message.saveToCustomerContact && !internal(actor.organizationRole)) throw new StaffOperationError(403, 'Only staff can save recipients to contacts.');
  const query = (tx ?? db).select().from(quotes).where(and(eq(quotes.organizationId, actor.organizationId), eq(quotes.id, i.quoteId), internal(actor.organizationRole) ? undefined : eq(quotes.userId, actor.userId))).limit(1);
  const [quote] = await (tx ? query.for('share') : query);
  if (!quote) throw new StaffOperationError(404, 'Quote not found');
  return { quoteId: quote.id, number: quote.displayNumber ?? quote.quoteNumber, revision: quote.revision, customerId: quote.customerId, total: quote.totalPrice, recipients, subject: message.subject ?? null, body: message.body ?? null,
    saveToCustomerContact: message.saveToCustomerContact, contactId: message.contactId ?? null, attachPdf: message.attachPdf };
}

export async function stageQuoteEmail(actor: StaffOperationActor, raw: unknown, tx: StaffOperationTransaction) {
  const i = input.parse(raw);
  const reviewed = await review(actor, i, tx);
  const fingerprint = buildOrderCreationFingerprint(i.message);
  const existing = () => tx.execute(sql`select id,fingerprint from quote_email_queue where organization_id=${actor.organizationId} and quote_id=${i.quoteId} and user_id=${actor.userId} and request_key=${i.requestKey}`);
  const old = (await existing()).rows[0];
  if (old) {
    if (old.fingerprint !== fingerprint) throw new StaffOperationError(409, 'This send request was already used with a different draft.');
    return {jobId: String(old.id)};
  }
  const payload = { message: i.message, internal: internal(actor.organizationRole), email: actor.email, ipAddress: actor.ipAddress, userAgent: actor.userAgent };
  const result = await tx.execute(sql`insert into quote_email_queue (organization_id,quote_id,user_id,request_key,fingerprint,revision,payload) values (${actor.organizationId},${i.quoteId},${actor.userId},${i.requestKey},${fingerprint},${reviewed.revision},${JSON.stringify(payload)}::jsonb) on conflict do nothing returning id`);
  if (result.rows[0]) return {jobId: String(result.rows[0].id)};
  const row = (await existing()).rows[0];
  if (row?.fingerprint !== fingerprint) throw new StaffOperationError(409,'Conflicting quote send.');
  return {jobId: String(row.id)};
}

export const quoteSend = defineStaffProtected({id:'quotes.email', version:'1', input, transports:[{method:'POST',path:'/api/quotes/:id/email'}],
  available:()=>true, authorize:async(a,i,tx)=>{await review(a,i,tx);}, description:'Queue one customer email for a specific quote revision, with the reviewed recipients and optional PDF or contact save.',
  effects:['Queue one external quote email','Disclose quote details and selected PDF to To, CC and BCC','Apply requested contact save and record provider receipt'],
  async preview(a,i,tx){const details=await review(a,i,tx);return {revision:String(details.revision),summary:`Email quote ${details.number} to ${details.recipients.to.join(', ')}.`,details};}, execute:stageQuoteEmail });

// A claim is committed BEFORE any provider call. A crashed submitting job is
// deliberately never reclaimed: an acceptance without a receipt needs reconciliation.
export async function deliverQueuedQuoteEmail(jobId?:string) {
  const claimed = await db.transaction(tx=>tx.execute(sql`update quote_email_queue set status='submitting' where id=(select id from quote_email_queue where status='queued' ${jobId ? sql`and id=${jobId}::uuid` : sql``} order by created_at,id limit 1 for update skip locked) returning *`));
  const job=claimed.rows[0];
  if (!job) {
    if (!jobId) return null;
    const row=(await db.execute(sql`select status,receipt from quote_email_queue where id=${jobId}::uuid`)).rows[0];
    if (row?.receipt) return row.receipt as {status:number;result:unknown};
    return { status:202, result:{success:true,queued:true,jobId} };
  }
  const org=String(job.organization_id), quoteId=String(job.quote_id), userId=String(job.user_id);
  const p=job.payload as {message:Input['message'];internal:boolean;email?:string;ipAddress?:string;userAgent?:string};
  let status='sent';
  let receipt:{status:number;result:unknown};
  try {
    const quote=await new QuotesRepository(db).getQuoteById(org,quoteId,p.internal?undefined:userId);
    if (!quote || quote.revision!==job.revision) throw new StaffOperationError(409,'The queued quote revision changed; review a new email.');
    const result=await sendQuoteEmailWithRecipientFallback({getQuoteById:async()=>quote,
      getCustomerContacts:storage.getCustomerContacts.bind(storage),updateCustomerContactForOrganization:storage.updateCustomerContactForOrganization.bind(storage),
      createCustomerContactForOrganization:(o,c,data)=>storage.createCustomerContactForOrganization(o,c,data as any,{rejectDuplicateEmail:true}),
      getOrganizationById:async o=>(await db.select().from(organizations).where(eq(organizations.id,o)).limit(1))[0],getCompanySettings:storage.getCompanySettings.bind(storage),
      getArtworkThumbnails:p.internal?getQuotePdfArtworkThumbnails:undefined,createAuditLog:async entry=>{await db.insert(auditLogs).values(entry as any);},
      sendQuoteEmail:(o,id,to,u,opts)=>emailService.sendQuoteEmail(o,id,to,u,{...opts,beforeProviderSubmission:async()=>{}}),
    },{organizationId:org,quoteId,userId,userName:p.email,isInternalUser:p.internal,payload:p.message,ipAddress:p.ipAddress,userAgent:p.userAgent});
    receipt={status:200,result};
  } catch(error) {
    status=error instanceof QuoteEmailRecipientError && error.result?.code==='EMAIL_DELIVERY_UNCONFIRMED'?'needs_review':'failed';
    receipt={status:error instanceof QuoteEmailRecipientError?error.statusCode:error instanceof StaffOperationError?error.status:500,result:error instanceof QuoteEmailRecipientError && error.result || {success:false,message:error instanceof Error?error.message:'Quote delivery failed.'}};
  }
  await db.execute(sql`update quote_email_queue set status=${status},receipt=${JSON.stringify(receipt)}::jsonb where id=${job.id}::uuid and status='submitting'`);
  return receipt;
}
